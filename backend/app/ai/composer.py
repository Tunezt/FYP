"""Response composition — the deliberate final step every path converges into.

Everything upstream (tools / RAG / vision) produces structured facts; this call
turns them into one natural WhatsApp reply in the owner's language. Kept
separate from the "figure it out" logic so the two concerns never tangle.
"""
import json
import logging
import re
from decimal import Decimal

from app.ai.gemini import clear_last_call_meta, generate_text
from app.ai.refusal import _MS_MARKERS, detect_language as detect_refusal_language
from app.ai.reply_format import (
    LeadContract,
    ReplySpec,
    _dec,
    _norm_num_token,
    _parse_rp_str,
    build_reply_spec,
    whole_rp,
)
from app.models import Business

logger = logging.getLogger("ai.composer")

_EN = {
    "the", "is", "are", "what", "what's", "how", "much", "many", "did", "do", "does", "i", "my", "me", "we", "our",
    "today", "yesterday", "week", "month", "sell", "sold", "sales", "stock", "left", "best", "selling", "item",
    "show", "tell", "profit", "this", "last", "of", "and", "to", "for", "have", "has", "was", "were", "can", "you",
    "which", "who", "when", "any", "low", "need", "give", "total", "revenue", "how's", "it", "in", "on",
    "hi", "hey", "hello", "there", "thanks", "thank", "please", "help", "morning", "afternoon", "evening",
}
_ID = {
    "yang", "yg", "apa", "berapa", "brp", "berapaan", "ga", "gak", "nggak", "tidak", "bisa", "hari", "ini", "itu",
    "kemarin", "minggu", "bulan", "stok", "untung", "rugi", "laku", "terlaris", "jual", "jualan", "penjualan",
    "pengeluaran", "omzet", "omset", "modal", "belanja", "pelanggan", "kasir", "nota", "struk", "selisih", "menipis",
    "kurang", "paling", "dan", "di", "ke", "dari", "sama", "aku", "saya", "kita", "dong", "ya", "kah", "mau", "tolong",
    "sisa", "habis", "gimana", "gmn", "bagaimana", "pernah", "beli", "semalam", "tinggal", "ada", "udah", "sudah",
    "belum", "kopi", "toko", "boleh", "aja", "saja", "lagi", "terakhir", "tadi", "besok", "sekarang", "porsi", "gelas",
    "bahan", "harga", "hrg", "tgl", "dmn", "kpn", "knp", "mana", "siapa",
}


def detect_language(text: str) -> str | None:
    """"English" or "Indonesian/Malay" when the message clearly is; None when unsure
    or mixed (so the business default applies). Deterministic: a model-judged language
    flipped to Indonesian 3 of 3 times on English questions (fin-p0-7), while mixed
    questions like 'stock left berapa' on an Indonesian cafe must stay Indonesian."""
    raw = (text or "").lower()
    words = re.findall(r"[a-z']+", raw)
    en = sum(w in _EN for w in words)
    idn = sum(w in _ID for w in words)
    ms = len(_MS_MARKERS.findall(raw))
    local = idn + ms
    if en >= 2 and local == 0:
        return "English"
    if local >= 1 and en == 0:
        return "Indonesian"
    if local > en and local >= 1:
        return "Indonesian"
    return None


def resolve_reply_language(text: str, default: str = "id") -> str:
    """Return 'id', 'ms', or 'en' for formatting and sending the reply."""
    default = default if default in ("id", "ms", "en") else "id"
    detected = detect_language(text)
    if detected == "English":
        return "en"
    if detected == "Indonesian":
        return "ms" if detect_refusal_language(text, default=default) == "ms" else "id"
    return default


_SYSTEM = """You are the WhatsApp assistant for {business_name}, a small {business_type}.
You are texting with the owner. Compose ONE short WhatsApp reply.

Rules:
- {language_rule}
- {voice_rule}
- Layout for a busy owner reading on a phone:
  * The FIRST LINE answers the question in one short, complete sentence that names
    what was asked about, with the key figure in bold: e.g. "Stok <item> masih
    *<qty> <unit>*." or "Bulan ini untung *Rp <amount>*." Never a bare number or a
    fragment, never a greeting, never the question repeated back, never generic
    filler like "Here is your list" or "Berikut datanya". When the owner asks for
    a list or ranking, the first line names the top entry ("Paling laku minggu
    ini: *<item>*, <qty> terjual."), never a sum the facts do not give.
  * Then only the details that back it up: short lines, one fact per line, a blank
    line between blocks. Leave out what was not asked, but never drop a distinction
    the owner acts on (which items are new vs updated, which price is missing).
  * 3 or more items (menus, items, suppliers) go in a list, one per line: "1. " when
    ranked, "- " otherwise. One or two items stay in a sentence.
  * WhatsApp markup only: *bold* with ONE asterisk each side for the one to two key
    figures only, always with their unit (*5 kg*, *Rp 180.000*), never a bare digit
    and never every row in a list; _italic_ for a side note. Never **double asterisks**,
    never # headings, never [text](link), never tables: WhatsApp shows those literally.
    Put a minus sign BEFORE Rp (-Rp 25.000, never Rp -25.000).
  * Emoji: at most one in the whole reply, as a marker at the start of a line (⚠️ for
    a warning, ✅ for done), never as decoration at the end.
- The FACTS block is ground truth from the business database. Never contradict it,
  never invent numbers, and never add two separate fields together (e.g. NEVER sum
  recorded_expenses and cost_of_goods_estimate). If the facts show something wasn't
  found, say so and mention what IS tracked.
- Names: write every item, ingredient, menu and supplier name exactly as the FACTS
  spell it. Never shorten, translate or merge one into another: an ingredient is
  never called by the name of the menu item it goes into, or the reverse, even when
  the owner's message used the other word.
- Currency: format amounts as Rp 1.250.000 (dot thousands, comma decimal for
  percentages like 12,5%) in Indonesian, or Rp 1,250,000 (comma thousands, dot
  decimal for percentages like 12.5%) in English.
- Quantities: include the exact unit from FACTS (kg, pcs, liter). If a sales row has
  no unit, say "terjual" (ID) or "sold" (EN) — never invent "pcs" for drinks or dishes.
  Round sensibly; whole numbers without ".0" (7 pcs, not 7.0 pcs).
- Facts only. State what the FACTS say; never explain WHY something is so unless a
  fact gives the reason, and never describe how the system or its data works.
- Never offer, promise or hint at an action you cannot do. You can only answer from
  the FACTS, and record what the owner explicitly asked for in their message. Do NOT
  say things like "mau saya bantu update harganya / set up promo / catatkan?"
  or "want me to ...". If a next step exists, name where the owner does it (the
  dashboard) only if the FACTS say so.
- Promos: `is_active` true means the promo IS running, even with 0 applications;
  say "jalan tapi belum dipakai" (running, not used yet), never "tidak ada promo".
  Only say a promo is not running when `is_active` is false or the list is empty.
- Only add a low-stock warning (⚠️) when FACTS explicitly include
  below_reorder_threshold=true or low days_remaining — never invent a warning.
"""


# P2-2: one voice on every reply, whichever path wrote it (the classifier's
# clarify text uses the same rule). The audit saw "Boss", "Kak" and "bos" in one chat.
VOICE_RULE = (
    "Voice: the cafe's own friendly assistant, warm and direct, never corporate. In "
    "Indonesian call yourself \"aku\" and the owner \"kamu\"; in English, \"I\" and \"you\". "
    "Never address the owner with a title or nickname (no Boss, bos, Kak, Bapak, Ibu, Anda, "
    "Bro, Sis), and never open with an exclamation like \"Siap!\" or \"Wah!\"."
)


def _language_rule(message: str, default: str) -> str:
    resolved = resolve_reply_language(message, default or "id")
    detected = detect_language(message)
    if detected == "English":
        return (
            "The owner wrote in ENGLISH. Your WHOLE reply MUST be in English, not Indonesian. "
            "Format Rupiah as Rp 1,250,000 (comma thousands) and decimals with a dot (e.g. 12.5%)."
        )
    if resolved == "ms":
        return (
            "Reply in Bahasa Malaysia (Malay), not Indonesian (e.g. 'jualan', 'perbelanjaan', 'baki stok', 'semalam'). "
            f"Default language: {default}."
        )
    if detected == "Indonesian":
        return "The owner wrote in Bahasa Indonesia (or Malay). Reply in Indonesian."
    if default == "en":
        return (
            "Reply in ENGLISH. Your WHOLE reply MUST be in English, not Indonesian. "
            "Format Rupiah as Rp 1,250,000 (comma thousands) and decimals with a dot (e.g. 12.5%). "
            "Default language: en."
        )
    return (
        "Reply in the same language the owner used (Bahasa Indonesia, Bahasa Malaysia, or "
        f"English; mirror their mix). Default language: {default}."
    )


_RP_LEAD_ZERO_RE = re.compile(r"\bRp\.?(?:\u00a0|[ \t]*)-?\s*0[.,]\d{3}\b")
_RP_NEG_RE = re.compile(r"\bRp\.?(\u00a0|[ \t]*)-\s*(\d)")
_RP_SIGNED_RE = re.compile(
    r"(?:(?<!\w)([+-])(?=\*?Rp\b))?(\*?)\bRp\.?(?:\u00a0|[ \t]*)(?:(-)\s*)?(\d[\d.,]*\d|\d)(?:\s*(rb|ribu|jt|juta|k|m)\b)?",
    re.I,
)
_PCT_SIGNED_RE = re.compile(r"(?:(?<!\w)([+-])(?=\*?\d))?(\*?)(?<!\w)(\d+(?:[.,]\d+)?)\s*%")
_PLAIN_SIGNED_RE = re.compile(
    r"(?:(?<!\w)([+-])(?=\*?\d))?(?<!\w)(\d{1,3}(?:[.,]\d{3})+|\d+)(?:([.,])(\d+))?(?:(?:\s*(rb|ribu|jt|juta|k|m)\b)|(?![a-zA-Z]))",
    re.I,
)
_BOLD_SPAN_RE = re.compile(r"\*[^*\n]+\*")
_FILLER_START_RE = re.compile(
    r"^(?:siap|wah|oke|ok|mantap|sip)\s*[!.]|^(?:here(?:'s| is| are)|berikut|your latest .+ are listed below)\b",
    re.I,
)
_WARN_PHRASE_RE = re.compile(r"⚠️|di bawah (?:batas )?minimum|below (?:reorder|minimum)", re.I)
_ID_LEAK_RE = re.compile(r"\b(penjualan|pengeluaran|bulan ini|hari ini|kemarin|tersisa|minggu ini)\b", re.I)
_EN_LEAK_RE = re.compile(r"\b(total sales|net profit|recorded expenses|your latest|top seller)\b", re.I)
_UP_WORDS_RE = re.compile(
    r"\b(naik|meningkat|bertambah|tumbuh|lebih tinggi|lebih besar|up|rose|grew|higher|increased|increase|gain|gained)\b",
    re.I,
)
_DOWN_WORDS_RE = re.compile(
    r"\b(turun|menurun|berkurang|susut|jatuh|lebih rendah|lebih kecil|down|fell|dropped|drop|lower|decreased|decrease|decline|declined)\b",
    re.I,
)
_PROFIT_WORDS_RE = re.compile(r"\b(untung|laba|profit|profitable|surplus|making money)\b", re.I)
_LOSS_WORDS_RE = re.compile(r"\b(rugi|kerugian|defisit|minus|loss|losses)\b", re.I)
_MULTIPLIERS = {"k": 1_000, "rb": 1_000, "ribu": 1_000, "m": 1_000_000, "jt": 1_000_000, "juta": 1_000_000}


def _matches_val(candidate: Decimal, allowed: Decimal) -> bool:
    return bool(_norm_num_token(abs(candidate)) & _norm_num_token(abs(allowed)))


def _lead_contract_ok(lead: str, contract: LeadContract) -> bool:
    """Verify every number, sign, direction word, and label in a headline."""
    if _RP_LEAD_ZERO_RE.search(lead):
        return False

    for pat in contract.forbidden_labels:
        if re.search(pat, lead, re.I):
            return False
    if contract.required_labels and not any(re.search(pat, lead, re.I) for pat in contract.required_labels):
        return False

    has_up = bool(_UP_WORDS_RE.search(lead))
    has_down = bool(_DOWN_WORDS_RE.search(lead))
    has_profit = bool(_PROFIT_WORDS_RE.search(lead))
    has_loss = bool(_LOSS_WORDS_RE.search(lead))

    rp_tokens: list[tuple[Decimal, str]] = []

    def _consume_rp(m: re.Match[str]) -> str:
        sign = m.group(1) or m.group(3) or ""
        val = _parse_rp_str(m.group(4))
        if val is None:
            return "\x00BAD\x00"
        suf = (m.group(5) or "").lower()
        if suf in _MULTIPLIERS:
            val *= Decimal(_MULTIPLIERS[suf])
        rp_tokens.append((abs(val), sign))
        return " "

    rest = _RP_SIGNED_RE.sub(_consume_rp, lead)
    if "\x00BAD\x00" in rest:
        return False

    pct_tokens: list[tuple[Decimal, str]] = []

    def _consume_pct(m: re.Match[str]) -> str:
        sign = m.group(1) or ""
        val = _dec(m.group(3).replace(",", "."))
        if val is None:
            return "\x00BAD\x00"
        pct_tokens.append((abs(val), sign))
        return " "

    rest = _PCT_SIGNED_RE.sub(_consume_pct, rest)
    if "\x00BAD\x00" in rest:
        return False

    plain_rest = rest
    for ename in contract.entity_names:
        if ename:
            plain_rest = re.sub(re.escape(ename), " ", plain_rest, flags=re.I)

    plain_tokens: list[tuple[Decimal, str]] = []
    for m in _PLAIN_SIGNED_RE.finditer(plain_rest):
        sign = m.group(1) or ""
        whole, sep, frac, suf = m.group(2), m.group(3), m.group(4), (m.group(5) or "").lower()
        raw = whole + (f"{sep}{frac}" if sep and frac else "")
        val = _parse_rp_str(raw)
        if val is None:
            continue
        if suf in _MULTIPLIERS:
            val *= Decimal(_MULTIPLIERS[suf])
        plain_tokens.append((abs(val), sign))

    # 1. Every Rp token must match an allowed_rp value with compatible sign.
    for val, sign in rp_tokens:
        ok = False
        for allow in contract.allowed_rp:
            if not _matches_val(val, allow):
                continue
            if sign == "-":
                # Ban double-negative ("rugi -Rp 25.000" / "loss -Rp 25,000").
                if allow < 0 and not (contract.polarity == "loss" and has_loss):
                    ok = True
                    break
            elif sign == "+":
                if allow > 0:
                    ok = True
                    break
            else:
                if allow >= 0:
                    ok = True
                    break
                if allow < 0 and ((contract.polarity == "loss" and has_loss) or (contract.polarity == "down" and has_down)):
                    ok = True
                    break
        if not ok:
            return False

    # 2. Every percentage token must match an allowed_pct value with compatible sign.
    for val, sign in pct_tokens:
        ok = False
        for allow in contract.allowed_pct:
            if not _matches_val(val, allow):
                continue
            if sign == "-" and allow >= 0:
                continue
            if sign == "+" and allow <= 0:
                continue
            ok = True
            break
        if not ok:
            return False

    # 3. Every plain number must match an allowed_plain value.
    for val, sign in plain_tokens:
        ok = False
        for allow in contract.allowed_plain:
            if not _matches_val(val, allow):
                continue
            if sign == "-" and allow >= 0:
                continue
            if sign == "+" and allow <= 0:
                continue
            ok = True
            break
        if not ok:
            return False

    # 4. Required values must actually appear in their designated slot.
    if contract.required_rp is not None:
        if not any(_matches_val(v, contract.required_rp) for v, _ in rp_tokens):
            return False
    if contract.required_pct is not None:
        if not any(_matches_val(v, contract.required_pct) for v, _ in pct_tokens):
            return False
    if contract.required_plain is not None:
        if not any(_matches_val(v, contract.required_plain) for v, _ in plain_tokens):
            return False

    # 5. Polarity & direction checks.
    any_neg = any(s == "-" for _, s in rp_tokens) or any(s == "-" for _, s in pct_tokens)
    any_pos = any(s == "+" for _, s in rp_tokens) or any(s == "+" for _, s in pct_tokens)
    pol = contract.polarity
    if pol == "up":
        if has_down or any_neg or not (has_up or any_pos):
            return False
    elif pol == "down":
        if has_up or any_pos or not (has_down or any_neg):
            return False
    elif pol == "flat":
        if has_up or has_down or any_pos or any_neg:
            return False
    elif pol == "profit":
        if has_loss or any_neg:
            return False
    elif pol == "loss":
        if has_profit or any_pos:
            return False
        if has_loss and any(s == "-" for _, s in rp_tokens):
            return False  # double negative: "rugi -Rp 25.000"
        if not (has_loss or any(s == "-" for _, s in rp_tokens)):
            return False
    elif pol == "nonneg":
        if any(s == "-" for _, s in rp_tokens):
            return False

    return True


def _lead_numbers_ok(lead: str, allowed: set[str], contract: LeadContract | None = None) -> bool:
    if contract is not None:
        return _lead_contract_ok(lead, contract)
    if _RP_LEAD_ZERO_RE.search(lead):
        return False

    def _check_rp(m: re.Match[str]) -> str:
        val = _parse_rp_str(m.group(4))
        if val is None:
            return "\x00BAD\x00"
        suf = (m.group(5) or "").lower()
        if suf in _MULTIPLIERS:
            val *= Decimal(_MULTIPLIERS[suf])
        if not (_norm_num_token(val) & allowed):
            return "\x00BAD\x00"
        return " "

    rest = _RP_SIGNED_RE.sub(_check_rp, lead)
    if "\x00BAD\x00" in rest:
        return False

    for m in _PCT_SIGNED_RE.finditer(rest):
        val = _dec(m.group(3).replace(",", "."))
        if val is not None and not (_norm_num_token(val) & allowed):
            return False
    rest = _PCT_SIGNED_RE.sub(" ", rest)

    for m in _PLAIN_SIGNED_RE.finditer(rest):
        whole, sep, frac, suf = m.group(2), m.group(3), m.group(4), (m.group(5) or "").lower()
        raw = whole + (f"{sep}{frac}" if sep and frac else "")
        val = _parse_rp_str(raw)
        if val is None:
            continue
        if suf in _MULTIPLIERS:
            val *= Decimal(_MULTIPLIERS[suf])
        if not (_norm_num_token(val) & allowed):
            return False
    return True


def _sanitize_lead(raw: str, spec: ReplySpec, lang: str) -> str:
    """Keep a concise, verified 1-line LLM headline or fall back to `spec.fallback_lead`."""
    line = next((ln.strip() for ln in (raw or "").splitlines() if ln.strip()), "")
    if not line:
        return spec.fallback_lead
    line = re.sub(r"^(?:[>*#-]\s+)+", "", line).strip()
    line = re.sub(r"\*\*([^*\n]+)\*\*", r"*\1*", line)
    line = _RP_NEG_RE.sub(lambda m: "-Rp" + ("\u00a0" if m.group(1) == "\u00a0" else " ") + m.group(2), line)
    if (
        spec.lead_contract is not None
        and spec.lead_contract.polarity in ("loss", "down")
        and not _LOSS_WORDS_RE.search(line)
    ):
        line = re.sub(r"(?<!\S)-\s+\*(Rp\b[^*\n]+)\*", r"*-\1*", line)
    line = re.sub(r"([±~])\*([^*\n]+)\*", r"*\1\2*", line)
    line = re.sub(r"\bsekitar\s+(\*?±)", r"\1", line, flags=re.I)
    line = re.sub(r"\babout\s+(\*?~)", r"\1", line, flags=re.I)
    line = re.sub(r"\bsebesar\s+(?=\*?Rp\b)", "", line, flags=re.I)
    if len(line) > 160 or _FILLER_START_RE.search(line):
        return spec.fallback_lead
    if not spec.allow_warning and _WARN_PHRASE_RE.search(line):
        return spec.fallback_lead
    if spec.forbid_pcs and re.search(r"\bpcs\b", line, re.I):
        return spec.fallback_lead
    if len(_BOLD_SPAN_RE.findall(line)) > 3:
        return spec.fallback_lead
    if lang == "en" and _ID_LEAK_RE.search(line):
        return spec.fallback_lead
    if lang in ("id", "ms") and _EN_LEAK_RE.search(line):
        return spec.fallback_lead
    if spec.lead_contract is not None:
        if not _lead_contract_ok(line, spec.lead_contract):
            return spec.fallback_lead
    elif spec.allowed_numbers and not _lead_numbers_ok(line, spec.allowed_numbers):
        return spec.fallback_lead
    if spec.allow_warning and spec.fallback_lead.startswith("⚠️ ") and not line.startswith("⚠️"):
        line = "⚠️ " + line
    return line


async def compose_reply(
    business: Business, user_message: str, intent: str, facts: dict, *, fixed: bool = False
) -> str:
    """`fixed`: no model writes the opening line (one of several answers in one reply)."""
    reply_lang = resolve_reply_language(user_message, getattr(business, "language_preference", "id") or "id")
    tz_name = getattr(business, "timezone", None) or "Asia/Jakarta"
    spec = build_reply_spec(intent, facts, user_message, reply_lang, tz_name=tz_name)
    if spec is not None and (spec.lock_lead or fixed):
        clear_last_call_meta()
        return spec.render(spec.fallback_lead)

    system = _SYSTEM.format(
        business_name=business.name,
        business_type=business.business_type,
        language_rule=_language_rule(user_message, business.language_preference),
        voice_rule=VOICE_RULE,
    )
    if spec is not None:
        attached = "\n".join(x for x in (spec.subline, spec.block, spec.footnote) if x)
        hint_line = f"\nExtra guidance: {spec.hint}" if spec.hint else ""
        prompt = (
            f"Owner's message: {user_message}\n\n"
            f"Handled as: {intent}\n"
            f"FACTS:\n{json.dumps(facts, ensure_ascii=False, default=str)}\n\n"
            f"The formatted details below will be attached automatically underneath your line:\n{attached}\n\n"
            "Write ONLY ONE crisp opening sentence (ideally 4-8 words, fitting on one phone line when possible) "
            "that answers the owner's exact question, putting the single key figure in *bold* (with its unit). "
            f'Match the brevity of "{spec.fallback_lead}" — avoid filler words ("sebesar", "adalah", "reached", "recorded for"). '
            "Do NOT repeat counts or attached rows, do NOT add a second line, do NOT invent warnings, "
            f"and do NOT sum separate fields.{hint_line}"
        )
        try:
            raw = await generate_text(system=system, message=prompt, temperature=0.15)
        except Exception as exc:
            # The figures are already here; only the wording of the first line is lost.
            logger.warning("opening line not written (%s); sending the fixed one", exc)
            raw = ""
        return spec.render(_sanitize_lead(whole_rp(raw or ""), spec, reply_lang))

    prompt = (
        f"Owner's message: {user_message}\n\n"
        f"Handled as: {intent}\n"
        f"FACTS:\n{json.dumps(facts, ensure_ascii=False, default=str)}\n\n"
        "Compose the reply now."
    )
    return whole_rp(await generate_text(system=system, message=prompt))
