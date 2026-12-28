"""RAG over receipt history — gemini-embedding-001 (768 dims) + pgvector cosine
search on receipts.embedding, always inside the tenant-scoped session.

DEVIATION (flagged, see docs/progress.md Phase 4): LangChain's
SupabaseVectorStore was evaluated and rejected — it retrieves through a
PostgREST RPC using the service-role key, which would bypass the per-request
`SET LOCAL app.current_business_id` RLS pattern, and it expects a
documents-shaped table + match function that conflicts with the locked
`receipts` schema. pgvector is used exactly as specified; retrieved chunks are
returned as langchain_core Documents so the orchestration layer stays on
LangChain abstractions.
"""
import contextvars
import logging
import re
import unicodedata
import uuid
from collections.abc import Awaitable, Callable, Sequence
from dataclasses import dataclass
from datetime import date, datetime, timedelta, timezone
from decimal import Decimal, InvalidOperation
from difflib import SequenceMatcher

from langchain_core.documents import Document
from sqlalchemy import and_, or_, select
from sqlalchemy.ext.asyncio import AsyncSession
from sqlalchemy.orm import defer

from app.ai.gemini import embed_text
from app.ai.periods import business_day
from app.models import Receipt
from app.services.rag_query import _MODIFIER_WORDS, NEGATIONS, AmountFilter, DateFilter, ParsedReceiptQuery, parse_receipt_query
from app.services.receipt_typos import NameVocab, best_matches, match_receipts, typo_score

logger = logging.getLogger("rag")

TOP_K = 5
# Cosine distance beyond this is noise, not a match (distance = 1 - similarity).
# Chosen by the sweep in docs/evaluation.md (`python -m app.eval.rag --sweep`); `verify` below does the rejecting.
MAX_DISTANCE = 0.45


# -- Verifying a match (fin-rag-judge) ---------------------------------------
# A vector search always returns its nearest receipts, even when the thing asked
# about was never bought. Each candidate within the cut-off is verified:
#   1. fast accept: every key word of the question (item or supplier) occurs in
#      the receipt text -> accepted, no model call;
#   2. the rest go to ONE cheap model call that answers yes/no per receipt
#      ("does this receipt answer the question?").
# The word match alone was the whole guard until fin-rag-judge: 100% on the
# questions it was written for, 0% recall on a blind set (docs/evaluation.md),
# because real phrasing carries dates, amounts and English no receipt contains.
_STOP = set("""
pernah beli membeli dibeli ngebeli belanja bought buy ever did have has had we i you my our kita saya aku
kapan terakhir last when biasanya usually mana dimana di dari ke ada ga gak nggak tidak apa apakah yang dan atau
aja saja ya sih dong brp berapa harga price much how many supplier suppliers nota struk receipt bon resit order pesan
toko pt cv ud before from the a an of for to is are was were do does sudah udah belum lagi itu ini with any
where what which who bisa tolong cek lihat tampilkan show find cari history riwayat
""".split())
# English and category words the owner may use for what is written in Indonesian on the receipt.
_SYNONYMS = {
    "cheese": ["keju"], "milk": ["susu"], "sugar": ["gula"], "egg": ["telur"], "eggs": ["telur"],
    "butter": ["mentega"], "coffee": ["kopi"], "flour": ["tepung"], "cream": ["krimer"],
    "cup": ["gelas"], "cups": ["gelas"], "straw": ["sedotan"], "straws": ["sedotan"],
    "sayur": ["sayuran", "selada", "tomat", "wortel", "bayam", "kol"],
    "vegetable": ["sayur", "selada", "tomat"], "vegetables": ["sayur", "selada", "tomat"],
    "tomato": ["tomat"], "lettuce": ["selada"],
}


def _fold(text: str) -> str:
    return unicodedata.normalize("NFKD", text).encode("ascii", "ignore").decode().lower()


def key_words(query: str) -> list[str]:
    """The words of a question that name the thing asked about (stop words dropped)."""
    seen: list[str] = []
    for w in re.findall(r"[a-z0-9]+", _fold(query)):
        if w not in _STOP and len(w) >= 3 and w not in seen:
            seen.append(w)
    return seen


_PLURAL_SUFFIXES = ("s", "es", "an", "nya")


def _close(a: str, b: str) -> bool:
    if a == b:
        return True
    if min(len(a), len(b)) < 4:
        return False
    # Allow only real plural/possessive suffixes (sayur/sayuran, cup/cups), never arbitrary stems (gula/gulai).
    if a.startswith(b) and a[len(b):] in _PLURAL_SUFFIXES:
        return True
    if b.startswith(a) and b[len(a):] in _PLURAL_SUFFIXES:
        return True
    if min(len(a), len(b)) < 6:
        return False
    return SequenceMatcher(None, a, b).ratio() >= 0.85  # one-letter slips on longer words: arabika / arabica


def mentions(text: str, words: list[str]) -> bool:
    """True if every key word (or a synonym, or a close spelling) occurs in `text`.
    No key words (a question that names nothing) = nothing to check = True.
    shortcut: ALL words must match, so a half-right name ("Bangunan Jaya" vs "Sinar Jaya")
    is rejected; the synonym list is tiny, widen it if real questions miss."""
    have = re.findall(r"[a-z0-9]+", _fold(text))
    return all(any(_close(alt, h) for alt in [w, *_SYNONYMS.get(w, [])] for h in have) for w in words)


JUDGE_MODEL = "gemini-3.5-flash-lite"  # a yes/no needs no big model; the chain stays behind it
_JUDGE_SYSTEM = (
    "You verify candidate purchase receipts for a cafe owner's question (in Indonesian, Malay, or English). "
    "For each numbered receipt, answer true only if EVERY detail the question actually states matches that receipt: "
    "item (in any language, spelling, or category word, e.g. 'salt' = garam, 'bawang' covers bawang merah), "
    "supplier name, date or period, amount, variety, and quantity. "
    "A question does NOT have to name an item or supplier: if it asks only by date and/or total amount (or supplier and date), "
    "answer true when those stated fields match. "
    "Numeric dates follow day-first format (DD/MM/YYYY, e.g. 14/03/2026 = 14 March 2026) unless the second number exceeds 12; "
    "use Today's date and any parsed date/amount hints provided below the question. "
    "When the question names a receipt total (total/jumlah/nominal/subtotal), compare it against the receipt's "
    "Total line (not a single line item); when an amount refers to a specific item's price, compare it against that item's line. "
    "Require an exact amount match unless the question says approximate ('sekitar', 'around', '~'). "
    "A different item, material, or variety (e.g. kecap manis vs kecap asin, teh hijau vs teh hitam) is false. "
    "Owners type fast on WhatsApp: an item or supplier word with dropped vowels, a missing, swapped, doubled or "
    "wrong letter, or words run together still names the receipt's item or supplier when it is plainly a misspelling of it. "
    "A different real word that only looks similar (another product, a dish, another company name) is false. "
    "Filler words, slang, and politeness do not matter. Answer for every receipt, in order."
)
_JUDGE_SCHEMA = {
    "type": "object",
    "properties": {"answers": {"type": "array", "items": {"type": "boolean"}}},
    "required": ["answers"],
}

_EN_MONTH_NAMES = [
    "", "January", "February", "March", "April", "May", "June",
    "July", "August", "September", "October", "November", "December",
]
_EN_WEEKDAYS = ["Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday", "Sunday"]
_active_parsed_query: contextvars.ContextVar[ParsedReceiptQuery | None] = contextvars.ContextVar(
    "rag_active_parsed_query", default=None
)


class ReceiptCheckFailed(Exception):
    """The judge could not answer. Nothing is cited, and the owner is told the
    receipts could not be checked: never a silent "no receipt found"."""


@dataclass
class JudgeStats:
    """Cumulative counts of every receipt-judge call outcome."""

    answered: int = 0
    transient_recovered: int = 0
    unavailable: int = 0

    def snapshot(self) -> dict[str, int]:
        return {
            "answered": self.answered,
            "transient_recovered": self.transient_recovered,
            "unavailable": self.unavailable,
        }

    def reset(self) -> None:
        self.answered = 0
        self.transient_recovered = 0
        self.unavailable = 0


JUDGE_STATS = JudgeStats()
_last_judge_outcome: contextvars.ContextVar[str | None] = contextvars.ContextVar(
    "rag_last_judge_outcome", default=None
)


def clear_last_judge_outcome() -> None:
    _last_judge_outcome.set(None)


def last_judge_outcome() -> str | None:
    return _last_judge_outcome.get()


def _record_judge_outcome(outcome: str, *, model: str | None = None, transient_errors: int = 0, n_receipts: int = 0, reason: str | None = None) -> None:
    _last_judge_outcome.set(outcome)
    if outcome == "answered":
        JUDGE_STATS.answered += 1
        logger.info("rag judge outcome=answered model=%s receipts=%d", model or "unknown", n_receipts)
    elif outcome == "transient-recovered":
        JUDGE_STATS.transient_recovered += 1
        logger.info(
            "rag judge outcome=transient-recovered model=%s transient_errors=%d receipts=%d",
            model or "unknown", transient_errors, n_receipts,
        )
    else:
        JUDGE_STATS.unavailable += 1
        logger.warning(
            "rag judge outcome=unavailable reason=%s transient_errors=%d receipts=%d",
            reason or "unknown", transient_errors, n_receipts,
        )


# Words receipt_to_document_text writes around the names: never a spelling target.
_RECEIPT_TEXT_WORDS = frozenset(_STOP | {"nota", "pembelian", "catatan", "stok", "dari", "tanggal", "total", "rp"})


def _spelling_notes(text: str, words: list[str]) -> list[str]:
    """Question words missing from the receipt but spelled close to one of its words
    (receipt_typos): stated plainly so a small model weighs the misspelling instead of
    reading it as another name. The judge still decides whether it is the same thing."""
    vocab = NameVocab.from_names(text.splitlines(), _RECEIPT_TEXT_WORDS)
    notes = []
    for w in words:
        if w in vocab.words:
            continue
        best = max(vocab.words, key=lambda v: typo_score(w, v), default="")
        if best and typo_score(w, best) > 0:
            notes.append(f"question word '{w}' is spelled close to receipt word '{best}'")
    return notes


def _annotate_receipt_for_judge(text: str, words: list[str] | None = None) -> str:
    """Append readable date & formatted total alongside the stored receipt text so small
    models compare Indonesian DD/MM dates and rupiah totals accurately, plus close
    spellings of the question's name words."""
    extras: list[str] = _spelling_notes(text, words or [])
    m_date = re.search(r"\btanggal\s+(\d{4}-\d{2}-\d{2})\b", text)
    if m_date:
        try:
            d = date.fromisoformat(m_date.group(1))
            wd = _EN_WEEKDAYS[d.weekday()]
            extras.append(f"Date: {d.isoformat()} ({wd}, {d.day} {_EN_MONTH_NAMES[d.month]} {d.year})")
        except ValueError:
            pass
    m_total = re.search(r"\bTotal Rp\s+(\d+(?:\.\d+)?)\b", text)
    if m_total:
        try:
            amt = Decimal(m_total.group(1))
            extras.append(f"Receipt Total: Rp {amt:,.0f}")
        except InvalidOperation:
            pass
    if not extras:
        return text
    return f"{text}\n[{' | '.join(extras)}]"


def _receipt_local_date(receipt: Receipt, tz_name: str) -> date | None:
    occurred = receipt.occurred_at
    if not isinstance(occurred, datetime):
        return None
    if occurred.tzinfo is None:
        return occurred.date()
    return business_day(occurred, tz_name)


def _dec_or_none(value) -> Decimal | None:
    if value is None:
        return None
    try:
        d = Decimal(str(value))
        return d if d > 0 else None
    except (InvalidOperation, TypeError, ValueError):
        return None


def _receipt_total(receipt: Receipt) -> Decimal | None:
    total = _dec_or_none(receipt.total_amount)
    if total is not None:
        return total
    parsed = receipt.parsed_data or {}
    items = parsed.get("items") or []
    s = sum((_dec_or_none(it.get("line_total")) or Decimal(0) for it in items), Decimal(0))
    return s if s > 0 else None


def _receipt_item_amounts(receipt: Receipt) -> list[Decimal]:
    parsed = receipt.parsed_data or {}
    out: list[Decimal] = []
    for it in parsed.get("items") or []:
        for key in ("line_total", "unit_price"):
            d = _dec_or_none(it.get(key))
            if d is not None:
                out.append(d)
    return out


def _matches_dates(receipt: Receipt, dates: tuple[DateFilter, ...], tz_name: str) -> bool:
    if not dates:
        return True
    d = _receipt_local_date(receipt, tz_name)
    if d is None:
        return False
    return any(df.matches(d) for df in dates)


def _matches_total_amounts(receipt: Receipt, amounts: tuple[AmountFilter, ...]) -> bool:
    if not amounts:
        return True
    total = _receipt_total(receipt)
    if total is None:
        return False
    return any(af.matches(total) for af in amounts)


def _matches_any_amount(receipt: Receipt, amounts: tuple[AmountFilter, ...]) -> bool:
    """For candidate retrieval on mixed queries: matches receipt total, or a line-item
    amount when the question did not explicitly ask for a receipt total."""
    if not amounts:
        return True
    total = _receipt_total(receipt)
    item_amts = _receipt_item_amounts(receipt)
    for af in amounts:
        if total is not None and af.matches(total):
            return True
        if not af.strict_total and any(af.matches(v) for v in item_amts):
            return True
    return False


async def judge(query: str, texts: list[str]) -> list[bool]:
    """One model call: does each receipt answer the question? A network error or
    a malformed answer raises ReceiptCheckFailed; QuotaExhausted passes through
    (the WhatsApp layer already says plainly that the AI quota is out)."""
    from app.ai import gemini
    from app.ai.gemini import QuotaExhausted, generate_json

    active = _active_parsed_query.get()
    parsed = active if (active is not None and active.raw == query) else parse_receipt_query(query)
    hints = parsed.format_judge_hints()
    name_words = [w for w in parsed.residual_words if w.isalpha() and len(w) >= 3 and w not in _STOP]
    listing = "\n\n".join(
        f"Receipt {i + 1}:\n{_annotate_receipt_for_judge(t, name_words)}" for i, t in enumerate(texts)
    )
    prompt = f"{hints}\nQuestion: {query}\n\n{listing}"
    had_retry = False
    total_transient = 0
    for attempt in (0, 1):
        gemini.clear_last_call_meta()
        try:
            out = await generate_json(
                system=_JUDGE_SYSTEM, message=prompt,
                response_schema=_JUDGE_SCHEMA, first_model=JUDGE_MODEL,
            )
        except QuotaExhausted as exc:
            meta = gemini.last_call_meta() or {}
            total_transient += int(meta.get("transient_errors", 0))
            _record_judge_outcome(
                "unavailable",
                transient_errors=total_transient,
                n_receipts=len(texts),
                reason="quota_daily" if exc.daily else "quota_transient",
            )
            raise
        except Exception as exc:  # noqa: BLE001 - 503s past the chain, network, bad JSON
            meta = gemini.last_call_meta() or {}
            total_transient += int(meta.get("transient_errors", 0))
            logger.warning("rag judge failed: %s", exc, exc_info=True)
            _record_judge_outcome(
                "unavailable",
                transient_errors=total_transient,
                n_receipts=len(texts),
                reason=f"{type(exc).__name__}: {str(exc)[:80]}",
            )
            raise ReceiptCheckFailed(str(exc)) from exc

        meta = gemini.last_call_meta() or {}
        total_transient += int(meta.get("transient_errors", 0))
        answers = out.get("answers") if isinstance(out, dict) else None
        if isinstance(answers, list) and len(answers) == len(texts):
            recovered = had_retry or bool(meta.get("recovered"))
            _record_judge_outcome(
                "transient-recovered" if recovered else "answered",
                model=meta.get("model"),
                transient_errors=total_transient,
                n_receipts=len(texts),
            )
            return [a is True for a in answers]

        logger.warning("rag judge gave %r for %d receipts (attempt %d)", answers, len(texts), attempt + 1)
        if attempt == 0:
            had_retry = True
            total_transient += 1
            continue
        _record_judge_outcome(
            "unavailable",
            transient_errors=total_transient,
            n_receipts=len(texts),
            reason=f"malformed answer {answers!r}",
        )
        raise ReceiptCheckFailed(f"malformed answer {answers!r}")
    raise ReceiptCheckFailed("judge exhausted attempts")


def _can_fast_accept(
    query: str,
    text: str,
    parsed: ParsedReceiptQuery,
    receipt: Receipt | None,
    tz_name: str,
) -> bool:
    """Safe fast-accept: never short-circuits when the query contains unverified digits,
    quantities, negations/modifiers, approximate filters, or dates/amounts that were not
    verified against the receipt's structured columns. Words that only ask for the newest
    nota are left out: the date order answers those."""
    if parsed.unordered is not None:
        return _can_fast_accept(parsed.unordered.raw, text, parsed.unordered, receipt, tz_name)
    if parsed.has_unparsed_numbers or parsed.has_negation_or_modifier:
        return False
    if any(d.approximate for d in parsed.dates):
        return False
    if any(a.approximate or a.op != "eq" for a in parsed.amounts):
        return False
    if parsed.has_date_or_amount:
        if receipt is None:
            return False
        if parsed.dates and not _matches_dates(receipt, parsed.dates, tz_name):
            return False
        if parsed.amounts and not _matches_total_amounts(receipt, parsed.amounts):
            return False
        if any(len(w) < 3 and w not in _STOP for w in parsed.residual_words):
            return False
        words = [w for w in parsed.residual_words if len(w) >= 3 and w not in _STOP]
        return bool(words) and mentions(text, words)
    # Never fast-accept when a 2-letter content word (e.g. "es" in "es kopi") was dropped by key_words.
    if any(len(w) < 3 and w not in _STOP for w in parsed.residual_words):
        return False
    words = key_words(query)
    return bool(words) and mentions(text, words)


async def verify(
    query: str,
    texts: list[str],
    *,
    parsed: ParsedReceiptQuery | None = None,
    receipts: list[Receipt | None] | None = None,
    tz_name: str = "Asia/Jakarta",
    now: datetime | None = None,
) -> list[bool]:
    """Which candidate receipts answer `query`: safe word/field match first, the judge for
    the rest (one call, none when everything is fast-accepted or nothing is left)."""
    pq = parsed or parse_receipt_query(query, now=now, tz_name=tz_name)
    recs = receipts if receipts is not None else [None] * len(texts)
    fast = [_can_fast_accept(query, t, pq, r, tz_name) for t, r in zip(texts, recs)]
    rest = [i for i, ok in enumerate(fast) if not ok]
    if rest:
        token = _active_parsed_query.set(pq)
        try:
            verdicts = await judge(query, [texts[i] for i in rest])
        finally:
            _active_parsed_query.reset(token)
        for i, ok in zip(rest, verdicts):
            fast[i] = ok
    return fast


def receipt_to_document_text(receipt: Receipt) -> str:
    """Deterministic textual rendering of a receipt for embedding — supplier,
    date, and every line item, so item- and supplier-level questions both hit."""
    parsed = receipt.parsed_data or {}
    parts: list[str] = []
    doc_type = parsed.get("document_type", "receipt")
    parts.append("Nota pembelian" if doc_type == "receipt" else "Catatan stok")
    if receipt.supplier:
        parts.append(f"dari {receipt.supplier}")
    occurred = receipt.occurred_at
    if isinstance(occurred, datetime):
        parts.append(f"tanggal {occurred.date().isoformat()}")
    lines = [" ".join(parts) + "."]
    for item in parsed.get("items", []):
        name = item.get("name", "")
        qty = item.get("quantity", "")
        unit = item.get("unit", "")
        price = item.get("line_total") or item.get("unit_price") or 0
        line = f"{qty} {unit} {name}"
        if price:
            line += f" Rp {price}"
        lines.append(line)
    if receipt.total_amount:
        lines.append(f"Total Rp {receipt.total_amount}")
    return "\n".join(lines)


async def embed_receipt(session: AsyncSession, receipt: Receipt) -> None:
    """Upsert the embedding for a committed receipt. Failures are the caller's
    to swallow — embedding must never block a data write."""
    text = receipt_to_document_text(receipt)
    receipt.embedding = await embed_text(text)
    await session.flush()


def _to_document(receipt: Receipt, text: str, dist: float | None) -> Document:
    return Document(
        page_content=text,
        metadata={
            "receipt_id": str(receipt.id),
            "supplier": receipt.supplier,
            "occurred_at": receipt.occurred_at.isoformat() if receipt.occurred_at else None,
            "total_amount": float(receipt.total_amount) if receipt.total_amount else None,
            "distance": float(dist) if dist is not None else None,
        },
    )


async def _fetch_structured_receipts(
    session: AsyncSession,
    business_id: uuid.UUID,
    parsed: ParsedReceiptQuery,
    *,
    tz_name: str,
    pure: bool,
) -> list[Receipt]:
    """Query Postgres for receipts matching parsed date and/or amount filters.
    Uses a UTC +-1 day SQL window and checks exact local dates in Python so it works
    identically on local Windows Postgres (no tzdata) and production Postgres."""
    stmt = select(Receipt).where(Receipt.business_id == business_id)

    # Narrow SQL by date bounds when every parsed date filter has concrete start/end.
    if parsed.dates and all(df.start is not None or df.end is not None for df in parsed.dates):
        if all(not df.approximate for df in parsed.dates):
            starts = [df.start for df in parsed.dates if df.start is not None]
            ends = [df.end for df in parsed.dates if df.end is not None]
            if len(starts) == len(parsed.dates):
                lo_utc = datetime.combine(min(starts) - timedelta(days=1), datetime.min.time(), tzinfo=timezone.utc)
                stmt = stmt.where(Receipt.occurred_at >= lo_utc)
            if len(ends) == len(parsed.dates):
                hi_utc = datetime.combine(max(ends) + timedelta(days=2), datetime.min.time(), tzinfo=timezone.utc)
                stmt = stmt.where(Receipt.occurred_at < hi_utc)

    # On pure exact amount queries, narrow SQL by total_amount (keeping NULL totals for Python item-sum fallback).
    if pure and parsed.amounts and all(af.op == "eq" and not af.approximate for af in parsed.amounts):
        amt_conds = [and_(Receipt.total_amount >= af.value - Decimal("1"), Receipt.total_amount <= af.value + Decimal("1")) for af in parsed.amounts]
        stmt = stmt.where(or_(Receipt.total_amount.is_(None), *amt_conds))

    stmt = stmt.order_by(Receipt.occurred_at.desc().nullslast()).limit(200)
    rows = list((await session.execute(stmt)).scalars().all())

    if pure:
        return [
            r for r in rows
            if _matches_dates(r, parsed.dates, tz_name) and _matches_total_amounts(r, parsed.amounts)
        ]

    # Mixed query: keep receipts matching dates and/or amounts (including line-item amounts when no total cue).
    both: list[Receipt] = []
    either: list[Receipt] = []
    for r in rows:
        d_ok = _matches_dates(r, parsed.dates, tz_name) if parsed.dates else False
        a_ok = _matches_any_amount(r, parsed.amounts) if parsed.amounts else False
        if parsed.dates and parsed.amounts:
            if d_ok and a_ok:
                both.append(r)
            elif d_ok or a_ok:
                either.append(r)
        elif d_ok or a_ok:
            both.append(r)
    return both + either


TYPO_SCAN_LIMIT = 500  # most recent receipts whose names are scanned for typo matches
TYPO_CANDIDATES = 8    # name-matched receipts added per question (the judge sees them all)
NAME_SKIP_WORDS = frozenset(_STOP)  # toko, pt, cv...: words that name no particular supplier or item


def _receipt_names(receipt: Receipt) -> list[str]:
    parsed = receipt.parsed_data or {}
    names = [str(it.get("name") or "") for it in parsed.get("items") or [] if isinstance(it, dict)]
    return [receipt.supplier or "", *names]


async def _typo_hits(
    session: AsyncSession,
    business_id: uuid.UUID,
    parsed: ParsedReceiptQuery,
) -> tuple[dict[uuid.UUID, tuple[int, float]], dict[uuid.UUID, Receipt]]:
    """Receipts whose supplier or item names match a question word exactly or as a typo
    (receipt_typos). The vocabulary is read from this business's receipts now, so a
    newly photographed supplier is matchable at once. Candidates only: verify() decides."""
    words = [w for w in parsed.residual_words if w.isalpha() and w not in _STOP]
    if not words:
        return {}, {}
    rows = (
        await session.execute(
            select(Receipt).options(defer(Receipt.embedding))  # names only: skip the vector
            .where(Receipt.business_id == business_id)
            .order_by(Receipt.occurred_at.desc().nullslast())
            .limit(TYPO_SCAN_LIMIT)
        )
    ).all()
    receipts = {row[0].id: row[0] for row in rows}
    vocabs = {rid: NameVocab.from_names(_receipt_names(r), NAME_SKIP_WORDS) for rid, r in receipts.items()}
    return match_receipts(words, vocabs), receipts


def _when(receipt: Receipt) -> tuple[float, float]:
    """Sort key: when it was bought, then when it was photographed; undated ones are oldest."""
    return tuple(d.timestamp() if isinstance(d, datetime) else 0.0 for d in (receipt.occurred_at, getattr(receipt, "created_at", None)))


def _condition(parsed: ParsedReceiptQuery) -> bool:
    """Does the question name anything besides "the newest": a thing, a shop, a day, an amount, a "not"?"""
    rest = parsed.unordered or parsed
    return parsed.has_date_or_amount or rest.has_negation_or_modifier or any(w not in _STOP for w in rest.residual_words)


def _named(
    parsed: ParsedReceiptQuery,
    hits: dict[uuid.UUID, tuple[int, float]],
    receipts: dict[uuid.UUID, Receipt],
    tz_name: str,
    unsure: int,
) -> list[Receipt]:
    """The receipts that carry the name asked about, newest first. "gula bukan gula aren" looks
    for gula on a line without aren; when no receipt has every word, those with the most words
    (misspelt ones too) count. These two are a guess, so only `unsure` of them are given and the
    meaning search keeps its places. Empty when another condition decides the order."""
    words = [w for w in parsed.residual_words if w.isalpha() and w not in _STOP]
    cut = next((i for i, w in enumerate(words) if w in NEGATIONS), len(words))
    wanted, unwanted = words[:cut], [w for w in words[cut + 1:] if w not in NEGATIONS]
    if not wanted or set(words) & (_MODIFIER_WORDS - NEGATIONS):
        return []

    def fits(r: Receipt) -> bool:
        supplier, *items = _receipt_names(r)
        if not mentions(" ".join([supplier, *items]), wanted):
            return False
        return not _word_overlap(supplier, unwanted) and any(not _word_overlap(i, unwanted) and _word_overlap(i, wanted) for i in items)

    exact = [] if unwanted else [r for r in receipts.values() if mentions(" ".join(_receipt_names(r)), wanted)]
    guess = [r for r in receipts.values() if fits(r)] if unwanted else [receipts[rid] for rid in best_matches(hits)]
    found = sorted((r for r in exact or guess if _matches_dates(r, parsed.dates, tz_name)), key=_when, reverse=True)
    return found if exact else found[:unsure]


def _word_overlap(text: str, words: Sequence[str]) -> int:
    if not words:
        return 0
    have = re.findall(r"[a-z0-9]+", _fold(text))
    return sum(1 for w in words if any(_close(alt, h) for alt in [w, *_SYNONYMS.get(w, [])] for h in have))


async def search_receipts(
    session: AsyncSession,
    business_id: uuid.UUID,
    query: str,
    k: int = TOP_K,
    max_distance: float | None = None,
    lexical: bool = True,
    *,
    tz_name: str = "Asia/Jakarta",
    now: datetime | None = None,
    asked: str | None = None,
    before_judge: Callable[[], Awaitable[None]] | None = None,
) -> list[Document]:
    """Top-k receipt matches for a natural-language question, as LangChain
    Documents (page_content = the embedded text, metadata = provenance).

    `asked`: the owner's own message, when `query` is a model's wording of it that may have
    dropped "terakhir". `before_judge` runs once everything is read and before the AI judges:
    the caller hands its database connection back there."""
    cutoff = MAX_DISTANCE if max_distance is None else max_distance
    clear_last_judge_outcome()

    if not lexical:
        query_vec = await embed_text(query)
        distance = Receipt.embedding.cosine_distance(query_vec).label("distance")
        rows = (
            await session.execute(
                select(Receipt, distance)
                .where(Receipt.business_id == business_id, Receipt.embedding.is_not(None))
                .order_by(distance)
                .limit(k)
            )
        ).all()
        return [
            _to_document(r, receipt_to_document_text(r), d)
            for r, d in rows
            if d is None or float(d) <= cutoff
        ]

    parsed = parse_receipt_query(query, now=now, tz_name=tz_name)

    # Pure exact date and/or exact total-amount question: resolve directly from structured DB columns.
    if parsed.is_pure_structured:
        matched = await _fetch_structured_receipts(session, business_id, parsed, tz_name=tz_name, pure=True)
        return [_to_document(r, receipt_to_document_text(r), None) for r in matched[: max(k, 20)]]

    said = [parsed] if asked is None else [parsed, parse_receipt_query(asked, now=now, tz_name=tz_name)]
    newest_first = any(p.newest_first for p in said)
    if newest_first and not any(_condition(p) for p in said):
        # "Nota terakhir": the dates alone answer it. Neither the meaning search nor the judge knows what is new.
        rows = await session.execute(
            select(Receipt).where(Receipt.business_id == business_id)
            .order_by(Receipt.occurred_at.desc().nulls_last(), Receipt.created_at.desc()).limit(k)
        )
        return [_to_document(r, receipt_to_document_text(r), None) for r in rows.scalars()]

    # Vector retrieval (semantic neighbours within cut-off).
    query_vec = await embed_text(query)
    distance = Receipt.embedding.cosine_distance(query_vec).label("distance")
    rows = (
        await session.execute(
            select(Receipt, distance)
            .where(Receipt.business_id == business_id, Receipt.embedding.is_not(None))
            .order_by(distance)
            .limit(k)
        )
    ).all()

    by_id: dict[uuid.UUID, tuple[Receipt, float | None, str]] = {}
    for r, d in rows:
        if d is None or float(d) <= cutoff:
            by_id[r.id] = (r, float(d) if d is not None else None, receipt_to_document_text(r))

    # Hybrid union: when the question names a date and/or amount, also pull structured DB matches
    # so receipts aren't missed by vector distance or missing embeddings.
    if parsed.has_date_or_amount:
        structured = await _fetch_structured_receipts(session, business_id, parsed, tz_name=tz_name, pure=False)
        for r in structured:
            if r.id not in by_id:
                by_id[r.id] = (r, None, receipt_to_document_text(r))

    # Name match (rag-fix-4): receipts whose item/supplier names the question spells, even
    # misspelt. A short typo question ("struk <item>?") can land just past the vector cut-off;
    # these candidates still go through verify(), so a word close to nothing real adds nothing.
    names = parsed.unordered or parsed
    lex_hits, lex_receipts = await _typo_hits(session, business_id, names)
    # Newest first before any cut, or the last purchase is lost among thirty of the same item.
    by_date = [r.id for r in _named(names, lex_hits, lex_receipts, tz_name, k)] if newest_first else []
    for rid in (by_date or best_matches(lex_hits))[:TYPO_CANDIDATES]:
        if rid not in by_id:
            r = lex_receipts[rid]
            by_id[rid] = (r, None, receipt_to_document_text(r))

    candidates = list(by_id.values())

    # Prune candidates that contradict an explicit, non-approximate calendar date constraint.
    if parsed.dates and all(df.explicit and not df.approximate for df in parsed.dates):
        candidates = [
            (r, d, t) for r, d, t in candidates
            if r.occurred_at is None or _matches_dates(r, parsed.dates, tz_name)
        ]

    # Prune candidates that contradict an explicit, exact receipt-total constraint
    # (only on strict total cues like "total"/"totalnya"/"nominal", never line-item "seharga").
    if parsed.amounts and not parsed.has_negation_or_modifier and all(
        af.strict_total and af.op == "eq" and not af.approximate for af in parsed.amounts
    ):
        candidates = [
            (r, d, t) for r, d, t in candidates
            if _receipt_total(r) is None or _matches_total_amounts(r, parsed.amounts)
        ]

    if not candidates:
        return []

    # Rank structured matches ahead of vector-only neighbours so hit@1 picks the date/amount match
    # first, then the receipts that name more of the question's words (typos included).
    place = {rid: i for i, rid in enumerate(by_date)}  # asked for the newest: date order goes first

    def _rank_key(item: tuple[Receipt, float | None, str]):
        r, dist, text = item
        if r.id in place:
            return (0, place[r.id])
        s_score = 0
        if parsed.dates and _matches_dates(r, parsed.dates, tz_name):
            s_score += 2
        if parsed.amounts and _matches_total_amounts(r, parsed.amounts):
            s_score += 2
        elif parsed.amounts and _matches_any_amount(r, parsed.amounts):
            s_score += 1
        lex_n, lex_score = lex_hits.get(r.id, (0, 0.0))
        w_hits = max(_word_overlap(text, parsed.residual_words), lex_n)
        dist_val = dist if dist is not None else cutoff
        return (1, -s_score, -w_hits, -lex_score, dist_val)

    candidates.sort(key=_rank_key)
    candidates = candidates[: max(k, 8)]

    if before_judge is not None:
        await before_judge()
    keep = await verify(
        query,
        [t for _r, _d, t in candidates],
        parsed=parsed,
        receipts=[r for r, _d, _t in candidates],
        tz_name=tz_name,
        now=now,
    )
    kept = [c for c, ok in zip(candidates, keep) if ok]
    if newest_first:
        kept.sort(key=lambda c: _when(c[0]), reverse=True)
    return [_to_document(receipt, text, dist) for receipt, dist, text in kept[:k]]
