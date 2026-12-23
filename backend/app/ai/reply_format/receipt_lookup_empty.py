"""Formatter for `search_history` when no matching receipt is found (receipt-lookup-empty)."""
from __future__ import annotations

import re

from app.ai.reply_format.core import ReplySpec, _t, register

_LEAD_PREFIX_RE = re.compile(
    r"^(?:"
    r"(?:apakah\s+)?(?:aku|saya|kita)?\s*(?:sudah\s+|udah\s+)?pernah\s+(?:beli|membeli)"
    r"|kapan\s+(?:terakhir\s+)?(?:beli|membeli)"
    r"|ada\s+(?:nota|struk|bon|resit)\s+(?:pembelian\s+|belian\s+)?"
    r"|cari\s+(?:nota|struk|bon|resit)\s+(?:pembelian\s+|belian\s+)?"
    r"|(?:did|have)\s+(?:i|we|you)\s+(?:ever\s+)?(?:buy|bought|purchase|purchased)"
    r"|when\s+did\s+(?:i|we)\s+(?:last\s+)?buy"
    r"|(?:any|find|show)\s+receipts?\s+(?:for|of)\s*"
    r")\s+",
    re.I,
)
_TAIL_NOISE_RE = re.compile(
    r"\s*(?:\b(?:before|yet|previously|earlier|ya|ga|gak|nggak|tidak|kah|sebelumnya)\b|[?.!])+$",
    re.I,
)


def _extract_receipt_subject(user_message: str) -> str:
    s = " ".join((user_message or "").strip().split())
    if not s:
        return ""
    stripped = _LEAD_PREFIX_RE.sub("", s, count=1)
    if stripped == s:
        return ""
    stripped = _TAIL_NOISE_RE.sub("", stripped).strip(" ?.!\"'")
    if 2 <= len(stripped) <= 50:
        return stripped
    return ""


@register("search_history")
def format_receipt_lookup_empty(facts: dict, user_message: str, lang: str, _tz_name: str) -> ReplySpec | None:
    if facts.get("receipt_check_failed"):
        return None
    matches = facts.get("matches")
    if not isinstance(matches, list) or matches:
        return None
    subject = _extract_receipt_subject(user_message)
    if subject:
        lead = _t(
            lang,
            f"Belum ada nota untuk *{subject}*.",
            f"No receipts found for *{subject}* in your history.",
            f"Tiada resit belian *{subject}* dalam rekod.",
        )
    else:
        lead = _t(
            lang,
            "Belum ada nota yang cocok di catatan.",
            "No matching receipts found in your history.",
            "Tiada resit yang sepadan dalam rekod.",
        )
    if facts.get("has_receipts"):
        foot = _t(
            lang,
            "_Coba cari pakai nama pemasok atau tanggal._",
            "_Try the supplier name or purchase date._",
            "_Cuba cari mengikut nama pembekal atau tarikh belian._",
        )
    else:
        foot = _t(
            lang,
            "_Kalau ada notanya, kirim fotonya ke chat ini untuk dicek sebelum dicatat._",
            "_If you have the receipts, send a photo of them to this chat for review before saving._",
            "_Jika ada resit, hantar fotonya ke sini untuk disemak sebelum direkodkan._",
        )
    return ReplySpec(fallback_lead=lead, footnote=foot, lock_lead=True)
