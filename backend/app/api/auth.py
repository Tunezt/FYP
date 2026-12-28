"""Owner auth (dashboard-first onboarding, per the capstone proposal Chapter 3).

Flow: request-otp → WhatsApp Authentication-template OTP → verify-otp →
either an owner JWT (existing business) or a registration token → register
(business profile + owner PIN) → owner JWT. Staff management and POS pairing
are owner-only.
"""
import asyncio
import hmac
import logging
import time
import uuid
from contextlib import asynccontextmanager
from datetime import datetime, timedelta, timezone
from decimal import Decimal

import httpx
import jwt as pyjwt
from fastapi import APIRouter, BackgroundTasks, HTTPException, Request
from sqlalchemy import select
from sqlalchemy.dialects.postgresql import insert
from sqlalchemy.exc import IntegrityError

from app.core import otp_fallback
from app.core.config import get_settings, runs_on_this_machine
from app.core.db import plain_session, tenant_session
from app.core.db_errors import raise_if_db_unreachable
from app.schemas.menu import MenuLinkOut
from app.core.deps import OwnerCtx
from app.core.once import OnceRoute, not_remembered, sets
from app.services import pin_guard
from app.core.security import (
    create_menu_token,
    create_pairing_token,
    create_registration_token,
    create_token,
    decode_token,
    generate_otp,
    hash_otp,
    hash_pin,
    pin_mark,
    verify_pin,
)
from app.models import Business, LoginOtp, Staff
from app.schemas.auth import (
    BusinessOut,
    OtpVerifyIn,
    OtpVerifyOut,
    PinLoginIn,
    PairingOut,
    PhoneIn,
    RegisterIn,
    RegisterOut,
    StaffCreateIn,
    StaffOut,
    StaffPinResetIn,
    StaffPinResetOut,
    StaffUpdateIn,
)
from app.whatsapp import watch
from app.whatsapp.client import send_otp_template

logger = logging.getLogger("auth")

router = APIRouter(prefix="/auth", tags=["auth"], route_class=OnceRoute)

OTP_TTL_MINUTES = 10
OTP_MAX_ATTEMPTS = 5              # wrong guesses, and the code is dead
OTP_MAX_ATTEMPTS_A_DAY = 20       # wrong guesses, and no new code for a day
OTP_RESEND_SECONDS = 60
OTP_REFUSED = "Kode salah atau sudah kedaluwarsa — minta kode baru ya"

# A refusal at these doors answers no sooner than this. A registered number costs
# a PIN check and some database work, an unknown one costs nothing, and that
# difference told a stranger which numbers have a café.
REFUSAL_FLOOR_SECONDS = 0.6


@asynccontextmanager
async def _even_refusals():
    start = time.monotonic()
    try:
        yield
    except HTTPException:
        await asyncio.sleep(max(0.0, REFUSAL_FLOOR_SECONDS - (time.monotonic() - start)))
        raise


def _owner_token(business_id, pin_hash: str | None) -> str:
    return create_token(business_id=str(business_id), scope="owner",
                        extra={"pm": pin_mark(pin_hash)} if pin_hash else None)


async def _owner_pin_hash(session, phone: str) -> str | None:
    return (await session.execute(
        select(Staff.pin_hash).where(Staff.role == "owner", Staff.phone == phone, Staff.is_active.is_(True))
    )).scalars().first()


async def _send_code(phone: str, code: str, **language) -> None:
    try:
        await send_otp_template(phone, code, **language)
    except httpx.HTTPError as exc:
        logger.error("login code not sent, WhatsApp does not answer: %s", exc or type(exc).__name__)


@router.post("/request-otp")
async def request_otp(payload: PhoneIn, background: BackgroundTasks = None):
    """Sends a login code. Says the same thing whatever happened: a number with
    a café, one without, or one that asked a moment ago (no second message, the
    first code still works). A stranger who types numbers here learns nothing,
    and cannot make the café's WhatsApp write to people it does not know."""
    settings = get_settings()
    # Before the number is looked at, so that a known and an unknown one hear the same.
    if (await watch.status())["state"] not in ("connected", "off"):
        raise HTTPException(
            status_code=503,
            detail="Kode lewat WhatsApp belum bisa dikirim. Masuk pakai nomor HP dan PIN pemilik, atau coba lagi nanti",
        )
    code = generate_otp()
    now = datetime.now(timezone.utc)
    # `registered` says nothing any more; the field stays for a page that reads it.
    answer = {"sent": True, "registered": True, "ttl_minutes": OTP_TTL_MINUTES}

    try:
        async with plain_session() as session:
            biz_row = (
                await session.execute(
                    select(Business.id, Business.language_preference).where(Business.owner_phone == payload.phone)
                )
            ).first()
            if biz_row is None and settings.environment == "production":
                # Cafés are set up by Poernama there (app.bootstrap).
                return answer
            otp_lang = "en" if (biz_row is not None and biz_row[1] == "en") else None
            fresh = {
                "code_hash": hash_otp(code), "created_at": now,
                "expires_at": now + timedelta(minutes=OTP_TTL_MINUTES),
            }
            existing = await session.get(LoginOtp, payload.phone)
            if existing is None:
                # Two taps at once: one row, one message.
                won = (await session.execute(
                    insert(LoginOtp).values(phone=payload.phone, attempts=0, **fresh)
                    .on_conflict_do_nothing().returning(LoginOtp.phone)
                )).first()
                if won is None:
                    return answer
            else:
                await session.refresh(existing, with_for_update=True)
                age = now - existing.created_at
                if age > timedelta(days=1):
                    existing.attempts = 0
                elif age < timedelta(seconds=OTP_RESEND_SECONDS) or existing.attempts >= OTP_MAX_ATTEMPTS_A_DAY:
                    return answer
                # The wrong guesses of today stay counted: a new code is not
                # five new guesses for somebody who keeps asking.
                for field, value in fresh.items():
                    setattr(existing, field, value)
    except Exception as exc:
        raise_if_db_unreachable(exc)

    # After the answer: how long WhatsApp takes would give the number away.
    language = {"language": otp_lang} if otp_lang else {}
    if background is None:   # called from code, not over HTTP
        await _send_code(payload.phone, code, **language)
    else:
        background.add_task(_send_code, payload.phone, code, **language)
    otp_fallback.log_code(payload.phone, code)
    if runs_on_this_machine(settings):
        # Dev convenience only — real deployments deliver via WhatsApp.
        logger.info("[DEV] OTP for %s is %s", payload.phone, code)

    return answer


DEV_BYPASS_CODE = "000000"


def is_dev_bypass_code(code: str, settings) -> bool:
    """`000000` logs in without a real code — development only, never production,
    whatever else is switched on (the OTP log fallback included)."""
    return runs_on_this_machine(settings) and code == DEV_BYPASS_CODE


@router.post("/verify-otp", response_model=OtpVerifyOut)
async def verify_otp(payload: OtpVerifyIn):
    async with _even_refusals():
        return await _verify_otp(payload)


async def _verify_otp(payload: OtpVerifyIn) -> OtpVerifyOut:
    now = datetime.now(timezone.utc)
    settings = get_settings()
    is_dev_bypass = is_dev_bypass_code(payload.code, settings)

    refused = False
    business = None
    try:
        async with plain_session() as session:
            if not is_dev_bypass:
                record = await session.get(LoginOtp, payload.phone, with_for_update=True)
                if record is None or record.expires_at < now:
                    refused = True
                elif not hmac.compare_digest(record.code_hash, hash_otp(payload.code)):
                    # Raised only after this block has committed: raising in here
                    # rolls the count back, and the guesses were unlimited.
                    refused = True
                    record.attempts += 1
                    if record.attempts % OTP_MAX_ATTEMPTS == 0:
                        record.expires_at = now
                else:
                    await session.delete(record)   # single use
            if not refused:
                business = (
                    await session.execute(select(Business).where(Business.owner_phone == payload.phone))
                ).scalar_one_or_none()
    except Exception as exc:
        raise_if_db_unreachable(exc)

    if refused:
        # One message: "wrong" for one number and "expired" for another says
        # which of the two is registered.
        raise HTTPException(status_code=400, detail=OTP_REFUSED)
    if business is None:
        return OtpVerifyOut(
            registered=False, registration_token=create_registration_token(payload.phone)
        )
    async with tenant_session(business.id) as session:
        pin_hash = await _owner_pin_hash(session, payload.phone)
    return OtpVerifyOut(
        registered=True,
        token=_owner_token(business.id, pin_hash),
        business=BusinessOut.model_validate(business),
    )


def _cooldown_message(cooling) -> str:
    seconds = cooling.seconds
    if seconds >= 60:
        return f"Terlalu banyak PIN salah — tunggu {-(-seconds // 60)} menit lalu coba lagi"
    return f"Terlalu banyak PIN salah — tunggu {seconds} detik lalu coba lagi"


@router.post("/login-pin", response_model=OtpVerifyOut)
async def login_with_pin(payload: PinLoginIn, request: Request):
    async with _even_refusals():
        return await _login_with_pin(payload, pin_guard.network_of(request.headers.get("x-real-ip")))


def _known_device(token: str | None, business_id, phone: str) -> str | None:
    """The browser this owner has logged in with before, from the proof it was
    given then. Opens nothing by itself: it only decides which count a wrong PIN
    goes on. Anything else in this field is the same as nothing."""
    if not token:
        return None
    try:
        claims = decode_token(token)
    except pyjwt.PyJWTError:
        return None
    if (claims.get("scope"), claims.get("business_id"), claims.get("phone")) != (
        "owner-device", str(business_id), phone
    ):
        return None
    return str(claims.get("device") or "") or None


async def _login_with_pin(payload: PinLoginIn, network: str | None) -> OtpVerifyOut:
    """Owner login with the phone and the owner's PIN.

    This is the door the login page uses, and the one that stays open while
    WhatsApp is down: a code that travels by WhatsApp cannot let the owner in to
    repair WhatsApp. It is deliberately narrow:

      * only the `owner` staff row whose phone matches; a cashier's PIN opens
        the till, never the dashboard;
      * one message for every failure — wrong number, wrong PIN, no business —
        so the endpoint is not an oracle for which phone numbers are registered;
      * throttled by the same escalating cooldown as the till (M15-T12), on its
        own stricter ladder, because this door faces the open internet. Each
        place is counted apart, and all strange places together have a limit.

    Anyone who can watch the owner type the till PIN can use this, which is why
    the ladder is strict and every attempt is logged. A forgotten PIN with no
    dashboard still open: `python -m app.reset_owner_pin` (docs/runbook.md)."""
    phone = payload.phone
    generic = HTTPException(status_code=401, detail="Nomor atau PIN salah — coba lagi")
    crowded = HTTPException(status_code=429, detail=pin_guard.CROWDED)

    try:
        async with plain_session() as session:
            business = (
                await session.execute(select(Business).where(Business.owner_phone == phone))
            ).scalar_one_or_none()
    except Exception as exc:
        raise_if_db_unreachable(exc)

    if business is None:
        # No business: nothing to protect, and nothing to tell the caller either,
        # so it is told to wait after as many tries as a real number would be.
        if pin_guard.stranger_crowded(phone, network):
            raise crowded
        waiting = pin_guard.count_stranger(phone, network)
        if waiting is not None:
            raise HTTPException(status_code=429, detail=_cooldown_message(waiting))
        raise generic

    device = _known_device(payload.device, business.id, phone)
    who = pin_guard.phone_subject(phone, device, network)

    async with tenant_session(business.id) as session:
        if device is None and await pin_guard.crowded(session, business.id, phone, network):
            raise crowded
        cooling = await pin_guard.check(session, business.id, "owner_login", who)
        if cooling is not None:
            raise HTTPException(status_code=429, detail=_cooldown_message(cooling))

        owner = (
            await session.execute(
                select(Staff).where(
                    Staff.role == "owner", Staff.phone == phone, Staff.is_active.is_(True)
                )
            )
        ).scalars().first()

        # In a thread: a PIN check is a tenth of a second of pure arithmetic, and
        # every till in the café waits while the server is doing it.
        if owner is None or not await asyncio.to_thread(verify_pin, payload.pin, owner.pin_hash):
            earned = await pin_guard.record_failure(
                business.id, "owner_login", who, path="/auth/login-pin"
            )
            if earned is not None:
                raise HTTPException(status_code=429, detail=_cooldown_message(earned))
            raise generic

        await pin_guard.clear(session, business.id, "owner_login", who)
        business_out = BusinessOut.model_validate(business)
        pin_hash = owner.pin_hash

    return OtpVerifyOut(
        registered=True,
        token=_owner_token(business.id, pin_hash),
        business=business_out,
        device=create_token(
            business_id=str(business.id), scope="owner-device", ttl_minutes=365 * 24 * 60,
            extra={"phone": phone, "device": device or uuid.uuid4().hex[:12]},
        ),
    )


@router.post("/register", response_model=RegisterOut)
async def register(payload: RegisterIn):
    try:
        claims = decode_token(payload.registration_token)
    except pyjwt.PyJWTError:
        raise HTTPException(
            status_code=401, detail="Sesi pendaftaran sudah berakhir — verifikasi nomormu lagi ya"
        )
    if claims.get("scope") != "register":
        raise HTTPException(
            status_code=401, detail="Sesi pendaftaran tidak dikenali — mulai lagi dari halaman masuk"
        )
    phone = claims["phone"]
    taken = HTTPException(status_code=409, detail="Nomor ini sudah punya usaha terdaftar — silakan masuk saja")

    async with plain_session() as session:
        exists = (
            await session.execute(select(Business.id).where(Business.owner_phone == phone))
        ).scalar_one_or_none()
        if exists:
            raise taken
        business = Business(
            name=payload.business_name,
            business_type=payload.business_type,
            owner_phone=phone,
            language_preference=payload.language_preference,
            timezone=payload.timezone,
            require_shift=True,   # till-4: same as app.bootstrap, the two must not drift
            receipt_mode="ask",   # till-5b: the customer's receipt only when asked
        )
        session.add(business)
        try:
            await session.flush()
        except IntegrityError:  # the same number, a moment ago: a double tap
            raise taken from None
        business_id = business.id

    # Owner's own staff row (role='owner') so they can use the POS too and so
    # sales.staff_id always resolves. Written under tenant context (RLS).
    async with tenant_session(business_id) as session:
        session.add(
            Staff(
                business_id=business_id,
                name=payload.owner_name,
                role="owner",
                phone=phone,
                pin_hash=hash_pin(payload.owner_pin),
            )
        )
        # Standard units of measure and conversions (M4-T3) — every business
        # starts with kg/g, liter/ml and the usual warung units.
        from app.services.accounts import ensure_standard_chart
        from app.services.units import ensure_standard_uoms

        from app.services.posting_rules import ensure_standard_rules
        from app.services.points import ensure_loyalty_settings
        from app.services.pricing import ensure_pricing_settings

        await ensure_standard_uoms(session, business_id)
        await ensure_standard_chart(session, business_id)  # M6-T1
        await ensure_standard_rules(session, business_id)  # M6-T3
        from app.services.business_profile import apply_tax_placeholder

        apply_tax_placeholder(await ensure_pricing_settings(session, business_id), rate=Decimal(0))  # M7-T4; till-11 as app.bootstrap
        await ensure_loyalty_settings(session, business_id)  # M8-T2
        business = await session.get(Business, business_id)
        business_out = BusinessOut.model_validate(business)
        pin_hash = await _owner_pin_hash(session, phone)

    return RegisterOut(token=_owner_token(business_id, pin_hash), business=business_out)


# ── Owner-only staff management + POS pairing ────────────────────────────────


@router.get("/staff", response_model=list[StaffOut])
async def list_staff(ctx: OwnerCtx):
    rows = (
        (await ctx.session.execute(select(Staff).order_by(Staff.created_at, Staff.name, Staff.id))).scalars().all()
    )
    return rows


@router.post("/staff", response_model=StaffOut)
async def create_staff(payload: StaffCreateIn, ctx: OwnerCtx):
    """`role` is `staff` or `manager` (M15-T7). A manager can approve a void, a
    refund or a discount at the till and nothing else — reports and settings
    need owner scope, which is issued only to the phone that owns the business,
    never from a staff row."""
    staff = Staff(
        business_id=ctx.business_id,
        name=payload.name,
        role=payload.role,
        phone=payload.phone,
        pin_hash=hash_pin(payload.pin),
    )
    ctx.session.add(staff)
    await ctx.session.flush()
    return staff


@router.patch("/staff/{staff_id}", response_model=StaffOut)
async def update_staff_role(staff_id: uuid.UUID, payload: StaffUpdateIn, ctx: OwnerCtx):
    """Promote a cashier to manager when the owner cannot always be on site, or
    take it back. The owner's own row is not demotable: it is the login."""
    staff = await ctx.session.get(Staff, staff_id)
    if staff is None:
        raise HTTPException(status_code=404, detail="Staf tidak ditemukan")
    if staff.role == "owner":
        raise HTTPException(status_code=400, detail="Peran pemilik tidak bisa diubah")
    staff.role = payload.role
    await ctx.session.flush()
    return staff


@router.post("/staff/{staff_id}/deactivate", response_model=StaffOut)
@sets
async def deactivate_staff(staff_id: uuid.UUID, ctx: OwnerCtx):
    staff = await ctx.session.get(Staff, staff_id)
    if staff is None:
        raise HTTPException(status_code=404, detail="Staf tidak ditemukan")
    if staff.role == "owner":
        raise HTTPException(status_code=400, detail="Akun pemilik tidak bisa dinonaktifkan")
    staff.is_active = False
    return staff


@router.post("/staff/{staff_id}/activate", response_model=StaffOut)
@sets
async def activate_staff(staff_id: uuid.UUID, ctx: OwnerCtx):
    """Undo a deactivation: the same person, name, role and PIN as before."""
    staff = await ctx.session.get(Staff, staff_id)
    if staff is None:
        raise HTTPException(status_code=404, detail="Staf tidak ditemukan")
    staff.is_active = True
    return staff


@router.post("/staff/{staff_id}/pin", response_model=StaffPinResetOut)
@sets
async def reset_staff_pin(staff_id: uuid.UUID, payload: StaffPinResetIn, ctx: OwnerCtx):
    """A PIN forgotten mid-service (M15-T8). The owner sets a new one from the
    dashboard and the cashier is back on the till on the next screen — no
    support request, no waiting. The old PIN stops working at once; anything
    already rung up under it is untouched, because a PIN is not an identity."""
    staff = await ctx.session.get(Staff, staff_id)
    if staff is None:
        raise HTTPException(status_code=404, detail="Staf tidak ditemukan")
    staff.pin_hash = hash_pin(payload.pin)
    await ctx.session.flush()
    out = StaffPinResetOut.model_validate(staff)
    if staff.role == "owner":
        # Every dashboard opened with the old PIN is closed by this, including
        # the one that asked. That one gets its replacement here.
        out.token = _owner_token(ctx.business_id, staff.pin_hash)
    return out


async def _current_business(ctx: OwnerCtx) -> Business:
    business = await ctx.session.get(Business, ctx.business_id)
    if business is None:
        raise HTTPException(status_code=404, detail="Usaha tidak ditemukan")
    return business


@router.post("/pos-pairing", response_model=PairingOut)
@not_remembered   # the answer is a link that opens the till or the menu
async def create_pos_pairing(ctx: OwnerCtx):
    """The link for the tablet at the counter. Showing it again is safe: it is
    minted under the current generation and cuts nobody off (M15-T8)."""
    business = await _current_business(ctx)
    token = create_pairing_token(str(ctx.business_id), business.pairing_generation)
    return PairingOut(pairing_token=token, pos_path=f"/pos/{token}")


@router.post("/pos-pairing/reset", response_model=PairingOut)
@not_remembered   # the answer is a link that opens the till or the menu
async def reset_pos_pairing(ctx: OwnerCtx):
    """The tablet is gone — stolen, sold, or simply not coming back (M15-T8).

    Raising the generation retires every kiosk link and every till session
    issued before now, including the one on a device that is still working. That
    bluntness is the point: you re-pair because a device is out of your hands,
    and anything short of "everything before now is void" is not a cut-off."""
    business = await _current_business(ctx)
    business.pairing_generation = int(business.pairing_generation) + 1
    # kasir-1: the tablet that was the till is the one being cut off, so the
    # next device to log in through the new link becomes the till.
    business.till_device_hash = None
    business.till_device_bound_at = None
    await ctx.session.flush()
    token = create_pairing_token(str(ctx.business_id), business.pairing_generation)
    return PairingOut(pairing_token=token, pos_path=f"/pos/{token}")


@router.post("/menu-link", response_model=MenuLinkOut)
@not_remembered   # the answer is a link that opens the till or the menu
async def create_menu_link(ctx: OwnerCtx):
    """The QR e-menu link (M11-T1): print it as a QR code on every table."""
    token = create_menu_token(str(ctx.business_id))
    return MenuLinkOut(menu_token=token, menu_path=f"/menu/{token}")
