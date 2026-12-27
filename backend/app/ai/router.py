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
from app.ai.write_check import asks, said_it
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
    call = await force_tool_call(system=system, message=with_history(text, history or []), tools=_declarations())
    routed = _not_said(business, text, call, history or []) or await _answer(session, business, text, call)
    if call is not None:
        routed.tool, routed.args = call.name, dict(call.args or {})
    return routed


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


async def _answer(session: AsyncSession, business: Business, text: str, call) -> RoutedReply:

    if call is not None and call.name == "out_of_scope":
        # Deterministic: no model writes this reply, so it cannot carry a figure.
        return RoutedReply(intent="refuse", reply=refusal_reply(business, text, (call.args or {}).get("topic")))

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

    facts = await executor(session, business, dict(call.args or {}))
    if facts.get("receipt_check_failed"):
        # Deterministic: "no receipt found" here would be a silent false negative (fin-rag-judge).
        en = resolve_reply_language(text, getattr(business, "language_preference", "id") or "id") == "en"
        return RoutedReply(intent="rag_unavailable", reply=RECEIPT_CHECK_FAILED_REPLY_EN if en else RECEIPT_CHECK_FAILED_REPLY)
    await _let_go(session, business)
    reply = await compose_reply(business, text, call.name, facts)
    # request_logs vocabulary: the RAG path is logged as 'rag' (per Section 6),
    # data tools keep their specific names (strictly more evaluable than the
    # generic 'function_call').
    intent = "rag" if call.name == "search_history" else call.name
    return RoutedReply(intent=intent, reply=reply)
