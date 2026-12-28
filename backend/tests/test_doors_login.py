"""The front doors, tried the way a stranger would (siap-aman).

Every test here failed before the fix it belongs to: login codes could be
guessed without end, forty PIN guesses sent at once were all checked, anyone
who knew the owner's number could keep the owner out, and a till or dashboard
that was already open stayed open after its PIN changed or its cashier was
switched off.

Needs the local Postgres (roadmap §2). No skip marker: unreachable DB fails.
"""
import asyncio
import os
import uuid
from datetime import datetime, timedelta, timezone
from types import SimpleNamespace

import httpx
import pytest
from sqlalchemy import select, text
from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker, create_async_engine

from app.api import auth as auth_api
from app.core.security import create_pairing_token, create_token, hash_otp, hash_pin
from app.main import app
from app.models import Business, LoginOtp, Staff

DB_URL = os.getenv("INTEGRATION_DATABASE_URL")
OWNER_PIN, SARI_PIN = "4821", "7310"
CODE = "314159"


@pytest.fixture
async def factory():
    if not DB_URL:
        pytest.fail("INTEGRATION_DATABASE_URL unset — local Postgres is not configured (roadmap §2)")
    engine = create_async_engine(DB_URL, connect_args={"statement_cache_size": 0})
    yield async_sessionmaker(engine, class_=AsyncSession, expire_on_commit=False)
    await engine.dispose()


@pytest.fixture
async def client(monkeypatch):
    monkeypatch.setattr(auth_api, "REFUSAL_FLOOR_SECONDS", 0, raising=False)   # the pause has its own test
    async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url="http://test") as c:
        yield c


@pytest.fixture
async def sent(monkeypatch):
    """What would have gone to WhatsApp."""
    out: list[tuple[str, str]] = []

    async def fake(phone, code, language=None):
        out.append((phone, code))

    monkeypatch.setattr(auth_api, "send_otp_template", fake)
    return out


async def _tenant(s, bid):
    await s.execute(text("select set_config('app.current_business_id', :b, true)"), {"b": str(bid)})


@pytest.fixture
async def shop(factory):
    phone = f"62811{uuid.uuid4().int % 10**8:08d}"
    async with factory() as s:
        biz = Business(name="Kafe Pintu", owner_phone=phone)
        s.add(biz)
        await s.commit()
        bid = biz.id
    async with factory() as s:
        await _tenant(s, bid)
        owner = Staff(business_id=bid, name="Bu Ratna", role="owner", phone=phone, pin_hash=hash_pin(OWNER_PIN))
        sari = Staff(business_id=bid, name="Sari", role="staff", pin_hash=hash_pin(SARI_PIN))
        s.add_all([owner, sari])
        await s.commit()
        c = SimpleNamespace(bid=bid, phone=phone, owner=owner.id, sari=sari.id,
                            pairing=create_pairing_token(str(bid), 1))
    yield c
    async with factory() as s:
        for row in (await s.get(Business, bid), await s.get(LoginOtp, phone)):
            if row is not None:
                await s.delete(row)
        await s.commit()


def _auth(token):
    return {"Authorization": f"Bearer {token}"}


async def _code_waiting(factory, phone, **values):
    async with factory() as s:
        s.add(LoginOtp(phone=phone, code_hash=hash_otp(CODE),
                       expires_at=datetime.now(timezone.utc) + timedelta(minutes=10), **values))
        await s.commit()


async def _owner_login(client, shop, pin=OWNER_PIN, **extra):
    return await client.post("/auth/login-pin", json={"phone": shop.phone, "pin": pin, **extra})


async def _till_login(client, shop, pin=SARI_PIN):
    return await client.post("/pos/login", json={"pairing_token": shop.pairing, "staff_id": str(shop.sari), "pin": pin})


# ── the login code ───────────────────────────────────────────────────────────


async def test_five_wrong_codes_kill_the_code(client, factory, shop):
    await _code_waiting(factory, shop.phone)
    for _ in range(5):
        r = await client.post("/auth/verify-otp", json={"phone": shop.phone, "code": "111111"})
        assert r.status_code == 400
    r = await client.post("/auth/verify-otp", json={"phone": shop.phone, "code": CODE})
    assert r.status_code == 400 and "token" not in r.json()


async def test_the_right_code_still_opens_the_door_once(client, factory, shop):
    await _code_waiting(factory, shop.phone)
    for _ in range(4):
        await client.post("/auth/verify-otp", json={"phone": shop.phone, "code": "111111"})
    r = await client.post("/auth/verify-otp", json={"phone": shop.phone, "code": CODE})
    assert r.status_code == 200 and r.json()["token"]
    assert (await client.post("/auth/verify-otp", json={"phone": shop.phone, "code": CODE})).status_code == 400


async def test_a_new_code_does_not_bring_new_guesses(client, factory, shop, sent):
    """Otherwise asking again is all it takes to guess for ever."""
    await _code_waiting(factory, shop.phone, attempts=auth_api.OTP_MAX_ATTEMPTS_A_DAY,
                        created_at=datetime.now(timezone.utc) - timedelta(minutes=30))
    await client.post("/auth/request-otp", json={"phone": shop.phone})
    assert sent == []


async def test_asking_again_and_again_sends_one_message(client, shop, sent):
    for _ in range(6):
        r = await client.post("/auth/request-otp", json={"phone": shop.phone})
        assert r.status_code == 200
    assert len(sent) == 1
    # …and the owner's first code is still the one that works.
    r = await client.post("/auth/verify-otp", json={"phone": shop.phone, "code": sent[0][1]})
    assert r.status_code == 200


async def test_the_code_door_does_not_tell_who_is_registered(client, factory, shop, sent, monkeypatch):
    """Live, and nobody else's phone gets a message from the café either."""
    live = SimpleNamespace(**{**auth_api.get_settings().model_dump(), "environment": "production"})
    monkeypatch.setattr(auth_api, "get_settings", lambda: live)
    stranger = "6281100000000"
    known = await client.post("/auth/request-otp", json={"phone": shop.phone})
    unknown = await client.post("/auth/request-otp", json={"phone": stranger})
    assert (known.status_code, known.json()) == (unknown.status_code, unknown.json())
    assert [phone for phone, _ in sent] == [shop.phone]
    for _ in range(6):
        a = await client.post("/auth/verify-otp", json={"phone": shop.phone, "code": "111111"})
        b = await client.post("/auth/verify-otp", json={"phone": stranger, "code": "111111"})
        assert (a.status_code, a.json()) == (b.status_code, b.json())
    async with factory() as s:
        assert await s.get(LoginOtp, stranger) is None   # a stranger cannot fill the table


# ── the owner's PIN ──────────────────────────────────────────────────────────


async def test_forty_guesses_at_once_are_not_forty_guesses(client, shop):
    answers = await asyncio.gather(*(_owner_login(client, shop, pin=f"{n:04d}") for n in range(40)))
    codes = [r.status_code for r in answers]
    assert set(codes) <= {401, 429}, codes
    assert codes.count(401) <= 2, codes          # two plain refusals, then the ladder


async def test_the_till_pin_is_guessed_one_at_a_time_too(client, shop):
    answers = await asyncio.gather(*(_till_login(client, shop, pin=f"{n:04d}") for n in range(40)))
    codes = [r.status_code for r in answers]
    assert set(codes) <= {401, 429}, codes
    assert codes.count(401) <= 4, codes


async def test_a_stranger_cannot_keep_the_owner_out(client, shop):
    """The owner's own browser carries a proof from an earlier login and is
    counted apart, so somebody else's guessing never reaches it."""
    mine = (await _owner_login(client, shop)).json()["device"]
    for _ in range(12):
        await _owner_login(client, shop, pin="0000")
    assert (await _owner_login(client, shop)).status_code == 429        # an unknown browser waits
    assert (await _owner_login(client, shop, device=mine)).status_code == 200
    # The owner coming in does not hand the stranger a clean slate.
    assert (await _owner_login(client, shop)).status_code == 429


async def test_the_device_proof_is_no_way_in_by_itself(client, shop):
    mine = (await _owner_login(client, shop)).json()["device"]
    codes = [(await _owner_login(client, shop, pin="0000", device=mine)).status_code for _ in range(4)]
    assert codes == [401, 401, 429, 429]                                # guessing with it is counted as well
    assert (await client.get("/api/business", headers=_auth(mine))).status_code == 403
    # Somebody else's proof, or a made-up one, is the same as none.
    other = create_token(business_id=str(shop.bid), scope="owner-device", extra={"phone": "620", "device": "x"})
    for fake in (other, "nonsense", create_token(business_id=str(shop.bid), scope="owner")):
        await _owner_login(client, shop, pin="0000", device=fake)
    assert (await _owner_login(client, shop)).status_code == 429


async def test_slow_guessing_is_still_guessing(client, factory, shop):
    """Waiting a quarter of an hour used to wipe the count: 960 guesses a day."""
    for _ in range(2):
        await _owner_login(client, shop, pin="0000")
    async with factory() as s:
        await _tenant(s, shop.bid)
        await s.execute(text("update pin_attempts set last_failed_at = now() - interval '20 minutes'"))
        await s.commit()
    assert (await _owner_login(client, shop, pin="0000")).status_code == 429


async def test_a_number_without_a_cafe_is_told_to_wait_as_well(client, shop):
    stranger = f"62822{uuid.uuid4().int % 10**8:08d}"
    for _ in range(5):
        a = await _owner_login(client, shop, pin="0000")
        b = await client.post("/auth/login-pin", json={"phone": stranger, "pin": "0000"})
        assert (a.status_code, a.json()["detail"][:30]) == (b.status_code, b.json()["detail"][:30])


async def test_a_refusal_takes_the_same_time_for_every_number(client, shop, monkeypatch):
    monkeypatch.setattr(auth_api, "REFUSAL_FLOOR_SECONDS", 0.6)
    loop = asyncio.get_running_loop()
    for phone in (shop.phone, "6281100000001"):
        start = loop.time()
        await client.post("/auth/login-pin", json={"phone": phone, "pin": "0000"})
        assert loop.time() - start >= 0.6


async def test_wrong_pins_at_the_same_moment_do_not_stall_the_server(client, factory):
    """Each wrong PIN held one connection while waiting for a second one: ten at
    once used up the pool and the whole café stood still for thirty seconds."""
    from app.services import pin_guard

    bids = []
    async with factory() as s:
        for n in range(12):
            biz = Business(name=f"Kafe {n}", owner_phone=f"62833{uuid.uuid4().int % 10**8:08d}")
            s.add(biz)
            bids.append(biz)
        await s.commit()
    from app.core.db import tenant_session

    async def wrong(bid):
        async with tenant_session(bid) as s:
            await pin_guard.check(s, bid, "manager_pin", "asked_by:x")
            await asyncio.sleep(0.2)      # everybody has a connection by now
            await pin_guard.record_failure(bid, "manager_pin", "asked_by:x", path="t")

    try:
        await asyncio.wait_for(asyncio.gather(*(wrong(b.id) for b in bids)), timeout=15)
    finally:
        async with factory() as s:
            for b in bids:
                await s.delete(await s.get(Business, b.id))
            await s.commit()


# ── a session that is already open ───────────────────────────────────────────


async def test_a_switched_off_cashier_is_off_the_till_at_once(client, shop):
    owner = _auth((await _owner_login(client, shop)).json()["token"])
    till = _auth((await _till_login(client, shop)).json()["token"])
    assert (await client.get("/pos/items", headers=till)).status_code == 200
    await client.post(f"/auth/staff/{shop.sari}/deactivate", headers=owner)
    assert (await client.get("/pos/items", headers=till)).status_code == 401


async def test_a_new_pin_ends_the_till_session_of_the_old_one(client, shop):
    owner = _auth((await _owner_login(client, shop)).json()["token"])
    till = _auth((await _till_login(client, shop)).json()["token"])
    await client.post(f"/auth/staff/{shop.sari}/pin", headers=owner, json={"pin": "9090"})
    r = await client.get("/pos/items", headers=till)
    assert r.status_code == 401 and "Perangkat" not in r.json()["detail"]   # the tablet is still paired
    assert (await _till_login(client, shop, pin="9090")).status_code == 200


async def test_a_new_owner_pin_ends_every_other_dashboard(client, shop):
    stolen = _auth((await _owner_login(client, shop)).json()["token"])
    mine = _auth((await _owner_login(client, shop)).json()["token"])
    r = await client.post(f"/auth/staff/{shop.owner}/pin", headers=mine, json={"pin": "9191"})
    assert r.status_code == 200
    assert (await client.get("/api/business", headers=stolen)).status_code == 401
    # The page that made the change is handed its replacement and goes on.
    assert (await client.get("/api/business", headers=_auth(r.json()["token"]))).status_code == 200


async def test_a_session_from_before_this_version_keeps_working(client, shop):
    """Tablets keep an old token for hours after the server has moved on."""
    till = create_token(business_id=str(shop.bid), scope="pos", staff_id=str(shop.sari))
    dash = create_token(business_id=str(shop.bid), scope="owner")
    assert (await client.get("/pos/items", headers=_auth(till))).status_code == 200
    assert (await client.get("/api/business", headers=_auth(dash))).status_code == 200


# ── the owner on a new phone, while somebody is guessing (after the review) ──

HERE, THERE, CAFE = ({"x-real-ip": ip} for ip in ("8.8.8.8", "1.1.1.1", "9.9.9.9"))


@pytest.fixture(autouse=True)
def nobody_known():
    from app.services import pin_guard

    for memory in ("_home", "_strangers", "_stranger_guesses"):
        getattr(pin_guard, memory, {}).clear()


async def _login_from(client, place, phone, pin):
    return await client.post("/auth/login-pin", json={"phone": phone, "pin": pin}, headers=place)


async def test_pressing_during_the_wait_does_not_make_it_longer(client, factory, shop):
    stranger = f"62822{uuid.uuid4().int % 10**8:08d}"
    for phone in (shop.phone, stranger):
        said = [(await _login_from(client, {}, phone, "0000")).json()["detail"] for _ in range(12)]
        assert all("detik" in s for s in said[2:]), said          # still the first, short wait
    async with factory() as s:
        await _tenant(s, shop.bid)
        assert (await s.execute(text("select failures from pin_attempts"))).scalar_one() == 3
        await s.execute(text("update pin_attempts set locked_until = now() - interval '1 second'"))
        await s.commit()
    assert (await _owner_login(client, shop)).status_code == 200


async def test_the_longest_wait_is_fifteen_minutes(client, factory, shop):
    await _owner_login(client, shop, pin="0000")
    async with factory() as s:
        await _tenant(s, shop.bid)
        await s.execute(text("update pin_attempts set failures = 500"))
        await s.commit()
    r = await _owner_login(client, shop, pin="0000")
    assert r.status_code == 429 and "tunggu 15 menit" in r.json()["detail"]


async def test_the_owner_gets_in_on_a_new_phone_while_a_stranger_guesses(client, shop):
    for _ in range(4):
        await _login_from(client, HERE, shop.phone, "0000")
    assert (await _login_from(client, HERE, shop.phone, OWNER_PIN)).status_code == 429
    assert (await _login_from(client, THERE, shop.phone, OWNER_PIN)).status_code == 200


async def test_many_places_together_do_not_get_many_guesses(client, factory, shop):
    """A guesser with many addresses, against a café and against a number without one: the
    same answers. The owner, new phone and new place, still gets in; that stops only for
    somebody with some fifty addresses, and never for the owner's own phone or the café."""
    from app.services import pin_guard

    stranger = f"62822{uuid.uuid4().int % 10**8:08d}"
    mine = (await _login_from(client, THERE, shop.phone, OWNER_PIN)).json()
    pin_guard._home.clear()

    async def guessed(places):
        async with factory() as s:
            await _tenant(s, shop.bid)
            await s.execute(text(
                "insert into request_logs (business_id, channel, path, classified_intent, latency_ms, status)"
                " select :b, 'pos', 't', 'owner_login:phone:' || :p || '@' || n, 0, 'pin_failed' from unnest(cast(:n as text[])) n"
            ), {"b": shop.bid, "p": shop.phone, "n": places})
            await s.commit()
        for place in places:
            pin_guard._strangers.clear()        # no waiting in between
            pin_guard.count_stranger(stranger, place)

    async def answers(place):
        got = [await _login_from(client, place, phone, "0000") for phone in (shop.phone, stranger)]
        assert got[0].json() == got[1].json() and got[0].status_code == got[1].status_code
        return "full" if "tempat lain" in got[0].json()["detail"] else got[0].status_code

    here = pin_guard.network_of(HERE["x-real-ip"])
    await guessed([here] * 3 + [str(n) for n in range(pin_guard.STRANGERS_A_DAY - 4)])
    assert await answers(CAFE) == 401                      # the last one of the day
    assert await answers(HERE) == "full"
    assert (await _login_from(client, THERE, shop.phone, OWNER_PIN)).status_code == 200
    pin_guard._home.clear()

    await guessed([f"n{n}" for n in range(pin_guard.WITH_NEW_PLACES_A_DAY - pin_guard.STRANGERS_A_DAY)])
    assert await answers(THERE) == "full"
    r = await client.post("/auth/login-pin", json={"phone": shop.phone, "pin": OWNER_PIN, "device": mine["device"]}, headers=THERE)
    assert r.status_code == 200
    assert (await _login_from(client, CAFE, shop.phone, OWNER_PIN)).status_code == 429
    till = (await _till_login(client, shop)).json()["token"]
    assert (await client.get("/pos/items", headers={**_auth(till), **CAFE})).status_code == 200
    assert (await _login_from(client, CAFE, shop.phone, OWNER_PIN)).status_code == 200


async def _guessed_today(factory, shop, how_many):
    """So many wrong PINs, each from a place of its own."""
    async with factory() as s:
        await _tenant(s, shop.bid)
        await s.execute(text(
            "insert into request_logs (business_id, channel, path, classified_intent, latency_ms, status)"
            " select :b, 'pos', 't', 'owner_login:phone:' || :p || '@x' || n, 0, 'pin_failed' from generate_series(1, :n) n"
        ), {"b": shop.bid, "p": shop.phone, "n": how_many})
        await s.commit()


async def test_a_till_key_does_not_buy_guesses_at_the_owners_pin(client, factory, shop):
    """Every address became a place of the café after one ordinary till request, and those
    were outside the day's limit: 1,200 of 1,200 PINs were looked at."""
    till = _auth((await _till_login(client, shop)).json()["token"])
    await _guessed_today(factory, shop, 296)
    said = []
    for n in range(8):
        place = {"x-real-ip": f"8.8.7.{n + 1}"}
        assert (await client.get("/pos/items", headers={**till, **place})).status_code == 200
        said.append((await _login_from(client, place, shop.phone, "0000")).json()["detail"])
    assert ["tempat lain" in x for x in said] == [False] * 4 + [True] * 4, said


async def test_a_till_beside_the_owners_dashboard_does_not_lift_the_limit(client, factory, shop):
    """The owner opens the dashboard on the café's Wi-Fi, where the staff is too."""
    owner = _auth((await _owner_login(client, shop)).json()["token"])
    till = _auth((await _till_login(client, shop)).json()["token"])
    for key, path in ((till, "/pos/items"), (owner, "/api/business")):
        assert (await client.get(path, headers={**key, **CAFE})).status_code == 200
    await _guessed_today(factory, shop, 300)
    assert "tempat lain" in (await _login_from(client, CAFE, shop.phone, "0000")).json()["detail"]


async def test_the_owner_and_the_cafe_stay_in_when_the_guesses_are_used_up(client, factory, shop):
    login = (await _login_from(client, THERE, shop.phone, OWNER_PIN)).json()
    till = _auth((await _till_login(client, shop)).json()["token"])
    from app.services import pin_guard

    pin_guard._home.clear()                                              # the server was restarted
    await _guessed_today(factory, shop, 280)
    assert (await _login_from(client, CAFE, shop.phone, OWNER_PIN)).status_code == 429
    for new_address in (CAFE, {"x-real-ip": "9.9.8.1"}, {"x-real-ip": "9.9.8.2"}):      # the provider changes it
        await client.get("/pos/items", headers={**till, **new_address})
        assert (await _login_from(client, new_address, shop.phone, OWNER_PIN)).status_code == 200
    await _guessed_today(factory, shop, 100)
    assert (await _login_from(client, THERE, shop.phone, OWNER_PIN)).status_code == 429
    known = {"phone": shop.phone, "pin": OWNER_PIN, "device": login["device"]}
    assert (await client.post("/auth/login-pin", json=known, headers=THERE)).status_code == 200
    # At home abroad the dashboard is open on a laptop, and no till: a new phone gets in there.
    await client.get("/api/business", headers={**_auth(login["token"]), **THERE})
    assert (await _login_from(client, THERE, shop.phone, OWNER_PIN)).status_code == 200


def test_a_wait_is_never_said_shorter_than_it_is():
    """Said in whole minutes: 2 minutes and a second is 3, or the owner comes back too early."""
    from app.services.pin_guard import Cooldown

    for seconds, said in ((30, "30 detik"), (61, "2 menit"), (119, "2 menit"), (850, "15 menit")):
        until = datetime.now(timezone.utc) + timedelta(seconds=seconds)
        assert f"tunggu {said} " in auth_api._cooldown_message(Cooldown("owner_login", "x", until, 5)), seconds


def test_a_place_is_what_the_network_says_and_cannot_be_read_back():
    from app.services.pin_guard import network_of

    assert network_of("8.8.8.8") != network_of("8.8.4.4")
    assert network_of("2001:4860:4860::1") == network_of("2001:4860:4860:0:1:2:3:4") != network_of("2001:4860:4861::1")
    assert network_of("2001:4860:4860::1") == network_of("2001:4860:4860:ff::1")   # one customer may own all of these
    assert "8.8" not in network_of("8.8.8.8")
    assert [network_of(x) for x in (None, "", "127.0.0.1", "10.0.0.4", "100.64.0.7", "8.8.8.8, 1.1.1.1", "x")] == [None] * 7


async def test_one_pin_is_looked_at_while_another_is(factory, shop):
    """Two at the same moment: the second is sent away, it does not get its own guess."""
    from app.services import pin_guard

    async with factory() as a, factory() as b:
        await _tenant(a, shop.bid)
        await _tenant(b, shop.bid)
        assert await pin_guard.check(a, shop.bid, "owner_login", "phone:1") is None
        waiting = await pin_guard.check(b, shop.bid, "owner_login", "phone:1")
        assert waiting is not None and waiting.seconds <= 2 and waiting.failures == 0
        assert await pin_guard.check(b, shop.bid, "owner_login", "phone:2") is None     # somebody else does not wait
        await a.commit()
        assert await pin_guard.check(b, shop.bid, "owner_login", "phone:1") is None


async def test_the_right_pin_twice_at_once_is_not_called_wrong(factory, shop):
    """One cashier, two refunds: the second waits for the first, which keeps its turn
    until it is written. It read "Terlalu banyak PIN salah" with the right PIN."""
    from app.api.pos import _cooldown_message
    from app.services import pin_guard
    from app.services.orders import ManagerPinThrottled, verify_manager_pin

    asked = dict(business_id=shop.bid, acting_staff_id=shop.sari)
    async with factory() as a, factory() as b:
        await _tenant(a, shop.bid)
        await _tenant(b, shop.bid)
        await verify_manager_pin(a, OWNER_PIN, **asked)
        second = asyncio.ensure_future(verify_manager_pin(b, OWNER_PIN, **asked))
        await asyncio.sleep(1)
        await a.commit()
        assert (await second).id == shop.owner
        # And when the first takes really long, the words do not blame the PIN.
        with pytest.MonkeyPatch.context() as m:
            m.setattr(pin_guard, "PATIENCE", {"manager_pin": 2}, raising=False)
            with pytest.raises(ManagerPinThrottled) as refused:
                await verify_manager_pin(a, OWNER_PIN, **asked)
        assert _cooldown_message(refused.value.cooldown) == "PIN yang tadi masih dicek — coba sekali lagi"


async def test_one_number_registered_twice_at_once_is_one_cafe(factory, client):
    """A double tap on the last button, or a repeat after a lost answer: the second
    one read "Ada gangguan di server" while the café was there."""
    from app.core.security import create_registration_token

    for _ in range(3):
        phone = f"62965{uuid.uuid4().int % 10**9:09d}"
        body = {"registration_token": create_registration_token(phone), "business_name": "Kopi Dua Ketuk",
                "owner_name": "Bu Ratna", "owner_pin": OWNER_PIN}
        try:
            answers = await asyncio.gather(*(client.post("/auth/register", json=body) for _ in range(3)))
            assert sorted(r.status_code for r in answers) == [200, 409, 409], [r.text for r in answers]
            assert {r.json()["detail"] for r in answers if r.status_code == 409} == {
                "Nomor ini sudah punya usaha terdaftar — silakan masuk saja"}
            r = await client.post("/auth/login-pin", json={"phone": phone, "pin": OWNER_PIN})
            assert r.status_code == 200, r.text
        finally:
            async with factory() as s:
                for biz in (await s.execute(select(Business).where(Business.owner_phone == phone))).scalars().all():
                    await s.delete(biz)
                await s.commit()
