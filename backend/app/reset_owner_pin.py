"""A new PIN for an owner who forgot theirs: `python -m app.reset_owner_pin --phone 0812...`

The dashboard changes a PIN only for someone who is already in, and there is no code by
WhatsApp on the login page. This is the way back that needs neither: it is run on a
computer that holds the server's settings, by whoever runs the server. It also lifts the
waiting time the wrong tries have earned. Nothing else changes, and the old PIN stops
working at once.
"""
from __future__ import annotations

import argparse
import asyncio
import sys

from sqlalchemy import select

from app.bootstrap import PIN_PATTERN, BootstrapError, _ask_for_pin
from app.core.db import engine, plain_session, tenant_session
from app.core.security import hash_pin
from app.models import Business, Staff
from app.services import pin_guard
from app.whatsapp.client import normalize_phone, to_international_phone


async def reset_owner_pin(phone: str, pin: str) -> str:
    """Returns the business's name."""
    if not PIN_PATTERN.match(pin):
        raise BootstrapError("the PIN must be 4 to 8 digits")
    owner_phone = to_international_phone(normalize_phone(phone))
    async with plain_session() as session:
        business = (
            await session.execute(select(Business).where(Business.owner_phone == owner_phone))
        ).scalar_one_or_none()
    if business is None:
        raise BootstrapError(f"no business has the owner number {owner_phone}")
    async with tenant_session(business.id) as session:
        owner = (
            await session.execute(select(Staff).where(Staff.role == "owner", Staff.phone == owner_phone))
        ).scalars().first()
        if owner is None:
            raise BootstrapError(f"{business.name} has no owner row with the number {owner_phone}")
        owner.pin_hash = hash_pin(pin)
        await pin_guard.clear(session, business.id, "owner_login", pin_guard.phone_subject(owner_phone))
    return business.name


async def main() -> int:
    parser = argparse.ArgumentParser(description="Give an owner a new PIN.")
    parser.add_argument("--phone", required=True, help="the owner's number (0812... or 62812...)")
    parser.add_argument("--pin", help="the new PIN, 4-8 digits (prompted if omitted)")
    args = parser.parse_args()
    try:
        name = await reset_owner_pin(args.phone, args.pin or _ask_for_pin())
    except BootstrapError as exc:
        print(f"NOT DONE: {exc}", file=sys.stderr)
        return 1
    finally:
        await engine.dispose()
    print(f"Done. The owner of {name} logs in with the new PIN.")
    return 0


if __name__ == "__main__":
    sys.exit(asyncio.run(main()))
