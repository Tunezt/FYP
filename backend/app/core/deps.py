"""FastAPI auth dependencies.

Role separation is enforced here, not in the UI: every protected route depends
on either `owner_ctx` (scope="owner") or `pos_ctx` (scope="pos"), and a token
with the wrong scope is rejected with 403 before any query runs. The session
each context carries is already pinned to the token's business via
`SET LOCAL app.current_business_id`, so RLS backs up the scope check.
"""
import uuid
from dataclasses import dataclass
from typing import Annotated, AsyncIterator

import jwt as pyjwt
from fastapi import Depends, HTTPException, Request
from sqlalchemy.ext.asyncio import AsyncSession

from sqlalchemy import select

from app.core.db import SessionLocal, set_tenant
from app.core.once import read_ref
from app.core.security import decode_token, pin_mark
from app.models import Staff
from app.services import pin_guard

# M15-T8: what a till is told when its device has been cut off. The same words
# as the kiosk's pairing screen, because it is the same situation.
STALE_DEVICE = "Perangkat ini sudah tidak dipasangkan — minta tautan kasir baru ke pemilik ya"
# The person at the till was switched off in Pengaturan while still signed in.
SWITCHED_OFF = "Akun kasir ini sudah dinonaktifkan — masuk dengan nama lain, atau minta pemilik mengaktifkannya lagi"


SESSION_ENDED = "Sesi sudah berakhir — silakan masuk lagi ya"


@dataclass
class AuthContext:
    business_id: uuid.UUID
    scope: str
    staff_id: uuid.UUID | None
    session: AsyncSession
    once: tuple[str, str, int] | None = None   # core/once.py: this save's own reference


def _extract_claims(request: Request, required_scope: str) -> dict:
    header = request.headers.get("Authorization", "")
    if not header.startswith("Bearer "):
        raise HTTPException(status_code=401, detail="Belum masuk — silakan masuk dulu ya")
    try:
        claims = decode_token(header.removeprefix("Bearer "))
    except pyjwt.PyJWTError:
        raise HTTPException(status_code=401, detail=SESSION_ENDED)
    if claims.get("scope") != required_scope:
        # Explicit rejection, not a silent downgrade: a POS token on an
        # owner-only route (or vice versa) is a 403. The scope name stays in
        # the message (tests assert on it; useful for debugging too).
        audience = (
            "pemilik usaha (akses owner)" if required_scope == "owner" else "perangkat kasir (akses pos)"
        )
        raise HTTPException(status_code=403, detail=f"Fitur ini khusus {audience}")
    return claims


async def _still_welcome(session: AsyncSession, claims: dict, staff_id: uuid.UUID | None, rows: list | None = None) -> None:
    """A session ends when its person is switched off or their PIN is changed,
    not only when its twelve hours are up. `pm` marks the PIN it was opened
    with; a token from before that existed, still open on a tablet, passes.
    People are switched off, never deleted, so a missing row ends only a
    session that carries a mark. `rows`: the person, when they were read already."""
    mark = claims.get("pm")
    if staff_id is None and mark is None:
        return
    if rows is None:
        who = Staff.id == staff_id if staff_id is not None else Staff.role == "owner"
        rows = (await session.execute(select(Staff.pin_hash, Staff.is_active).where(who))).all()
    active = [row.pin_hash for row in rows if row.is_active]
    if (rows and not active) or (mark is not None and mark not in {pin_mark(h) for h in active}):
        raise HTTPException(status_code=401, detail=SESSION_ENDED)


async def _ctx(request: Request, required_scope: str) -> AsyncIterator[AuthContext]:
    claims = _extract_claims(request, required_scope)
    business_id = uuid.UUID(claims["business_id"])
    staff_id = uuid.UUID(claims["staff_id"]) if claims.get("staff_id") else None
    # For the request-logging middleware (never read for authorization).
    request.state.business_id = business_id
    once = await read_ref(request)
    async with SessionLocal() as session:
        await set_tenant(session, business_id)
        person = None
        if required_scope == "pos":
            # Re-pairing a lost tablet must end the sessions it was holding, not
            # only stop new logins (M15-T8). One indexed read per till request.
            # The same read says whether this cashier was switched off meanwhile.
            from app.models import Business

            row = (
                await session.execute(
                    select(Business.pairing_generation, Staff.id, Staff.pin_hash, Staff.is_active)
                    .outerjoin(Staff, (Staff.business_id == Business.id) & (Staff.id == staff_id))
                    .where(Business.id == business_id)
                )
            ).one_or_none()
            if row is None or int(row.pairing_generation) != int(claims.get("gen", 1)):
                raise HTTPException(status_code=401, detail=STALE_DEVICE)
            if row.is_active is False:
                raise HTTPException(status_code=401, detail=SWITCHED_OFF)
            if staff_id is not None:
                person = [row] if row.id is not None else []
        await _still_welcome(session, claims, staff_id, person)
        pin_guard.remember_home(business_id, pin_guard.network_of(request.headers.get("x-real-ip")), required_scope)
        try:
            yield AuthContext(
                business_id=business_id, scope=required_scope, staff_id=staff_id, session=session, once=once
            )
            await session.commit()
        except Exception:
            await session.rollback()
            raise


async def owner_ctx(request: Request) -> AsyncIterator[AuthContext]:
    async for ctx in _ctx(request, "owner"):
        yield ctx


async def pos_ctx(request: Request) -> AsyncIterator[AuthContext]:
    async for ctx in _ctx(request, "pos"):
        yield ctx


# scope="function" (till-8): the session commits when the endpoint returns and
# BEFORE the response is sent. FastAPI's default ("request") commits after the
# client has its 2xx, so the till could re-read and miss its own write, and a
# commit that fails (the ledger's deferred debit = credit check runs at commit)
# would already have been reported as success.
OwnerCtx = Annotated[AuthContext, Depends(owner_ctx, scope="function")]
PosCtx = Annotated[AuthContext, Depends(pos_ctx, scope="function")]
