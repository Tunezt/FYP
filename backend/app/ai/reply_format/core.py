"""Core deterministic phone-width WhatsApp formatting helpers and registry (U5).

Every figure comes verbatim from the metric-registry `facts` dict passed by
`app.ai.tools` — this package never computes a new financial metric or sums
unrelated fields (no double-counting COGS + expenses, no invented averages).
"""
from __future__ import annotations

import difflib
import re
from dataclasses import dataclass, field
from datetime import datetime
from decimal import Decimal, InvalidOperation, ROUND_HALF_UP
from typing import Any, Callable
from zoneinfo import ZoneInfo

MONO_WIDTH = 30
MONO_MAX = 31

_MONTHS_ID = ("Jan", "Feb", "Mar", "Apr", "Mei", "Jun", "Jul", "Agu", "Sep", "Okt", "Nov", "Des")
_MONTHS_MS = ("Jan", "Feb", "Mac", "Apr", "Mei", "Jun", "Jul", "Ogo", "Sep", "Okt", "Nov", "Dis")
_MONTHS_EN = ("Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec")

_PERIOD_LABELS: dict[str, dict[str, str]] = {
    "today": {"id": "hari ini", "ms": "hari ini", "en": "today"},
    "yesterday": {"id": "kemarin", "ms": "semalam", "en": "yesterday"},
    "this_week": {"id": "minggu ini", "ms": "minggu ini", "en": "this week"},
    "last_week": {"id": "minggu lalu", "ms": "minggu lalu", "en": "last week"},
    "this_month": {"id": "bulan ini", "ms": "bulan ini", "en": "this month"},
    "last_month": {"id": "bulan lalu", "ms": "bulan lalu", "en": "last month"},
    "last_7_days": {"id": "7 hari terakhir", "ms": "7 hari lepas", "en": "the last 7 days"},
    "last_30_days": {"id": "30 hari terakhir", "ms": "30 hari lepas", "en": "the last 30 days"},
}

_PERIOD_SHORT: dict[str, dict[str, str]] = {
    "today": {"id": "Hari ini", "ms": "Hari ini", "en": "Today"},
    "yesterday": {"id": "Kemarin", "ms": "Semalam", "en": "Yesterday"},
    "this_week": {"id": "Minggu ini", "ms": "Minggu ini", "en": "This week"},
    "last_week": {"id": "Minggu lalu", "ms": "Minggu lalu", "en": "Last week"},
    "this_month": {"id": "Bulan ini", "ms": "Bulan ini", "en": "This month"},
    "last_month": {"id": "Bulan lalu", "ms": "Bulan lalu", "en": "Last month"},
    "last_7_days": {"id": "7 hari", "ms": "7 hari", "en": "Last 7d"},
    "last_30_days": {"id": "30 hari", "ms": "30 hari", "en": "Last 30d"},
}

_EN_PLURAL_UNITS = {
    "cup": "cups",
    "liter": "liters",
    "bottle": "bottles",
    "pack": "packs",
    "slice": "slices",
    "serving": "servings",
    "box": "boxes",
    "bag": "bags",
}

_RAW_NUM_RE = re.compile(r"\d+(?:[.,]\d+)?")
_FENCE_RE = re.compile(r"```.*?```", re.S)
_RP_GLUE_RE = re.compile(r"\bRp (?=\d)")

_BUILDERS: dict[str, list[Callable[..., ReplySpec | None]]] = {}


@dataclass(frozen=True)
class LeadContract:
    """Typed numeric, sign, direction, and label contract for an LLM headline.

    Every Rp amount, percentage, and plain number in an LLM-written opening line
    must match the specific slot it claims — a transaction count cannot pass as
    a Rupiah figure, HPP/COGS cannot pass as recorded expenses, a loss cannot
    read as a profit or double-negative ("rugi -Rp 25.000"), and a drop cannot
    carry an up-word ("naik 20%").
    """

    allowed_rp: tuple[Decimal, ...] = ()
    required_rp: Decimal | None = None
    allowed_pct: tuple[Decimal, ...] = ()
    required_pct: Decimal | None = None
    allowed_plain: tuple[Decimal, ...] = ()
    required_plain: Decimal | None = None
    # "up" | "down" | "flat" | "profit" | "loss" | "nonneg" | None
    polarity: str | None = None
    forbidden_labels: tuple[str, ...] = ()
    required_labels: tuple[str, ...] = ()
    entity_names: tuple[str, ...] = ()


@dataclass
class ReplySpec:
    """Prepared deterministic layout attached to an assistant reply."""

    fallback_lead: str
    subline: str = ""
    block: str = ""
    footnote: str = ""
    lock_lead: bool = False
    allow_warning: bool = False
    forbid_pcs: bool = False
    allowed_numbers: set[str] = field(default_factory=set)
    lead_contract: LeadContract | None = None
    hint: str = ""

    def render(self, lead: str) -> str:
        head = glue_rp(lead.strip() or self.fallback_lead)
        if self.subline:
            head = f"{head}\n{glue_rp(self.subline)}"
        parts = [head]
        if self.block:
            parts.append(_glue_rp_outside_fences(self.block))
        if self.footnote:
            parts.append(glue_rp(self.footnote))
        return "\n\n".join(parts)


def register(intent: str) -> Callable[[Callable[..., ReplySpec | None]], Callable[..., ReplySpec | None]]:
    """Register a per-screen / per-intent formatter handler."""

    def _wrap(fn: Callable[..., ReplySpec | None]) -> Callable[..., ReplySpec | None]:
        bucket = _BUILDERS.setdefault(intent, [])
        if fn not in bucket:
            bucket.append(fn)
        return fn

    return _wrap


def build_reply_spec(
    intent: str,
    facts: dict | None,
    user_message: str,
    lang: str,
    tz_name: str = "Asia/Jakarta",
) -> ReplySpec | None:
    """Return a deterministic `ReplySpec` for supported tool intents, or None."""
    if not isinstance(facts, dict):
        return None
    lc = _lang_code(lang)
    for fn in _BUILDERS.get(intent, ()):
        spec = fn(facts, user_message, lc, tz_name)
        if spec is not None:
            return spec
    return None


# ── formatting helpers ───────────────────────────────────────────────────────


def _dec(value: Any) -> Decimal | None:
    if value is None or isinstance(value, bool):
        return None
    try:
        return Decimal(str(value))
    except (InvalidOperation, ValueError, TypeError):
        return None


def _lang_code(lang: str | None) -> str:
    return lang if lang in ("id", "ms", "en") else "id"


def _t(lang: str, id_s: str, en_s: str, ms_s: str | None = None) -> str:
    if lang == "en":
        return en_s
    if lang == "ms" and ms_s is not None:
        return ms_s
    return id_s


def glue_rp(text: str) -> str:
    """Keep 'Rp' glued to its amount with a non-breaking space in prose."""
    return _RP_GLUE_RE.sub("Rp\u00a0", text)


def _glue_rp_outside_fences(text: str) -> str:
    """Apply `glue_rp` only outside triple-backtick monospace fences."""
    pieces = _FENCE_RE.split(text)
    fences = _FENCE_RE.findall(text)
    out = glue_rp(pieces[0])
    for fence, piece in zip(fences, pieces[1:]):
        out += fence + glue_rp(piece)
    return out


def fmt_int(value: Any, lang: str = "id") -> str:
    d = _dec(value)
    if d is None:
        return "0"
    n = int(d.quantize(Decimal("1"), rounding=ROUND_HALF_UP))
    s = f"{n:,}"
    return s if lang == "en" else s.replace(",", ".")


def fmt_rp(value: Any, lang: str = "id", *, signed: bool = False) -> str:
    """Whole rupiah: a share of a discount or an average has cents, money in a hand has not."""
    whole = int((_dec(value) or Decimal(0)).quantize(Decimal(1), rounding=ROUND_HALF_UP))
    sign = "-" if whole < 0 else ("+" if signed and whole > 0 else "")
    return f"{sign}Rp {fmt_int(abs(whole), lang)}"


_RP_CENTS_RE = re.compile(r"(\bRp\.?[ \u00a0]*-?)(\d{1,3}(?:([.,])\d{3})+|\d{4,})(?!\3)[.,](\d{1,2})(?![\d.,]*\d)")


def whole_rp(text: str) -> str:
    """The same in a sentence a model wrote: "Rp 3.201.263,95" is "Rp 3.201.264"."""
    def one(m: re.Match) -> str:
        sep = m[3] or ""
        n = int(re.sub(r"\D", "", m[2])) + (int(m[4].ljust(2, "0")) >= 50)
        return m[1] + (f"{n:,}".replace(",", sep) if sep else str(n))

    return _RP_CENTS_RE.sub(one, text)


def fmt_pct(value: Any, lang: str = "id", *, signed: bool = False) -> str:
    d = _dec(value)
    if d is None:
        return "0%"
    q = d.quantize(Decimal("0.1"), rounding=ROUND_HALF_UP)
    if q == 0:
        q = Decimal("0.0")
    sign = "-" if q < 0 else ("+" if signed and q > 0 else "")
    s = f"{abs(q):.1f}"
    if s.endswith(".0"):
        s = s[:-2]
    if lang != "en":
        s = s.replace(".", ",")
    return f"{sign}{s}%"


def fmt_num(value: Any, lang: str = "id") -> str:
    d = _dec(value)
    if d is None or d == 0:
        return "0"
    sign = "-" if d < 0 else ""
    ad = abs(d).normalize()
    s = format(ad, "f")
    if "." in s:
        s = s.rstrip("0").rstrip(".")
        if "." in s:
            whole, frac = s.split(".", 1)
            sep, dec = (",", ".") if lang == "en" else (".", ",")
            whole_s = f"{int(whole):,}".replace(",", sep)
            return f"{sign}{whole_s}{dec}{frac}"
    sep = "," if lang == "en" else "."
    return f"{sign}{int(s):,}".replace(",", sep)


def fmt_qty(value: Any, unit: str = "", lang: str = "id", *, scale_small: bool = False) -> str:
    d = _dec(value)
    u = (unit or "").strip()
    if d is None:
        return f"? {u}".strip()
    if scale_small and Decimal(0) < abs(d) < Decimal(1):
        ul = u.lower()
        if ul == "kg":
            d = (d * Decimal(1000)).quantize(Decimal("0.1"), rounding=ROUND_HALF_UP)
            u = "g"
        elif ul in ("l", "liter", "litre"):
            d = (d * Decimal(1000)).quantize(Decimal("0.1"), rounding=ROUND_HALF_UP)
            u = "ml"
    if lang == "en" and u and abs(d) != Decimal(1):
        u = _EN_PLURAL_UNITS.get(u.lower(), u)
    num_s = fmt_num(d, lang)
    return f"{num_s} {u}".strip()


def fmt_stock(value: Any, unit: str = "", lang: str = "id") -> str:
    """What is left of an item, with the digits and the word of the stock page and the warnings."""
    d = _dec(value)
    if d is None:
        return fmt_qty(value, unit, lang)
    if d <= 0:
        return _t(lang, "habis", "out of stock", "habis")
    return fmt_qty(d.quantize(Decimal("0.001" if abs(d) < Decimal("0.1") else "0.01"), rounding=ROUND_HALF_UP), unit, lang)


def fmt_days_left(days: Any, lang: str = "id") -> str:
    """"±0,5"; a little left is "<0,1" and not "±0", as in the warnings (velocity.days_text)."""
    n = fmt_num(days, lang)
    if n == "0":
        return "<0.1" if lang == "en" else "<0,1"
    return f"~{n}" if lang == "en" else f"±{n}"


def fmt_date(raw: Any, tz_name: str = "Asia/Jakarta", lang: str = "id", *, show_year: bool = False) -> str:
    if not raw:
        return ""
    s = str(raw).strip()
    dt: datetime | None = None
    try:
        dt = datetime.fromisoformat(s.replace("Z", "+00:00"))
    except ValueError:
        try:
            dt = datetime.strptime(s[:10], "%Y-%m-%d")
        except ValueError:
            return s[:10]
    if dt.tzinfo is not None:
        try:
            dt = dt.astimezone(ZoneInfo(tz_name or "Asia/Jakarta"))
        except Exception:
            pass
    months = _MONTHS_EN if lang == "en" else (_MONTHS_MS if lang == "ms" else _MONTHS_ID)
    base = f"{dt.day} {months[dt.month - 1]}"
    return f"{base} {dt.year}" if show_year else base


def _en_in(label: str) -> str:
    return f"in {label}" if label.startswith("the ") else label


def _parse_rp_str(raw: str) -> Decimal | None:
    n = raw.strip()
    if m := re.fullmatch(r"(\d{1,3}(?:\.\d{3})+)(?:,(\d{1,2}))?", n):
        return _dec(m[1].replace(".", "") + (f".{m[2]}" if m[2] else ""))
    if m := re.fullmatch(r"(\d{1,3}(?:,\d{3})+)(?:\.(\d{1,2}))?", n):
        return _dec(m[1].replace(",", "") + (f".{m[2]}" if m[2] else ""))
    return _dec(n.replace(",", "."))


def _period_label(period: str | None, fallback: str | None, lang: str) -> str:
    if period and period in _PERIOD_LABELS:
        return _PERIOD_LABELS[period][lang]
    return (fallback or "").strip() or _PERIOD_LABELS["today"][lang]


def _period_short(period: str | None, fallback: str | None, lang: str) -> str:
    if period and period in _PERIOD_SHORT:
        return _PERIOD_SHORT[period][lang]
    raw = (fallback or "").strip()
    return raw[:14] if raw else _PERIOD_SHORT["today"][lang]


def _trim(text: str, limit: int) -> str:
    if len(text) <= limit:
        return text
    return text[: max(1, limit - 1)].rstrip() + "…"


def _mono(lines: list[str]) -> str:
    """Wrap pre-aligned lines in WhatsApp triple-backtick monospace."""
    cleaned = [ln.rstrip() for ln in lines]
    while cleaned and not cleaned[0]:
        cleaned.pop(0)
    while cleaned and not cleaned[-1]:
        cleaned.pop()
    if not cleaned:
        return ""
    text = "\n".join(cleaned)
    return f"```{text}```"


def _kv_line(left: str, right: str, width: int = MONO_WIDTH) -> str:
    gap = width - len(left) - len(right)
    if gap >= 1:
        return f"{left}{' ' * gap}{right}"
    max_left = max(4, MONO_MAX - len(right) - 1)
    return f"{_trim(left, max_left)} {right}"


def _kv_table(rows: list[tuple[str, str] | None], width: int = MONO_WIDTH) -> str:
    """Render aligned label/value rows inside ```monospace```.

    `None` inserts a hairline rule; `("", "")` inserts a blank separator line.
    """
    needed = max(
        (len(l) + 2 + len(r) for row in rows if row and (row[0] or row[1]) for l, r in [row]),
        default=width,
    )
    w = min(MONO_MAX, max(width, needed))
    out: list[str] = []
    for row in rows:
        if row is None:
            out.append("─" * w)
        elif not row[0] and not row[1]:
            out.append("")
        else:
            out.append(_kv_line(row[0], row[1], w))
    return _mono(out)


def _norm_num_token(d: Decimal) -> set[str]:
    """Canonical string tokens accepted for a numeric value in an LLM headline."""
    ad = abs(d)
    out = set()
    for candidate in (
        ad,
        ad.quantize(Decimal("1"), rounding=ROUND_HALF_UP),
        ad.quantize(Decimal("0.1"), rounding=ROUND_HALF_UP),
    ):
        s = format(candidate.normalize(), "f")
        if "." in s:
            s = s.rstrip("0").rstrip(".")
        out.add(s or "0")
    return out


def collect_allowed_numbers(facts: Any, extras: tuple[Any, ...] = ()) -> set[str]:
    """Gather every numeric value present in `facts` (plus explicit display extras)."""
    allowed: set[str] = set()

    def walk(obj: Any) -> None:
        if isinstance(obj, bool) or obj is None:
            return
        if isinstance(obj, (int, float, Decimal)):
            d = _dec(obj)
            if d is not None:
                allowed.update(_norm_num_token(d))
        elif isinstance(obj, str):
            for tok in _RAW_NUM_RE.findall(obj):
                d = _dec(tok.replace(",", "."))
                if d is not None:
                    allowed.update(_norm_num_token(d))
        elif isinstance(obj, dict):
            for v in obj.values():
                walk(v)
        elif isinstance(obj, (list, tuple)):
            for v in obj:
                walk(v)

    walk(facts)
    for ex in extras:
        d = _dec(ex)
        if d is not None:
            allowed.update(_norm_num_token(d))
    return allowed


def _cap_first(s: str) -> str:
    return s[:1].upper() + s[1:] if s else s


def _rank_closest_names(query: str, known: list[str]) -> list[str]:
    """Place closest-name matches to `query` first, then alphabetical."""
    q_low = (query or "").strip().lower()
    if not q_low or not known:
        return list(known)
    q_tokens = {tok for tok in re.findall(r"[a-z0-9]+", q_low) if len(tok) >= 3}

    def _score(name: str) -> tuple[int, float, str]:
        nl = name.lower()
        n_tokens = {tok for tok in re.findall(r"[a-z0-9]+", nl) if len(tok) >= 3}
        overlap = len(q_tokens & n_tokens)
        sub = int(any(t in nl for t in q_tokens)) if q_tokens else 0
        ratio = difflib.SequenceMatcher(None, q_low, nl).ratio()
        close = overlap > 0 or sub > 0 or ratio >= 0.45
        if close:
            return (0, -(overlap * 2 + sub + ratio), nl)
        return (1, 0.0, nl)

    return sorted(known, key=_score)


def _not_found_spec(query: str, known: list[str], kind: str, lang: str) -> ReplySpec:
    q = (query or "").strip() or _t(lang, "yang dicari", "that item", "yang dicari")
    if kind == "supplier":
        lead = _t(
            lang,
            f"*{q}* belum ada di daftar supplier.",
            f"*{q}* is not in your supplier list yet.",
            f"*{q}* belum ada dalam senarai pembekal.",
        )
        heading = _t(lang, "Supplier terdata", "Tracked suppliers", "Pembekal berdaftar")
    elif kind == "customer":
        lead = _t(
            lang,
            f"*{q}* tidak ditemukan di daftar pelanggan.",
            f"*{q}* was not found in your customer list.",
            f"*{q}* tidak dijumpai dalam senarai pelanggan.",
        )
        heading = ""
    else:
        lead = _t(
            lang,
            f"*{q}* belum ada di daftar barang.",
            f"*{q}* is not in your item list yet.",
            f"*{q}* belum ada dalam senarai barang.",
        )
        heading = _t(lang, "Barang terdata", "Tracked items", "Barang berdaftar")

    block = ""
    footnote = ""
    if known:
        ranked = _rank_closest_names(q, known)
        shown = ranked if len(ranked) <= 18 else ranked[:12]
        block = f"*{heading}:*\n" + "\n".join(f"- {name}" for name in shown)
        if len(ranked) <= 18:
            if kind != "supplier":
                footnote = _t(
                    lang,
                    "_Lihat atau tambah barang di halaman Stok._",
                    "_View or add items on the Inventory page._",
                    "_Lihat atau tambah barang di halaman Stok._",
                )
        else:
            if len(ranked) >= 25:
                # tools.py caps known_items at 25, so avoid understating with an exact +N.
                if kind == "supplier":
                    footnote = _t(lang, "_Menampilkan yang paling mirip — ada supplier lainnya._", "_Showing closest matches — more suppliers recorded._", "_Memaparkan yang paling hampir — ada pembekal lain._")
                else:
                    footnote = _t(
                        lang,
                        "_Menampilkan yang paling mirip — lihat daftar lengkap di halaman Stok._",
                        "_Showing closest matches — see the full list on the Inventory page._",
                        "_Memaparkan yang paling hampir — lihat senarai penuh di halaman Stok._",
                    )
            else:
                extra = len(ranked) - len(shown)
                if kind == "supplier":
                    footnote = _t(lang, f"_+{extra} supplier lainnya._", f"_+{extra} more suppliers._", f"_+{extra} pembekal lain._")
                else:
                    footnote = _t(
                        lang,
                        f"_+{extra} lainnya — lihat semua di halaman Stok._",
                        f"_+{extra} more — see all on the Inventory page._",
                        f"_+{extra} lagi — lihat semua di halaman Stok._",
                    )
    return ReplySpec(fallback_lead=lead, block=block, footnote=footnote, lock_lead=True)
