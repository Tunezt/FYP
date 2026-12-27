"""The same save arriving twice is stored once.

The café's connection drops in the middle of things: the server stores an
expense, the answer never reaches the phone, and the owner presses Simpan again.
A page sends `X-Client-Ref` with each save and keeps it until it has an answer.
The answer is written down in the same transaction as the save itself, so a
second arrival gets the first answer back and changes nothing.

`request_logs` holds the answers (channel `once`): no new table, tenant
isolation already on it. A request without the header works as it always did.
"""
import functools
import hashlib
import hmac
import inspect
import json
import random
import re
from datetime import datetime, timedelta, timezone

from fastapi import HTTPException, Request
from fastapi.encoders import jsonable_encoder
from fastapi.responses import Response
from fastapi.routing import APIRoute
from pydantic import TypeAdapter
from sqlalchemy import select, text

HEADER = "X-Client-Ref"
CHANNEL = "once"
KEPT = timedelta(days=7)   # a page forgets its reference after a day
WRITES = {"POST", "PATCH", "PUT", "DELETE"}
CHANGED = ("Yang tadi ternyata sudah tersimpan. Yang barusan kamu ubah belum. "
           "Cek dulu daftarnya, lalu simpan lagi kalau memang berbeda.")

_REF = re.compile(r"^[A-Za-z0-9_-]{8,64}$")


async def read_ref(request: Request) -> tuple[str, str, str] | None:
    """(reference, "METHOD /path", fingerprint of what was sent), or None.
    Keyed, because a body can hold a four-digit PIN."""
    from app.core.config import get_settings

    ref = request.headers.get(HEADER, "")
    if request.method not in WRITES or not _REF.match(ref):
        return None
    key = f"{request.method} {request.url.path}"
    sent = key.encode() + b"\n" + await request.body()
    return ref, key, hmac.new(get_settings().jwt_secret.encode(), sent, hashlib.sha256).hexdigest()


def not_remembered(endpoint):
    """For a route whose answer is a secret (a pairing link, a token)."""
    endpoint.once_off = True
    return endpoint


def remembers(endpoint) -> bool:
    return hasattr(endpoint, "once_route")   # only _wrap makes one


def _wrap(endpoint):
    @functools.wraps(endpoint)
    async def once(*args, **kwargs):
        ctx = kwargs["ctx"]
        if ctx.once is None:
            return await endpoint(*args, **kwargs)
        from app.models import RequestLog

        ref, key, fingerprint = ctx.once
        # Two presses on their way at the same moment: the second waits here
        # until the first is stored or refused.
        await ctx.session.execute(text("select pg_advisory_xact_lock(hashtextextended(:k, 0))"), {"k": f"once:{ctx.business_id}:{ref}"})
        kept = (await ctx.session.execute(
            select(RequestLog.raw_query).where(
                RequestLog.business_id == ctx.business_id, RequestLog.channel == CHANNEL,
                RequestLog.classified_intent == ref, RequestLog.created_at > datetime.now(timezone.utc) - KEPT,
            ).order_by(RequestLog.id).limit(1)
        )).scalar_one_or_none()
        if kept is not None:
            before = json.loads(kept)
            if before["sent"] != fingerprint:
                raise HTTPException(status_code=409, detail=CHANGED, headers={"X-Once": "conflict"})
            return Response(content=before["body"], status_code=before["status"],
                            media_type="application/json" if before["body"] else None, headers={"X-Once": "replayed"})
        result = await endpoint(*args, **kwargs)
        route = once.once_route
        status, body = route.status_code or 200, ""
        if isinstance(result, Response):
            status, body = result.status_code, bytes(result.body).decode()
        elif status != 204:
            if route.response_model is not None:
                adapter = TypeAdapter(route.response_model)
                body = adapter.dump_json(adapter.validate_python(result, from_attributes=True), by_alias=True).decode()
            else:
                body = json.dumps(jsonable_encoder(result))
        ctx.session.add(RequestLog(
            business_id=ctx.business_id, channel=CHANNEL, path=key, classified_intent=ref, latency_ms=0, status="ok",
            raw_query=json.dumps({"sent": fingerprint, "status": status, "body": body}),
        ))
        await ctx.session.flush()
        if random.random() < 0.02:
            await _forget_old(ctx.session, ctx.business_id)
        return result

    once.once_route = None   # OnceRoute fills it in
    return once


async def _forget_old(session, business_id) -> None:
    """These rows are only useful for as long as a page may ask again."""
    await session.execute(
        text("delete from request_logs where id in (select id from request_logs where business_id = :b and channel = :c "
             "and created_at < :t order by created_at limit 200 for update skip locked)"),
        {"b": business_id, "c": CHANNEL, "t": datetime.now(timezone.utc) - KEPT},
    )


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
