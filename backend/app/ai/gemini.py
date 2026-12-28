"""Thin async wrapper around the google-genai SDK.

One Google AI API key covers everything: Flash for classification/tools/reply
composition and receipt vision, gemini-embedding-001 for embeddings. Model names
are env-configurable (Google's naming shifts).

wa-gw-8: the key is on the FREE tier, where every model has its own small
requests-per-minute and requests-per-day quota. Every generation call walks a
chain (GEMINI_FLASH_MODEL, then GEMINI_FALLBACK_MODELS): a 429 moves on to the
next model, so the quotas add up. A model that just said 429 is skipped until
its quota is back. When the whole chain is out, `QuotaExhausted` is raised and
the WhatsApp layer tells the owner plainly (never the generic "ada gangguan").
"""
import asyncio
import contextvars
import logging
import re
import time
from datetime import datetime, timedelta, timezone
from functools import lru_cache

import httpx
from google import genai
from google.genai import errors, types

from app.core.config import get_settings

logger = logging.getLogger("gemini")

# Pinned on purpose (wa-gw-7): google-genai 3.x defaults to "v1", where function
# calling is refused with a 400 — the live bot died on that.
API_VERSION = "v1beta"
EMBEDDING_DIMS = 768  # matches vector(768) on receipts.embedding

MAX_MINUTE_WAIT = 20  # seconds: a per-minute 429 shorter than this is waited out once
# One question may never take longer than this, however many models and passes are left:
# the owner is told to try again instead of waiting for minutes without a word.
MAX_CALL_SECONDS = 75
# Backoff sleeps between full-chain retry passes on transient 5xx / timeout spikes.
TRANSIENT_BACKOFFS = (2.0, 5.0)
_TRANSIENT_HTTP = (500, 502, 503, 504)
_TRANSIENT_EXCS = (httpx.TimeoutException, httpx.ConnectError, TimeoutError, ConnectionError)

_last_call_meta: contextvars.ContextVar[dict | None] = contextvars.ContextVar(
    "gemini_last_call_meta", default=None
)


def clear_last_call_meta() -> None:
    _last_call_meta.set(None)


def last_call_meta() -> dict | None:
    return _last_call_meta.get()


class QuotaExhausted(Exception):
    """Every model in the chain is rate limited. `daily` = the daily quota is
    gone (back at `resets_at`); otherwise it is a per-minute limit (try again soon)."""

    def __init__(self, daily: bool, resets_at: datetime | None = None):
        super().__init__("Gemini quota exhausted (daily)" if daily else "Gemini rate limit (per minute)")
        self.daily = daily
        self.resets_at = resets_at


class AiKeyProblem(Exception):
    """Google refuses the key itself (`reason` "key") or its prepaid credit or spending
    limit is used up ("credit"). Trying again never helps: somebody has to act."""

    def __init__(self, reason: str):
        super().__init__(f"Gemini refuses this key ({reason})")
        self.reason = reason


_CREDIT = re.compile(r"credits? (?:are|is|have been) (?:depleted|exhausted)|prepa(?:id|yment) credit|spend(?:ing)? (?:cap|limit)", re.I)
_BAD_KEY = re.compile(r"API[_ ]key|PERMISSION_DENIED|UNAUTHENTICATED|SERVICE_DISABLED", re.I)


def key_problem(err: Exception) -> AiKeyProblem | None:
    code = getattr(err, "code", None)
    if code == 402 or (code in (400, 403, 429) and _CREDIT.search(str(err))):
        return AiKeyProblem("credit")
    if code in (401, 403) or (code == 400 and _BAD_KEY.search(str(err))):
        return AiKeyProblem("key")
    return None


def next_daily_reset(now: datetime | None = None) -> datetime:
    """Free-tier daily quotas reset at midnight Pacific time (UTC)."""
    now = now or datetime.now(timezone.utc)
    try:
        from zoneinfo import ZoneInfo

        pt = ZoneInfo("America/Los_Angeles")
        local = now.astimezone(pt)
        nxt = (local + timedelta(days=1)).replace(hour=0, minute=0, second=0, microsecond=0)
        return nxt.astimezone(timezone.utc)
    except Exception:  # no tz database (some Windows installs): assume PST, UTC-8
        pst = now.astimezone(timezone(timedelta(hours=-8)))
        nxt = (pst + timedelta(days=1)).replace(hour=0, minute=0, second=0, microsecond=0)
        return nxt.astimezone(timezone.utc)


@lru_cache
def _client() -> genai.Client:
    return genai.Client(
        api_key=get_settings().google_api_key,
        http_options=types.HttpOptions(api_version=API_VERSION, timeout=20_000),  # a hung model must fall through, not stall the chat
    )


def text_chain() -> list[str]:
    s = get_settings()
    return _dedupe([s.gemini_flash_model, *s.gemini_fallback_models.split(",")])


def vision_chain() -> list[str]:
    s = get_settings()
    return _dedupe([s.gemini_pro_model, *s.gemini_fallback_models.split(",")])


def _dedupe(names: list[str]) -> list[str]:
    out: list[str] = []
    for n in (x.strip() for x in names):
        if n and n not in out:
            out.append(n)
    return out


_cooldown: dict[str, tuple[float, bool]] = {}  # model -> (monotonic time it is usable again, daily?)


def _retry_seconds(err: Exception) -> float | None:
    m = re.search(r"retryDelay'?\"?\s*:\s*'?\"?(\d+(?:\.\d+)?)s|retry in (\d+(?:\.\d+)?)s", str(err))
    return float(m.group(1) or m.group(2)) if m else None


async def _run(models: list[str], call):
    """Run `call(model)` down the chain; see the module docstring."""
    try:
        async with asyncio.timeout(MAX_CALL_SECONDS):
            return await _down_the_chain(models, call)
    except TimeoutError:
        logger.warning("gemini: no answer from any model within %s s", MAX_CALL_SECONDS)
        raise QuotaExhausted(False) from None


async def _down_the_chain(models: list[str], call):
    max_passes = 1 + len(TRANSIENT_BACKOFFS)
    attempts = 0
    transient_errors = 0
    timeout_hits: dict[str, int] = {}

    for attempt in range(max_passes):
        waits: list[float] = []
        transient_ready = False
        all_daily = True
        for model in models:
            until, daily = _cooldown.get(model, (0.0, False))
            now = time.monotonic()
            if until > now:
                waits.append(until - now)
                all_daily = all_daily and daily
                continue
            attempts += 1
            try:
                result = await call(model)
                _last_call_meta.set({
                    "model": model,
                    "attempts": attempts,
                    "transient_errors": transient_errors,
                    "recovered": transient_errors > 0,
                })
                return result
            except errors.APIError as e:
                code = getattr(e, "code", None)
                if (refused := key_problem(e)) is not None:
                    logger.error("gemini %s: %s", model, refused)
                    raise refused from e
                if code == 429:
                    daily = "PerDay" in str(e) or "per day" in str(e).lower()
                    delay = _retry_seconds(e) or 60.0
                    secs = (next_daily_reset() - datetime.now(timezone.utc)).total_seconds() if daily else delay
                    _cooldown[model] = (time.monotonic() + secs, daily)
                    waits.append(secs)
                    all_daily = all_daily and daily
                    if not daily:
                        transient_errors += 1
                    logger.warning("gemini %s: 429 (%s), trying the next model", model, "daily" if daily else "per-minute")
                elif code == 404 and len(models) > 1:
                    _cooldown[model] = (time.monotonic() + 300, False)
                    waits.append(300.0)
                    all_daily = False
                    transient_errors += 1
                    logger.warning("gemini %s: 404, trying the next model", model)
                elif code in _TRANSIENT_HTTP:
                    # 500/502/503 are brief overload spikes: no cooldown so backoff retries ask again.
                    # A single 504 still gets one retry pass; repeated 504s cool the model down for a minute.
                    transient_errors += 1
                    all_daily = False
                    if code == 504:
                        timeout_hits[model] = timeout_hits.get(model, 0) + 1
                        if timeout_hits[model] >= 2:
                            _cooldown[model] = (time.monotonic() + 60, False)
                            waits.append(60.0)
                        else:
                            transient_ready = True
                    else:
                        transient_ready = True
                    logger.warning("gemini %s: %s, trying the next model", model, code)
                else:
                    _last_call_meta.set({
                        "model": model,
                        "attempts": attempts,
                        "transient_errors": transient_errors,
                        "recovered": False,
                    })
                    raise
            except _TRANSIENT_EXCS as e:
                # Client-side socket timeout or connection blip: treat like a 504.
                transient_errors += 1
                all_daily = False
                timeout_hits[model] = timeout_hits.get(model, 0) + 1
                if timeout_hits[model] >= 2:
                    _cooldown[model] = (time.monotonic() + 60, False)
                    waits.append(60.0)
                else:
                    transient_ready = True
                logger.warning("gemini %s: %s, trying the next model", model, type(e).__name__)
        if attempt < max_passes - 1 and not all_daily:
            if transient_ready:
                await asyncio.sleep(TRANSIENT_BACKOFFS[attempt])
                continue
            shortest = min(waits) if waits else 0.0
            if waits and shortest <= MAX_MINUTE_WAIT:
                await asyncio.sleep(shortest + 1)  # a per-minute limit: wait it out
                continue
        break
    _last_call_meta.set({
        "model": None,
        "attempts": attempts,
        "transient_errors": transient_errors,
        "recovered": False,
    })
    raise QuotaExhausted(all_daily, next_daily_reset() if all_daily else None)


async def force_tool_call(
    *,
    system: str,
    message: str,
    tools: list[types.FunctionDeclaration],
    many: bool = False,
) -> types.FunctionCall | list[types.FunctionCall] | None:
    """One Flash call, forced to pick exactly one function (mode=ANY). The
    chosen function IS the intent classification — routing and argument
    extraction in a single round-trip. `many`: all it picked, for a message
    that asks more than one thing."""
    config = types.GenerateContentConfig(
        system_instruction=system,
        tools=[types.Tool(function_declarations=tools)],
        tool_config=types.ToolConfig(
            function_calling_config=types.FunctionCallingConfig(mode="ANY")
        ),
        temperature=0.0,
    )
    response = await _run(
        text_chain(),
        lambda model: _client().aio.models.generate_content(
            model=model, contents=message, config=config
        ),
    )
    calls = response.function_calls
    if many:
        return list(calls or [])
    return calls[0] if calls else None


async def generate_text(*, system: str, message: str, temperature: float = 0.4) -> str:
    config = types.GenerateContentConfig(system_instruction=system, temperature=temperature)
    response = await _run(
        text_chain(),
        lambda model: _client().aio.models.generate_content(
            model=model, contents=message, config=config
        ),
    )
    return (response.text or "").strip()


async def generate_json_from_image(
    *, system: str, prompt: str, image_bytes: bytes, mime_type: str, response_schema: dict
) -> dict:
    """Receipt/ledger/menu parsing: vision with structured output. Every model
    in the chain reads images."""
    config = types.GenerateContentConfig(
        system_instruction=system,
        response_mime_type="application/json",
        response_schema=response_schema,
        temperature=0.0,
    )
    contents = [types.Part.from_bytes(data=image_bytes, mime_type=mime_type), prompt]
    response = await _run(
        vision_chain(),
        lambda model: _client().aio.models.generate_content(
            model=model, contents=contents, config=config
        ),
    )
    import json

    return json.loads(response.text or "{}")


async def generate_json(*, system: str, message: str, response_schema: dict, first_model: str | None = None) -> dict:
    """Text in, structured JSON out. `first_model` jumps the queue (a cheap model
    for a cheap yes/no); the usual chain stays behind it as the fallback."""
    import json

    config = types.GenerateContentConfig(
        system_instruction=system,
        response_mime_type="application/json",
        response_schema=response_schema,
        temperature=0.0,
    )
    response = await _run(
        _dedupe([first_model, *text_chain()]) if first_model else text_chain(),
        lambda model: _client().aio.models.generate_content(model=model, contents=message, config=config),
    )
    return json.loads(response.text or "{}")


async def embed_text(text: str) -> list[float]:
    settings = get_settings()
    result = await _run(
        [settings.gemini_embedding_model],
        lambda model: _client().aio.models.embed_content(
            model=model,
            contents=text,
            config=types.EmbedContentConfig(output_dimensionality=EMBEDDING_DIMS),
        ),
    )
    return list(result.embeddings[0].values)
