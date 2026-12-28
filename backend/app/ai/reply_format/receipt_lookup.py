"""Formatter for `search_history` when matching receipts are found (receipt-lookup)."""
from __future__ import annotations

import difflib
import re
from datetime import datetime
from decimal import Decimal

from app.ai.reply_format.core import (
    MONO_MAX,
    MONO_WIDTH,
    ReplySpec,
    _dec,
    _kv_line,
    _mono,
    _parse_rp_str,
    _t,
    fmt_date,
    fmt_qty,
    fmt_rp,
    register,
)
from app.services.rag_query import parse_receipt_query

MAX_MATCHES = 15

_ITEM_LINE_RE = re.compile(
    r"^(\d+(?:[.,]\d+)?)\s+([^\s]+)\s+(.+?)(?:\s+Rp\.?\s*([\d.,]+))?\s*$",
    re.I,
)
_RECEIPT_LINE_RP = re.compile(r"^(.+?)\s+Rp\.?\s*([\d.,]+)\s*$", re.I)
_QUERY_STOPWORDS = {
    "pernah", "beli", "membeli", "pembelian", "dari", "di", "ke", "sama", "nota", "struk", "bon",
    "terakhir", "kapan", "berapa", "brp", "ada", "ga", "gak", "nggak", "tidak", "ya", "yang", "yg",
    "toko", "supplier", "pembekal", "resit", "biasanya", "mana", "total", "tanggal", "tgl", "sudah",
    "have", "has", "had", "did", "do", "does", "i", "we", "you", "ever", "bought", "buy", "purchase",
    "purchased", "from", "at", "in", "on", "of", "the", "a", "an", "any", "receipt", "receipts",
    "when", "last", "where", "how", "much", "many", "before", "yet", "for", "with", "my", "our",
}


def _parse_receipt_items(content: str) -> list[dict]:
    items: list[dict] = []
    for raw_ln in (content or "").splitlines():
        ln = raw_ln.strip().lstrip("-• ").strip()
        if not ln:
            continue
        low = ln.lower()
        if low.startswith(("nota pembelian", "catatan stok", "supplier:", "tanggal:", "total")):
            continue
        if m := _ITEM_LINE_RE.match(ln):
            qty = _dec(m.group(1).replace(",", "."))
            unit = m.group(2).strip()
            name = m.group(3).strip()
            price = _parse_rp_str(m.group(4)) if m.group(4) else None
            if qty is not None and name:
                items.append({"qty": qty, "unit": unit, "name": name, "price": price, "raw": ln})
                continue
        if rm := _RECEIPT_LINE_RP.match(ln):
            items.append({"qty": None, "unit": "", "name": rm.group(1).strip(), "price": _parse_rp_str(rm.group(2)), "raw": ln})
        else:
            items.append({"qty": None, "unit": "", "name": ln, "price": None, "raw": ln})
    return items


def _item_match_score(query: str, supplier_tokens: set[str], item_name: str) -> float:
    q_low = (query or "").strip().lower()
    n_low = item_name.strip().lower()
    if not q_low or not n_low:
        return 0.0
    if n_low in q_low:
        return 1.0
    q_toks = {t for t in re.findall(r"[a-z0-9]+", q_low) if len(t) >= 2 and t not in _QUERY_STOPWORDS and t not in supplier_tokens}
    n_toks = {t for t in re.findall(r"[a-z0-9]+", n_low) if len(t) >= 2}
    if not q_toks or not n_toks:
        return 0.0
    overlap = q_toks & n_toks
    if n_toks <= q_toks:
        return 0.95
    if overlap:
        return 0.65 + 0.25 * (len(overlap) / max(len(q_toks), len(n_toks)))
    # Fuzzy check per token for minor typos (e.g. "arabika" vs "arabica").
    best_tok = max(
        (difflib.SequenceMatcher(None, qt, nt).ratio() for qt in q_toks for nt in n_toks),
        default=0.0,
    )
    return best_tok if best_tok >= 0.78 else 0.0


def _latest(matches: list[dict], entries: list[tuple[dict, dict]], user_message: str, lang: str, tz_name: str) -> str:
    """The lead for "kapan terakhir ...": the newest nota, not a sum over the ones shown."""
    dated = [m for m in matches if m.get("date")]
    if not dated or not parse_receipt_query(user_message or "", tz_name=tz_name).newest_first:
        return ""
    newest = max(dated, key=lambda m: datetime.fromisoformat(str(m["date"])))
    item = next((it for m, it in entries if m is newest), None)
    day = fmt_date(newest["date"], tz_name, lang, show_year=True)
    supplier = str(newest.get("supplier") or "").strip()
    of = _t(lang, f" dari {supplier}", f" from {supplier}", f" daripada {supplier}") if supplier else ""
    price = item["price"] if item else newest.get("total_amount")
    paren = f" ({fmt_rp(price, lang)})" if price is not None else ""
    if item is None:
        return _t(lang, f"Terakhir *{day}*{of}{paren}.", f"Last on *{day}*{of}{paren}.", f"Terakhir *{day}*{of}{paren}.")
    what = f"{fmt_qty(item['qty'], item['unit'], lang)} {item['name']}" if item["qty"] is not None else item["name"]
    return _t(
        lang, f"Terakhir beli *{day}*: *{what}*{of}{paren}.", f"Last bought on *{day}*: *{what}*{of}{paren}.",
        f"Terakhir beli *{day}*: *{what}*{of}{paren}.",
    )


@register("search_history")
def format_receipt_lookup_found(facts: dict, user_message: str, lang: str, tz_name: str) -> ReplySpec | None:
    if facts.get("receipt_check_failed"):
        return None
    matches = facts.get("matches")
    if not isinstance(matches, list) or not matches:
        return None

    n_total = len(matches)
    shown = matches[:MAX_MATCHES]
    suppliers_all = [str(m.get("supplier") or "").strip() for m in matches if m.get("supplier")]
    unique_suppliers = list(dict.fromkeys(suppliers_all))
    supplier_tokens = {
        tok
        for sup in unique_suppliers
        for tok in re.findall(r"[a-z0-9]+", sup.lower())
        if len(tok) >= 2
    }

    # Try to isolate the specific item asked about across all matching receipts.
    matched_entries: list[tuple[dict, dict]] = []
    for m in matches:
        parsed_items = _parse_receipt_items(str(m.get("content") or ""))
        scored = [
            (_item_match_score(user_message, supplier_tokens, it["name"]), it)
            for it in parsed_items
        ]
        scored = [pair for pair in scored if pair[0] >= 0.65]
        if scored:
            scored.sort(key=lambda pair: pair[0], reverse=True)
            matched_entries.append((m, scored[0][1]))

    latest = _latest(matches, matched_entries, user_message, lang, tz_name)
    if matched_entries:
        item_name = matched_entries[0][1]["name"]
        units_set = {it["unit"].lower() for _, it in matched_entries if it["unit"]}
        all_have_qty = all(it["qty"] is not None for _, it in matched_entries)
        all_have_price = all(it["price"] is not None for _, it in matched_entries)
        same_unit = len(units_set) == 1 and all_have_qty
        same_supplier = len(unique_suppliers) == 1 and len(matched_entries) == n_total

        total_qty_s = ""
        if same_unit:
            tot_q = sum((it["qty"] for _, it in matched_entries), Decimal(0))
            total_qty_s = fmt_qty(tot_q, matched_entries[0][1]["unit"], lang)
        total_price_s = ""
        if all_have_price:
            tot_p = sum((it["price"] for _, it in matched_entries), Decimal(0))
            total_price_s = fmt_rp(tot_p, lang)

        sup_phrase = (
            _t(lang, f" dari {unique_suppliers[0]}", f" from {unique_suppliers[0]}", f" daripada {unique_suppliers[0]}")
            if same_supplier
            else ""
        )
        price_paren = f" ({total_price_s})" if total_price_s else ""
        if total_qty_s:
            lead = _t(
                lang,
                f"Pernah — *{total_qty_s} {item_name}*{sup_phrase}{price_paren}.",
                f"Yes — *{total_qty_s} {item_name}*{sup_phrase}{price_paren}.",
                f"Pernah — *{total_qty_s} {item_name}*{sup_phrase}{price_paren}.",
            )
        else:
            lead = _t(
                lang,
                f"Pernah — *{item_name}* tercatat di *{len(matched_entries)}* nota{sup_phrase}{price_paren}.",
                f"Yes — *{item_name}* appears on *{len(matched_entries)}* {'receipt' if len(matched_entries) == 1 else 'receipts'}{sup_phrase}{price_paren}.",
                f"Pernah — *{item_name}* direkod dalam *{len(matched_entries)}* resit{sup_phrase}{price_paren}.",
            )
        sub = _t(
            lang,
            f"{len(matched_entries)} nota cocok",
            f"{len(matched_entries)} matching {'receipt' if len(matched_entries) == 1 else 'receipts'}",
            f"{len(matched_entries)} resit sepadan",
        )
        if latest:
            lead = latest
            n = len(matched_entries)
            sub = "" if n == 1 else _t(lang, f"{n} nota terbaru", f"{n} newest receipts", f"{n} resit terbaharu")

        mlines: list[str] = []
        shown_entries = matched_entries[:MAX_MATCHES]
        rendered_dates = [
            fmt_date(m.get("date"), tz_name, lang, show_year=True) or _t(lang, "Tanpa tgl", "No date", "Tiada tarikh")
            for m, _ in shown_entries
        ]
        date_w = max((len(d) for d in rendered_dates), default=0) if same_supplier else 0
        for (m, it), dt in zip(shown_entries, rendered_dates):
            qty_s = fmt_qty(it["qty"], it["unit"], lang) if it["qty"] is not None else ""
            price_s = fmt_rp(it["price"], lang) if it["price"] is not None else "—"
            sup = str(m.get("supplier") or _t(lang, "Nota", "Receipt", "Resit")).strip()
            if same_supplier:
                dt_col = f"{dt:>{date_w}}"
                left = f"{dt_col} · {qty_s}" if qty_s else dt_col
                mlines.append(_kv_line(left, price_s, MONO_WIDTH))
            else:
                head_ln = f"{dt} · {sup}"
                if len(head_ln) <= MONO_MAX:
                    mlines.append(head_ln)
                    mlines.append(_kv_line(f"  {qty_s}" if qty_s else "  ", price_s, MONO_WIDTH))
                else:
                    mlines.append(sup)
                    mlines.append(_kv_line(f"  {dt} · {qty_s}" if qty_s else f"  {dt}", price_s, MONO_WIDTH))

        foot = ""
        if len(matched_entries) > MAX_MATCHES:
            extra = len(matched_entries) - MAX_MATCHES
            foot = _t(lang, f"_+{extra} nota lainnya._", f"_+{extra} more receipts._", f"_+{extra} resit lain._")
        return ReplySpec(fallback_lead=lead, subline=sub, block=_mono(mlines), footnote=foot, lock_lead=True)

    # General receipt match (e.g., query by date or total amount, not a specific item).
    lead = _t(
        lang,
        f"Ditemukan *{n_total}* nota yang cocok.",
        f"Found *{n_total}* matching {'receipt' if n_total == 1 else 'receipts'}.",
        f"Dijumpai *{n_total}* resit yang sepadan.",
    )
    if latest:
        lead = latest
    mlines = []
    for m in shown:
        sup = str(m.get("supplier") or _t(lang, "Nota", "Receipt", "Resit")).strip()
        dt = fmt_date(m.get("date"), tz_name, lang, show_year=True)
        tot = fmt_rp(m["total_amount"], lang) if m.get("total_amount") is not None else "—"
        items_parsed = _parse_receipt_items(str(m.get("content") or ""))
        ic = len(items_parsed)
        iword = ("item" if ic == 1 else "items") if lang == "en" else "item"
        head_ln = f"{dt} · {sup}" if dt else sup
        if len(head_ln) <= MONO_MAX:
            mlines.append(head_ln)
            mlines.append(_kv_line(f"  {ic} {iword}", tot, MONO_WIDTH))
        else:
            mlines.append(sup)
            mlines.append(_kv_line(f"  {dt} · {ic} {iword}" if dt else f"  {ic} {iword}", tot, MONO_WIDTH))

    foot = ""
    if n_total > MAX_MATCHES:
        extra = n_total - MAX_MATCHES
        foot = _t(lang, f"_+{extra} nota lainnya._", f"_+{extra} more receipts._", f"_+{extra} resit lain._")
    return ReplySpec(fallback_lead=lead, block=_mono(mlines), footnote=foot, lock_lead=True)
