"""The same save arriving twice is stored once, and a new one always counts.

The café's connection drops in the middle of things: the server stores an
expense, the answer never reaches the phone, and the owner presses Simpan again.
A page sends `X-Client-Ref` with each save and keeps it until it knows what
became of that save: from the answer, or by asking `.../once/{ref}/end`. Asking
is the end of the reference, whatever the answer is: nothing that carries it
changes anything afterwards. The answer is written down in the same transaction as the save itself, so a second
arrival gets the first answer back and changes nothing.

An answer is only given again while it is still true:
* a button that *sets* something (off, open, sent) simply runs again, and the
  old answer is used only when there is nothing left to do. `X-Client-Try`
  counts the presses: a copy of an earlier press that arrives late runs no more;
* the same words from another member of staff are a save of their own;
* a payment, a held order and a guest's order carry a `client_ref` in their
  body, and their own route looks at the order as it stands now. The till asks
  about them at `/pos/orders/by-ref/{ref}/end`.

`request_logs` holds the answers (channel `once`): no new table, tenant
isolation already on it. The row's id is made from the reference, so finding it
is one primary-key read however busy the week was. A request without the header
works as it always did.
"""
import asyncio
import functools
import hashlib
import hmac
import inspect
import json
import logging
import re
import secrets
import uuid
from datetime import datetime, timedelta, timezone

from fastapi import HTTPException, Request
from fastapi.encoders import jsonable_encoder
from fastapi.responses import Response
from fastapi.routing import APIRoute
from pydantic import BaseModel, TypeAdapter
from sqlalchemy import select, text

logger = logging.getLogger(__name__)

HEADER = "X-Client-Ref"
PRESS = "X-Client-Try"     # 1 for the first press, 2 for the next; other senders leave it out
CHANNEL = "once"
KEPT = timedelta(days=7)   # a page forgets its reference after a day
WRITES = {"POST", "PATCH", "PUT", "DELETE"}
CHANGED = ("Yang tadi ternyata sudah tersimpan. Isian yang sekarang belum. "
           "Kalau ini memang catatan baru, tekan sekali lagi.")
SOMEBODY_ELSE = ("Yang tadi ternyata sudah tersimpan atas nama orang lain. "
                 "Kalau ini memang catatanmu sendiri, tekan sekali lagi.")
TOO_LATE = "Kiriman ini terlambat sampai, jadi tidak dicatat. Tekan sekali lagi kalau masih perlu."
REF_PATTERN = r"^[A-Za-z0-9_-]{8,64}$"

_REF = re.compile(REF_PATTERN)


async def read_ref(request: Request) -> tuple[str, str, int] | None:
    """(reference, fingerprint of what was sent, press number or 0), or None.
    Keyed, because a body can hold a four-digit PIN."""
    ref = request.headers.get(HEADER, "")
    if request.method not in WRITES or not _REF.match(ref):
        return None
    sent = f"{request.method} {request.url.path}".encode() + b"\n" + await request.body()
    press = request.headers.get(PRESS, "")
    return ref, _keyed(sent).hexdigest(), int(press) if re.fullmatch(r"[0-9]{1,4}", press) else 0


def _keyed(data: bytes):
    from app.core.config import get_settings

    return hmac.new(get_settings().jwt_secret.encode(), data, hashlib.sha256)


def not_remembered(endpoint):
    """For a route whose answer is a secret (a pairing link, a token)."""
    endpoint.once_off = True
    return endpoint


def sets(endpoint):
    """For a POST that puts something in a state (off, open, sent) and adds
    nothing: pressed again it runs again. PATCH, PUT and DELETE always do."""
    endpoint.once_sets = True
    return endpoint


def reads(endpoint):
    """For a POST that stores nothing but costs money (reading a photo): the same
    photo is not read twice, another photo is simply read."""
    endpoint.once_reads = True
    return endpoint


def remembers(endpoint) -> bool:
    return hasattr(endpoint, "once_route")   # only _wrap makes one


def row_id(business_id: uuid.UUID, ref: str) -> int:
    """Always below zero, where the log's own numbering never comes."""
    return -1 - (int.from_bytes(hashlib.sha256(f"{business_id}:{ref}".encode()).digest()[:8], "big") >> 1)


def _veil(data: bytes, business_id: uuid.UUID, ref: str, salt: str) -> bytes:
    """An answer can hold a phone number, a voucher code or a receipt code. What
    is stored cannot be read without this server's own secret, and `salt` makes
    every row's key stream its own. The same call makes it readable again."""
    stream = hashlib.shake_256(_keyed(f"once:{business_id}:{ref}:{salt}".encode()).digest()).digest(len(data))
    return bytes(a ^ b for a, b in zip(data, stream))


async def _kept(ctx, ref: str):
    from app.models import RequestLog

    return (await ctx.session.execute(
        select(RequestLog.raw_query, RequestLog.status, RequestLog.created_at).where(
            RequestLog.id == row_id(ctx.business_id, ref), RequestLog.business_id == ctx.business_id,
            RequestLog.created_at > datetime.now(timezone.utc) - KEPT,
        )
    )).one_or_none()


async def _keep(ctx, ref: str, path: str, status: str, raw_query: str | None) -> None:
    # "overriding system value": the log numbers its own rows, this one brings its number.
    await ctx.session.execute(
        text("insert into request_logs (id, business_id, channel, path, classified_intent, latency_ms, status, raw_query) "
             "overriding system value values (:id, :b, :c, :path, :ref, 0, :status, :raw) "
             "on conflict (id) do update set path = :path, status = :status, raw_query = :raw, created_at = now()"),
        {"id": row_id(ctx.business_id, ref), "b": ctx.business_id, "c": CHANNEL, "path": path, "ref": ref, "status": status, "raw": raw_query},
    )


async def _add(ctx, ref: str, before: dict, **more) -> None:
    """Remember something more about a stored save. The time it was stored stays."""
    await ctx.session.execute(text("update request_logs set raw_query = :raw where id = :id and business_id = :b"),
                              {"id": row_id(ctx.business_id, ref), "b": ctx.business_id, "raw": json.dumps(before | more)})


async def end_order_ref(ctx, ref: str) -> None:
    """The same end for a `client_ref`. The caller holds the lock on it (`find_by_client_ref`)."""
    await _keep(ctx, ref, "", "ended", None)


async def order_ref_ended(ctx, ref: str | None) -> bool:
    kept = await _kept(ctx, ref) if ref else None
    return kept is not None and kept.status == "ended"


def too_late() -> HTTPException:
    return HTTPException(status_code=409, detail=TOO_LATE, headers={"X-Once": "ended"})


class SaveEndOut(BaseModel):
    at: datetime | None
    adds: bool = False   # something new was written, so doing it once more makes sense
    busy: bool = False


def _lock_key(ctx, ref: str) -> dict[str, str]:
    return {"k": f"once:{ctx.business_id}:{ref}"}


async def end_ref(ctx, ref: str) -> SaveEndOut:
    """What became of the save that carried `ref`? `at` says when it was stored,
    null that it never was. Asking is the end of the reference: a copy still
    underway through a slow network changes nothing after the page has said what
    became of it. `busy`: it is being stored right now, ask again."""
    if not (await ctx.session.execute(text("select pg_try_advisory_xact_lock(hashtextextended(:k, 0))"), _lock_key(ctx, ref))).scalar_one():
        return SaveEndOut(at=None, busy=True)
    kept = await _kept(ctx, ref)
    if kept is None:
        await _keep(ctx, ref, "", "ended", None)
    if kept is None or kept.status != "ok":
        return SaveEndOut(at=None)
    before = json.loads(kept.raw_query)
    await _add(ctx, ref, before, ended=True)
    return SaveEndOut(at=kept.created_at, adds=before["adds"])


def said_again(at: datetime, adds: bool = False) -> dict[str, str]:
    """The headers of an answer to a save that was stored by an earlier press."""
    return {"X-Once": "replayed", "X-Once-At": at.isoformat()} | ({"X-Once-Adds": "1"} if adds else {})


def _answer(route, result) -> tuple[int, str]:
    if isinstance(result, Response):
        return result.status_code, bytes(result.body).decode()
    status = route.status_code or 200
    if status == 204:
        return status, ""
    if route.response_model is None:
        return status, json.dumps(jsonable_encoder(result))
    adapter = TypeAdapter(route.response_model)
    return status, adapter.dump_json(adapter.validate_python(result, from_attributes=True), by_alias=True).decode()


def _wrap(endpoint):
    @functools.wraps(endpoint)
    async def once(*args, **kwargs):
        from app.core.stale import ChangedElsewhere

        ctx = kwargs["ctx"]
        if ctx.once is None or any(getattr(v, "client_ref", None) for v in kwargs.values()):
            return await endpoint(*args, **kwargs)
        ref, fingerprint, press = ctx.once
        staff = str(ctx.staff_id or "")
        # Two presses on their way at the same moment: the second waits here
        # until the first is stored or refused.
        await ctx.session.execute(text("select pg_advisory_xact_lock(hashtextextended(:k, 0))"), _lock_key(ctx, ref))
        kept = await _kept(ctx, ref)
        if kept is not None and kept.status == "ended":
            raise too_late()
        if kept is None:
            result = await endpoint(*args, **kwargs)
        else:
            before = json.loads(kept.raw_query)
            same = before["sent"] == fingerprint

            def replay() -> Response:
                body = _veil(bytes.fromhex(before["body"]), ctx.business_id, ref, before["salt"])
                return Response(content=body, status_code=before["status"], headers=said_again(kept.created_at, before["adds"]),
                                media_type="application/json" if body else None)

            if same and before["by"] == staff and getattr(kwargs.get("payload"), "current_stock", None) is not None:
                return replay()   # a stock count holds for its own moment: what was sold since stays sold
            if once.once_route.once_sets and (before.get("ended") or 0 < press <= before.get("press", 0)):
                # A copy that hung in the network while a later press was answered
                # or the page asked. What was set since (the next shift, the
                # person on again) stays.
                if same and before["by"] == staff and not before.get("ended"):
                    return replay()
                raise too_late()
            if once.once_route.once_sets:
                try:
                    async with ctx.session.begin_nested():
                        result = await endpoint(*args, **kwargs)
                except (HTTPException, ChangedElsewhere):
                    # Nothing left to do, because the first press did it.
                    if same and before["by"] == staff:
                        if press:
                            await _add(ctx, ref, before, press=press)   # the presses before this one are late from now on
                        return replay()
                    raise
            elif same and (before["by"] == staff or once.once_route.once_reads):
                return replay()
            elif once.once_route.once_reads:
                result = await endpoint(*args, **kwargs)
            else:
                raise HTTPException(status_code=409, detail=CHANGED if before["by"] == staff else SOMEBODY_ELSE,
                                    headers={"X-Once": "conflict", "X-Once-At": kept.created_at.isoformat()})
        status, body = _answer(once.once_route, result)
        salt = secrets.token_hex(8)
        await ctx.session.flush()
        await _keep(ctx, ref, once.once_route.once_name, "ok", json.dumps({
            "sent": fingerprint, "by": staff, "status": status, "salt": salt, "press": press,
            "adds": not (once.once_route.once_sets or once.once_route.once_reads),
            "body": _veil(body.encode(), ctx.business_id, ref, salt).hex(),
        }))
        return result

    once.once_route = None   # OnceRoute fills it in
    return once


class OnceRoute(APIRoute):
    """`route_class` for a router whose writes are all safe to repeat."""

    def __init__(self, path, endpoint, **kwargs):
        writes = WRITES & {m.upper() for m in kwargs.get("methods") or ()}
        if writes and not remembers(endpoint) and not getattr(endpoint, "once_off", False) \
                and "ctx" in inspect.signature(endpoint).parameters:
            endpoint = _wrap(endpoint)
        super().__init__(path, endpoint, **kwargs)
        if remembers(endpoint):
            endpoint.once_route = self
            self.once_sets = "POST" not in writes or getattr(endpoint, "once_sets", False)
            self.once_reads = getattr(endpoint, "once_reads", False)
            # The template, not the address: an address can hold a phone number.
            self.once_name = f"{min(writes)} {path}"


# ── Clearing away ───────────────────────────────────────────────────────────


async def forget_old() -> None:
    """These rows are only useful for as long as a page may ask again. Runs
    beside the work, never inside a sale, and also in a café nobody uses."""
    from app.core.db import plain_session, tenant_session
    from app.models import Business

    async with plain_session() as session:
        cafes = (await session.execute(select(Business.id))).scalars().all()
    for cafe in cafes:
        gone = 1
        while gone:
            async with tenant_session(cafe) as session:
                # id < 0: only these rows, by primary key, not the whole log.
                gone = (await session.execute(
                    text("delete from request_logs where id in (select id from request_logs where id < 0 and business_id = :b "
                         "and channel = :c and created_at < :t limit 500 for update skip locked)"),
                    {"b": cafe, "c": CHANNEL, "t": datetime.now(timezone.utc) - KEPT},
                )).rowcount


async def forget_old_forever(first: float = 60, every: float = 6 * 3600) -> None:
    await asyncio.sleep(first)
    while True:
        try:
            await forget_old()
        except Exception:
            logger.exception("clearing old answers failed; tried again later")
        await asyncio.sleep(every)
