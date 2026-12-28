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
from datetime import datetime, timezone

from google.genai import types
from sqlalchemy.ext.asyncio import AsyncSession

from app.ai import tools as tools_module
from app.ai.chat_writes import WRITES, Plan, lang_of, one_at_a_time, plan_write, thing_named
from app.ai.composer import VOICE_RULE, compose_reply, resolve_reply_language
from app.ai.gemini import AiKeyProblem, QuotaExhausted, force_tool_call
from app.ai.memory import with_history
from app.ai.periods import as_asked_at, business_day
from app.ai.refusal import looks_like_a_figure, refusal_reply
from app.ai.reply_format.ask import change_question, when_sent
from app.ai.reply_format.core import fmt_date
from app.ai.write_check import each_said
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
_CHECKED = (*WRITES, "draft_purchase_order")


@dataclass
class RoutedReply:
    intent: str
    reply: str
    tool: str = ""
    args: dict = field(default_factory=dict)
    changes: list[dict] = field(default_factory=list)   # asked in `reply`, written after a YA
    question: str = ""                                  # the end of `reply` that asks about them
    asked: bool = False                                 # `reply` asks to complete a change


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
    session: AsyncSession, business: Business, text: str, history: list[dict] | None = None, sent: datetime | None = None,
    waiting: list[dict] = (),
) -> RoutedReply:
    """`history`: the chat's last turns (app/ai/memory.py), for follow-ups. `sent`: when the
    message was written, if it reached us late; then nothing is written without asking and
    "hari ini" is that day. `waiting`: the changes this number was asked about and has not answered."""
    system = _classifier_system(business, text, history)
    await _let_go(session, business)
    picked = await force_tool_call(
        system=system + _MANY_RULE, message=with_history(text, history or []), tools=_declarations(), many=True,
    )
    calls, left = _separate(picked)
    another_day = sent is not None and _day(business, sent) != _day(business, datetime.now(timezone.utc))
    with as_asked_at(sent if another_day else None):
        routed = await _answer_all(session, business, text, calls, left, (history or [None])[-1], sent, another_day, waiting)
    if calls:
        routed.tool, routed.args = calls[0].name, dict(calls[0].args or {})
    return routed


def _day(business: Business, at: datetime):
    return business_day(at, getattr(business, "timezone", None) or "Asia/Jakarta", getattr(business, "day_start_hour", 0) or 0)


def _separate(picked) -> tuple[list, list]:
    """(what is answered, what is too much for one message), each thing once; a greeting next to
    a question is not a second one."""
    calls: list = []
    for call in picked if isinstance(picked, list) else [picked]:
        if call is not None and all((call.name, call.args) != (c.name, c.args) for c in calls):
            calls.append(call)
    asked = [c for c in calls if c.name not in ("clarify", "out_of_scope")]
    if not asked:
        return calls[:1], []
    asked += [c for c in calls if c.name == "out_of_scope"]
    return asked[:_MOST_CALLS], asked[_MOST_CALLS:]


class _ToolFailed(Exception):
    """A tool broke before anything was saved."""


async def _answer_all(
    session: AsyncSession, business: Business, text: str, calls: list, left: list, last: dict | None,
    sent: datetime | None, another_day: bool, waiting: list[dict] = (),
) -> RoutedReply:
    """An answer to each thing in the message, in one reply. What may be written is decided for
    all of them before the first one is: a question about a change stands at the end."""
    many = len(calls) + len(left) > 1
    lang = lang_of(business, text)
    writes = [c for c in [*calls, *left] if c.name in WRITES]
    if len(writes) > 1 and not each_said([(c.args or {}).get(WRITES[c.name]) for c in writes], text):
        # Nothing halfway: which figure belongs to what is not certain, so none is written.
        logger.warning("%d changes in one message, not each with a figure of its own", len(writes))
        return RoutedReply(intent="write_not_stated", reply=one_at_a_time(lang))

    async def plan_for(c) -> Plan | None:
        if c is None or c.name not in _CHECKED:
            return None
        rest = [o for o in calls if o is not c and o.name not in WRITES]
        return await plan_write(session, business, text, c, many=many, last=last, sent=sent, others=_names(rest), waiting=waiting)

    plans = [await plan_for(c) for c in calls]
    if calls and not (calls[0].name in WRITES and plans[0].run):
        await _let_go(session, business)      # the next tool may ask a model: hold nothing meanwhile
    ids = [p.item_id for p in plans if p and p.item_id]
    if len(ids) != len(set(ids)):
        return RoutedReply(intent="write_not_stated", reply=one_at_a_time(lang))

    done: list[RoutedReply] = []
    changes = [p.change for p in plans if p is not None and p.change is not None]
    for n, (call, plan) in enumerate(zip(calls or [None], plans or [None])):
        if plan is not None and plan.change is not None:
            continue
        if n and plan is not None and plan.run and call.name in WRITES:
            # The answers before this one let the café lock go: the other phone may have booked the same meanwhile.
            plan = plans[n] = await plan_for(call)
            if plan.change is not None:
                changes.append(plan.change)
                continue
        # Should it fail: this one and what comes after it, but not what is still going to be asked.
        rest = [c for c, p in zip(calls[n:], plans[n:]) if p is None or p.change is None] + left
        if plan is not None and not plan.run:
            logger.warning("%s not run: the message does not ask for it", call.name)
            if all(plan.text != d.reply for d in done):
                done.append(RoutedReply(intent="write_not_stated", reply=plan.text, asked=plan.asked))
            continue
        try:
            answer = await _answer(session, business, text, call, one_of_many=many)
        except (QuotaExhausted, AiKeyProblem):
            if not done and not changes:
                raise
            answer = await _failed(session, lang, rest)
        except _ToolFailed as exc:
            if not many:
                raise exc.__cause__ or exc
            logger.exception("%s failed after %d answers in one message", call.name, len(done))
            answer = await _failed(session, lang, rest, first=not done and not changes)
        except Exception:
            if not done and not changes:
                raise
            # What is answered may be booked already: a bare "something went wrong" would have it sent twice.
            logger.exception("%s failed after %d answers in one message", call.name, len(done))
            answer = await _failed(session, lang, rest)
        answer.asked = bool(plan and plan.asked)
        done.append(answer)
        if answer.intent == "partly_failed":
            break
    failed = bool(done) and done[-1].intent == "partly_failed"
    question = ""
    parts = [d.reply for d in done]
    late = sent if sent is not None and any(c.name not in (*_CHECKED, "clarify", "out_of_scope") for c in calls) else None
    if late is not None and done:
        parts.insert(0, _late_note(business, late, another_day, lang))
    if left and not failed:
        names = ", ".join(thing_named(c, lang) for c in left)
        parts.append(f"_Not done yet: {names}. Send that again on its own._" if lang == "en" else
                     f"_Belum kukerjakan: {names}. Kirim lagi sendiri ya._")
    if changes:
        zone = getattr(business, "timezone", None) or "Asia/Jakarta"
        question = change_question(changes, lang, zone, None if late is not None and done else sent)
        parts.append(question)
    return RoutedReply(
        intent=done[0].intent if done else "write_asked", reply="\n\n".join(parts), changes=changes, asked=any(d.asked for d in done),
        question=question,
    )


def _names(calls: list) -> str:
    return ", ".join(thing_named(c, lang) for c in calls for lang in ("id", "en"))


async def _failed(session: AsyncSession | None, lang: str, rest: list, *, first: bool = False) -> RoutedReply:
    if session is not None:
        await session.rollback()
    if first:
        reply = (
            "Something broke on my side. *Nothing was recorded.* Send your message again."
            if lang == "en" else "Ada yang gagal di sistemku. *Belum ada yang kucatat.* Kirim ulang pesanmu ya."
        )
    else:
        names = ", ".join(thing_named(c, lang) for c in rest)
        reply = (
            f"This part failed: {names}. Send only that part again."
            if lang == "en" else f"Bagian ini gagal kuproses: {names}. Kirim ulang bagian itu saja ya."
        )
    return RoutedReply(intent="partly_failed", reply=reply)


def _late_note(business: Business, sent: datetime, another_day: bool, lang: str) -> str:
    zone = getattr(business, "timezone", None) or "Asia/Jakarta"
    at = when_sent(sent, zone, lang)
    day = fmt_date(f"{_day(business, sent):%Y-%m-%d}", zone, lang)
    if lang == "en":
        return f"⏰ You wrote this {at}, it only arrived now." + (f' "Today" below is *{day}*; stock is as it is now.' if another_day else "")
    return f"⏰ Pesan ini kamu tulis {at}, baru sampai sekarang." + (f' "Hari ini" di bawah = *{day}*; stok = keadaan sekarang.' if another_day else "")


async def _let_go(session: AsyncSession | None, business: Business) -> None:
    """Whatever a tool wrote is saved, and no row or connection is held, before a model is asked."""
    if session is not None:
        await release(session, business.id)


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
    asked = {"asked": text} if call.name == "search_history" else {}
    try:
        facts = await executor(session, business, {**(call.args or {}), **asked})
    except (QuotaExhausted, AiKeyProblem):
        raise
    except Exception as exc:
        raise _ToolFailed from exc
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
