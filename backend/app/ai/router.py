"""Text-message orchestration: one forced Flash tool call classifies the intent
and extracts arguments simultaneously, then the matching executor runs against
the tenant-scoped session, then the composer writes the reply.

The tool set is fixed (app/ai/tools.py) — the model never writes SQL.

Two escape hatches, both without a number in them (M9-T5): `clarify` for a
greeting or an unclear message (the model writes the text, and it is checked
for figures before it goes out), and `out_of_scope` for a question the business
data cannot answer — handled deterministically from a phrase table, in the
owner's language, offering what the assistant can answer instead.
"""
import logging
import re
from dataclasses import dataclass, field

from google.genai import types
from sqlalchemy.ext.asyncio import AsyncSession

from app.ai import tools as tools_module
from app.ai.composer import VOICE_RULE, compose_reply, resolve_reply_language
from app.ai.gemini import force_tool_call
from app.ai.memory import with_history
from app.ai.refusal import looks_like_a_figure, refusal_reply
from app.ai.write_check import asks, each_said, said_it
from app.core.db import release
from app.models import Business
from app.whatsapp.answer_copy import LOOKUP_HELP

logger = logging.getLogger("ai.router")

RECEIPT_CHECK_FAILED_REPLY = (
    "⚠️ *Catatan nota belum bisa kucek sekarang*\n\n"
    "Layanan AI sedang sibuk — data notamu aman. Coba tanya lagi sekitar *1 menit* lagi.\n"
    "_Atau lihat catatan nota di dashboard: Keuangan › Nota terakhir._"
    f"\n\n{LOOKUP_HELP}"
)
RECEIPT_CHECK_FAILED_REPLY_EN = (
    "⚠️ *Can't check your receipts right now*\n\n"
    "The AI service is busy — your receipt data is safe. Please try again in about *1 minute*.\n"
    "_Or view saved receipts on the dashboard: Finances > Recent receipts._"
)

CLARIFY = types.FunctionDeclaration(
    name="clarify",
    description=(
        "Use ONLY when the message cannot be handled by any other function — "
        "greetings, unclear requests, or things outside business data. "
        "Provide a short helpful clarification/greeting strictly in the owner's language."
    ),
    parameters=types.Schema(
        type=types.Type.OBJECT,
        properties={
            "reply": types.Schema(
                type=types.Type.STRING,
                description=(
                    "The clarification or greeting to send, strictly matching the owner's language "
                    "(English message or English-default business -> English ONLY; Indonesian -> Indonesian ONLY). "
                    "Two short lines max, zero trailing emoji, and NO numbers or digits. "
                    "Line 1: warm one-line greeting or clarifying question. "
                    "Line 2 (italic, after a blank line): one quick-start example of what they can ask "
                    "(e.g. EN: `_Try asking: sales today, low stock, or send a receipt photo._`; "
                    "ID: `_Coba tanya: omzet hari ini, stok menipis, atau kirim foto nota._`). "
                    + VOICE_RULE
                ),
            )
        },
        required=["reply"],
    ),
)

OUT_OF_SCOPE = types.FunctionDeclaration(
    name="out_of_scope",
    description=(
        "Use when the owner asks for information or a figure that the business data does NOT "
        "hold and no other function can answer — e.g. weather, tax law, competitors' prices, "
        "next month's sales, staff attendance, anything requiring a guess or outside knowledge. "
        "Never answer such a question with a number yourself."
    ),
    parameters=types.Schema(
        type=types.Type.OBJECT,
        properties={
            "topic": types.Schema(
                type=types.Type.STRING,
                description="What was asked for, in a few words in the owner's language (no numbers).",
            )
        },
    ),
)

_CLASSIFIER_SYSTEM = """You route WhatsApp messages from the owner of {business_name}
(a small {business_type}) to exactly one function. The owner writes in Bahasa
Indonesia, Bahasa Malaysia, or English — often mixed in one message. Item names
may be abbreviated or misspelled; pass them through as written.

Prefer a data function whenever the message plausibly asks about the business.
If the question asks for data the business does not hold, or for a prediction,
opinion or outside fact, choose out_of_scope — never invent a figure.
Choose clarify only for greetings and messages that are genuinely unclear."""


# p2-9: shown only when earlier turns are passed in (app/ai/memory.py).
_FOLLOW_UP_RULE = """

Earlier turns of this chat may come before the current message. Use them only
when the current message is a follow-up that leaves something out ("kalau minggu
lalu?", "kalau croissant?", "yang tadi berapa?", "and yesterday?"): keep what the
follow-up does not change (the function, the item, the period) and change what it
names. A message that is complete on its own is routed on its own."""


# "jualan kemarin brp sm stok susu?" got one answer, and of "beli gas 88rb sama telur
# 50rb" one purchase was booked: the other half was dropped without a word.
_MANY_RULE = """

Exception to "exactly one function": when the message plainly asks for two or three
separate things ("jualan kemarin brp sama stok susu tinggal berapa", "tadi beli gas 88rb
sama telur 50rb"), call one function for each of them, in the order written. One thing
asked is one call: never add a call for something the message does not ask."""
_MOST_CALLS = 3
_WRITES = {"correct_stock": "new_quantity", "record_expense": "amount"}


@dataclass
class RoutedReply:
    intent: str
    reply: str
    tool: str = ""
    args: dict = field(default_factory=dict)


def _declarations() -> list[types.FunctionDeclaration]:
    return [*tools_module.TOOL_DECLARATIONS, OUT_OF_SCOPE, CLARIFY]


_ID_CLARIFY_LEAK = re.compile(
    r"\b(halo|selamat|bisa aku bantu|coba tanya|omzet|stok menipis|kirim foto nota)\b",
    re.I,
)
_CLARIFY_FALLBACK_EN = (
    "Hi! What can I help you check today?\n\n"
    "_Try asking: sales today, low stock, or send a receipt photo._"
)


def _classifier_system(business: Business, text: str = "", history: list[dict] | None = None) -> str:
    system = _CLASSIFIER_SYSTEM.format(
        business_name=business.name, business_type=business.business_type
    )
    reply_lang = resolve_reply_language(text, getattr(business, "language_preference", "id") or "id")
    if reply_lang == "en":
        system += "\n\nIf you call clarify or out_of_scope, write its text strictly in ENGLISH (never Indonesian)."
    elif reply_lang == "ms":
        system += "\n\nIf you call clarify or out_of_scope, write its text in Bahasa Malaysia (Malay)."
    else:
        system += "\n\nIf you call clarify or out_of_scope, write its text in Indonesian."
    if history:
        system += _FOLLOW_UP_RULE
    return system


async def handle_text(
    session: AsyncSession, business: Business, text: str, history: list[dict] | None = None
) -> RoutedReply:
    """`history`: the chat's last turns (app/ai/memory.py), for follow-ups."""
    system = _classifier_system(business, text, history)
    await _let_go(session, business)
    picked = await force_tool_call(
        system=system + _MANY_RULE, message=with_history(text, history or []), tools=_declarations(), many=True,
    )
    calls = _separate(picked)
    if len(calls) > 1:
        return await _answer_each(session, business, text, calls)
    call = calls[0] if calls else None
    routed = _not_said(business, text, call, history or []) or await _answer(session, business, text, call)
    if call is not None:
        routed.tool, routed.args = call.name, dict(call.args or {})
    return routed


def _separate(picked) -> list:
    """What was picked, each thing once; a greeting next to a question is not a second one."""
    calls: list = []
    for call in picked if isinstance(picked, list) else [picked]:
        if call is not None and all((call.name, call.args) != (c.name, c.args) for c in calls):
            calls.append(call)
    asked = [c for c in calls if c.name not in ("clarify", "out_of_scope")]
    return (asked + [c for c in calls if c.name == "out_of_scope"])[:_MOST_CALLS] if asked else calls[:1]


async def _answer_each(session: AsyncSession, business: Business, text: str, calls: list) -> RoutedReply:
    """Two or three things in one message: an answer to each, in one reply."""
    writes = [c for c in calls if c.name in _WRITES]
    if len(writes) > 1 and not each_said([(c.args or {}).get(_WRITES[c.name]) for c in writes], text):
        # Nothing halfway: which figure belongs to what is not certain, so none is written.
        logger.warning("%d changes in one message, not each with a figure of its own", len(writes))
        en = resolve_reply_language(text, getattr(business, "language_preference", "id") or "id") == "en"
        return RoutedReply(intent="write_not_stated", reply=(
            "Nothing was changed.\n\nSend them one at a time, each with its number."
            if en else "Belum ada yang kucatat.\n\nKirim satu-satu ya, masing-masing dengan angkanya."
        ))
    done: list[RoutedReply] = []
    for call in calls:
        try:
            done.append(_not_said(business, text, call, []) or await _answer(session, business, text, call, one_of_many=True))
        except Exception:
            if not done:
                raise
            # What is answered may be booked already: a bare "something went wrong" would have it sent twice.
            logger.exception("%s failed after %d answers in one message", call.name, len(done))
            if session is not None:
                await session.rollback()
            en = resolve_reply_language(text, getattr(business, "language_preference", "id") or "id") == "en"
            done.append(RoutedReply(intent="partly_failed", reply=(
                "The rest of your message failed. Send only that part again."
                if en else "Sisa pesanmu gagal kuproses. Kirim ulang bagian itu saja ya."
            )))
            break
    first = calls[0]
    return RoutedReply(
        intent=done[0].intent, reply="\n\n".join(d.reply for d in done), tool=first.name, args=dict(first.args or {}),
    )


async def _let_go(session: AsyncSession | None, business: Business) -> None:
    """Whatever a tool wrote is saved, and no row or connection is held, before a model is asked."""
    if session is not None:
        await release(session, business.id)


def _not_said(business: Business, text: str, call, history: list[dict]) -> RoutedReply | None:
    """A change the owner did not spell out is not made; they are asked to say it in full."""
    if call is None or call.name not in ("correct_stock", "record_expense"):
        return None
    args = dict(call.args or {})
    stock = call.name == "correct_stock"
    number = args.get("new_quantity" if stock else "amount")
    if not asks(text) and said_it(number, [text, *(t["said"] for t in history)]):
        return None
    logger.warning("%s not run: %r is not stated in the message", call.name, number)
    lang = resolve_reply_language(text, getattr(business, "language_preference", "id") or "id")
    item = str(args.get("item_name") or "").strip()
    if lang == "en":
        example = f"stock {item or 'sugar'} is 5 kg" if stock else "bought gas 88,000"
        reply = f"Nothing was changed.\n\nTo record it, write it with the number, for example: *{example}*"
    else:
        example = f"stok {item or 'gula'} jadi 5 kg" if stock else "beli gas 88 ribu"
        reply = f"Belum ada yang kucatat.\n\nKalau mau dicatat, tulis lengkap dengan angkanya, misalnya: *{example}*"
    return RoutedReply(intent="write_not_stated", reply=reply)


async def _answer(session: AsyncSession, business: Business, text: str, call, *, one_of_many: bool = False) -> RoutedReply:
    if call is not None and call.name == "out_of_scope":
        # Deterministic: no model writes this reply, so it cannot carry a figure.
        reply = refusal_reply(business, text, (call.args or {}).get("topic"))
        return RoutedReply(intent="refuse", reply=reply.split("\n\n")[0] if one_of_many else reply)

    if call is None or call.name == "clarify":
        reply = (call.args or {}).get("reply") if call else None
        if not reply:
            reply = await compose_reply(
                business, text, "clarify", {"note": "Message was unclear; ask what they need."}
            )
        if looks_like_a_figure(reply):
            # A greeting or clarification has no facts behind it; a figure in
            # it is invented by definition. Refuse instead of forwarding it.
            logger.warning("clarify reply carried a figure; refusing instead: %r", reply[:80])
            return RoutedReply(intent="refuse", reply=refusal_reply(business, text))
        reply_lang = resolve_reply_language(text, getattr(business, "language_preference", "id") or "id")
        if reply_lang == "en" and _ID_CLARIFY_LEAK.search(reply):
            return RoutedReply(intent="clarify", reply=_CLARIFY_FALLBACK_EN)
        return RoutedReply(intent="clarify", reply=reply)

    executor = tools_module.TOOL_EXECUTORS.get(call.name)
    if executor is None:
        logger.warning("Model chose unknown tool %r", call.name)
        reply = await compose_reply(
            business, text, "clarify", {"note": "Could not handle that request."}
        )
        return RoutedReply(intent="clarify", reply=reply)

    # The receipt search also gets the owner's own words: the model's query may drop "terakhir".
    facts = await executor(session, business, {**(call.args or {}), **({"asked": text} if call.name == "search_history" else {})})
    if facts.get("receipt_check_failed"):
        # Deterministic: "no receipt found" here would be a silent false negative (fin-rag-judge).
        en = resolve_reply_language(text, getattr(business, "language_preference", "id") or "id") == "en"
        return RoutedReply(intent="rag_unavailable", reply=RECEIPT_CHECK_FAILED_REPLY_EN if en else RECEIPT_CHECK_FAILED_REPLY)
    await _let_go(session, business)
    reply = await compose_reply(business, text, call.name, facts, **({"fixed": True} if one_of_many else {}))
    # request_logs vocabulary: the RAG path is logged as 'rag' (per Section 6),
    # data tools keep their specific names (strictly more evaluable than the
    # generic 'function_call').
    intent = "rag" if call.name == "search_history" else call.name
    return RoutedReply(intent=intent, reply=reply)
