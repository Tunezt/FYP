"""WhatsApp is down: who hears it, what the owner can still do, and what the night keeps
(siap-wa). The gateway is a small fake behind httpx; the database is the local one."""
import json
import uuid
from datetime import datetime, timedelta, timezone
from decimal import Decimal
from unittest.mock import AsyncMock, patch

import httpx
import pytest
from httpx import ASGITransport
from sqlalchemy import select, text
from sqlalchemy.ext.asyncio import async_sessionmaker, create_async_engine

from app.core.config import get_settings
from app.core.security import create_token, hash_pin
from app.jobs import nightly
from app.main import app
from app.models import Alert, Business, Item, Staff
from app.reset_owner_pin import reset_owner_pin
from app.services.orders import OrderLineSpec, PaymentSpec, create_order
from app.services.catalog import ensure_default_variant
from app.services.pricing import ensure_pricing_settings
from app.services.stock import open_item_stock
from app.whatsapp import watch
from tests.conftest import seed_books

D = Decimal
PUSH = "https://push.example.test/a-secret-topic"
RealClient = httpx.AsyncClient


class Gateway:
    """Answers like gateway/index.mjs; `old` answers like the one before siap-wa-1."""

    def __init__(self):
        self.state, self.old, self.dead = "connected", False, False
        self.since = "2026-12-27T10:00:00.000Z"
        self.sent: list[str] = []
        self.pushed: list[tuple[str, str]] = []
        self.asked: list[str] = []
        self.pair = (200, {"state": "needs_link", "pairing_code": "ABCD-1234", "pairing_code_at": "2026-12-27T10:00:00.000Z"})

    def __call__(self, request: httpx.Request) -> httpx.Response:
        if str(request.url) == PUSH:
            self.pushed.append((request.headers["Priority"], request.content.decode()))
            return httpx.Response(200)
        if request.url.host == "push.example.test":
            return httpx.Response(404)
        self.asked.append(f"{request.method} {request.url.path}")
        if self.dead:
            raise httpx.ConnectError("no route", request=request)
        path, up = request.url.path, self.state == "connected"
        if path == "/health":
            return httpx.Response(200, json={"ok": True, "connected": up})
        if self.old and path != "/send":
            return httpx.Response(404, json={"error": "not found"})
        assert request.headers["Authorization"] == "Bearer gw-test-token-0123456789"
        if path == "/status":
            return httpx.Response(200, json={"connected": up, "state": self.state, "since": self.since,
                                             "last_connected_at": None, "last_code": 401, "attempts": 0,
                                             "pairing_code": None, "pairing_code_at": None, "waiting": 0})
        if path == "/pair":
            return httpx.Response(self.pair[0], json=self.pair[1])
        if not up:
            return httpx.Response(503, json={"error": "whatsapp not connected"})
        self.sent.append(json.loads(request.content)["text"])
        return httpx.Response(200, json={"id": "x"})


@pytest.fixture
def gateway(monkeypatch):
    gw = Gateway()
    monkeypatch.setattr(httpx, "AsyncClient", lambda **kw: RealClient(**{"transport": httpx.MockTransport(gw), **kw}))
    settings = get_settings()
    for name, value in (("whatsapp_provider", "gateway"), ("whatsapp_gateway_url", "https://gateway.example.test"),
                        ("whatsapp_gateway_token", "gw-test-token-0123456789"), ("owner_push_url", PUSH)):
        monkeypatch.setattr(settings, name, value)
    monkeypatch.setattr(watch, "_seen", None)
    monkeypatch.setattr(watch, "_down_since", None)
    monkeypatch.setattr(watch, "KEEP", 0)
    yield gw
    watch._seen = None


# ── what the dashboard is told ───────────────────────────────────────────────


async def test_the_states_the_dashboard_can_hear(gateway, monkeypatch):
    gateway.state = "needs_link"
    now = await watch.status()
    assert now["state"] == "needs_link" and now["since"].startswith("2026-12-27")
    gateway.state, gateway.since = "reconnecting", "2026-12-27T11:00:00.000Z"
    assert (await watch.status())["since"].startswith("2026-12-27T10:00")  # down since the first drop
    gateway.old = True                                  # the page must also work with the gateway of today
    assert (await watch.status())["state"] == "down"
    gateway.state = "connected"
    assert (await watch.status())["state"] == "connected"
    gateway.dead = True
    assert (await watch.status())["state"] == "down"
    monkeypatch.setattr(get_settings(), "whatsapp_provider", "cloud")
    assert (await watch.status())["state"] == "off"     # not set up: nothing to warn about


async def test_many_pages_ask_the_gateway_once(gateway, monkeypatch):
    import asyncio

    monkeypatch.setattr(watch, "KEEP", 20)
    await asyncio.gather(*(watch.status() for _ in range(10)))
    assert gateway.asked == ["GET /status"]


async def test_the_owner_hears_it_once_outside_whatsapp_and_when_it_is_back(gateway):
    w, t = watch.Watcher(), datetime(2026, 12, 27, 1, tzinfo=timezone.utc)
    gateway.state = "reconnecting"
    for minutes in (0, 5, 10):
        await w.look(t + timedelta(minutes=minutes))
    assert gateway.pushed == []                         # a short drop repairs itself
    for minutes in (15, 20, 600):
        await w.look(t + timedelta(minutes=minutes))
    assert len(gateway.pushed) == 1 and gateway.pushed[0][0] == "high" and "dasbor" in gateway.pushed[0][1]
    await w.look(t + timedelta(hours=25))
    assert len(gateway.pushed) == 2                     # still down a day later: said again
    gateway.state = "connected"
    await w.look(t + timedelta(hours=26))
    await w.look(t + timedelta(hours=27))
    assert [p[1] for p in gateway.pushed[2:]] == ["Asisten WhatsApp sudah tersambung lagi."]


async def test_a_logout_is_told_sooner_and_a_failed_push_is_tried_again(gateway, monkeypatch):
    w, t = watch.Watcher(), datetime(2026, 12, 27, 1, tzinfo=timezone.utc)
    gateway.state = "needs_link"
    await w.look(t)
    monkeypatch.setattr(get_settings(), "owner_push_url", "https://push.example.test/wrong")
    await w.look(t + timedelta(minutes=5))
    assert gateway.pushed == [] and w.told_at is None
    monkeypatch.setattr(get_settings(), "owner_push_url", PUSH)
    await w.look(t + timedelta(minutes=10))
    assert "perlu disambungkan lagi" in gateway.pushed[0][1]


# ── the owner's routes ───────────────────────────────────────────────────────


@pytest.fixture
async def session_factory():
    engine = create_async_engine(get_settings().database_url, connect_args={"statement_cache_size": 0})
    yield async_sessionmaker(engine, expire_on_commit=False)
    await engine.dispose()


async def _tenant(s, bid):
    await s.execute(text("select set_config('app.current_business_id', :b, true)"), {"b": str(bid)})


@pytest.fixture
async def cafe(session_factory):
    """A cafe in Banjarmasin (WITA), day starting at midnight, with an owner and one drink."""
    async with session_factory() as s:
        biz = Business(name="Kopi WITA", owner_phone=f"62896{uuid.uuid4().int % 10**8:08d}", timezone="Asia/Makassar")
        s.add(biz)
        await s.commit()
    async with session_factory() as s:
        await _tenant(s, biz.id)
        await seed_books(s, biz.id)
        await ensure_pricing_settings(s, biz.id)
        kopi = Item(business_id=biz.id, name="Kopi", unit="cup", current_stock=D(500), cost_price=D(8000), sell_price=D(20000))
        sari = Staff(business_id=biz.id, name="Sari", pin_hash=hash_pin("2345"))
        s.add_all([kopi, sari, Staff(business_id=biz.id, name="Bu Rina", role="owner", phone=biz.owner_phone, pin_hash=hash_pin("1234"))])
        await s.flush()
        await open_item_stock(s, kopi, unit_cost=kopi.cost_price)
        await ensure_default_variant(s, kopi)
        for hours in (3, 5):  # 21:00 and 19:00 in Banjarmasin on the 26th
            await create_order(s, business_id=biz.id, staff_id=sari.id, lines=[OrderLineSpec(item_id=kopi.id, quantity=D(1))],
                               payments=[PaymentSpec(method="cash", amount=D(20000))], sold_at=NIGHT - timedelta(hours=hours, minutes=30))
        await s.commit()
    yield biz
    async with session_factory() as s:
        await _tenant(s, biz.id)
        await s.execute(text("delete from request_logs where business_id = :b"), {"b": str(biz.id)})
        await s.delete(await s.get(Business, biz.id))
        await s.commit()


NIGHT = datetime(2026, 12, 26, 16, 30, tzinfo=timezone.utc)  # the job: 23:30 WIB = 00:30 WITA on the 27th


@pytest.fixture
async def web(gateway):
    async with RealClient(transport=ASGITransport(app=app), base_url="http://test") as client:
        yield client


async def test_the_dashboard_asks_and_gets_a_code(web, gateway, cafe, monkeypatch):
    monkeypatch.setattr(get_settings(), "whatsapp_link_business_ids", str(cafe.id))  # siap-wa2: only a named cafe
    me = {"Authorization": f"Bearer {create_token(business_id=str(cafe.id), scope='owner')}"}
    assert (await web.get("/api/whatsapp/status")).status_code == 401
    gateway.state = "needs_link"
    r = await web.get("/api/whatsapp/status", headers=me)
    assert r.status_code == 200 and r.json()["state"] == "needs_link"
    r = await web.post("/api/whatsapp/pair", headers=me, json={})
    assert r.status_code == 200 and r.json()["pairing_code"] == "ABCD-1234"
    for answer, code, words in (
        ((409, {"error": "still_linked"}), 409, "sedang dicoba lagi"),
        ((504, {"state": "needs_link", "pairing_code": None}), 503, "belum keluar"),
        ((404, {"error": "not found"}), 503, "belum menjawab"),
    ):
        gateway.pair = answer
        r = await web.post("/api/whatsapp/pair", headers=me, json={})
        assert r.status_code == code and words in r.json()["detail"]
    gateway.pair, gateway.state = (409, {"error": "connected"}), "connected"
    r = await web.post("/api/whatsapp/pair", headers=me, json={})
    assert r.status_code == 200 and r.json()["state"] == "connected"
    gateway.dead = True
    assert (await web.post("/api/whatsapp/pair", headers=me, json={})).status_code == 503


async def test_a_silent_gateway_holds_no_connection_of_the_till(web, gateway, cafe, monkeypatch):
    from app.core.db import engine

    held = []

    async def slow():
        held.append(engine.pool.checkedout())
        return {"state": "down", **watch._NOTHING}

    monkeypatch.setattr(watch, "_ask", slow)
    me = {"Authorization": f"Bearer {create_token(business_id=str(cafe.id), scope='owner')}"}
    before = engine.pool.checkedout()
    assert (await web.get("/api/whatsapp/status", headers=me)).json()["state"] == "down"
    assert held == [before]


def test_the_settings_never_print_a_secret():
    """A test or a traceback that shows the settings wrote the AI key into a log file."""
    s = get_settings()
    assert s.jwt_secret not in repr(s) and s.jwt_secret not in str(s) and s.jwt_secret not in f"{s!r}"


async def test_whatsapp_down_does_not_lock_the_owner_out(web, gateway, cafe):
    gateway.state = "reconnecting"
    r = await web.post("/auth/request-otp", json={"phone": cafe.owner_phone})
    assert r.status_code == 503 and "PIN pemilik" in r.json()["detail"]
    r = await web.post("/auth/login-pin", json={"phone": cafe.owner_phone, "pin": "1234"})
    assert r.status_code == 200 and r.json()["token"]


@pytest.mark.parametrize("state", ["connected", "reconnecting", "needs_link"])
async def test_asking_for_a_code_never_says_which_number_has_a_cafe(web, gateway, cafe, session_factory, state):
    """Also while WhatsApp is down: the refusal comes before the number is looked at."""
    gateway.state = state
    stranger = "62899" + uuid.uuid4().hex.translate(str.maketrans("abcdef", "123456"))[:8]
    known, unknown = [await web.post("/auth/request-otp", json={"phone": p}) for p in (cafe.owner_phone, stranger)]
    assert known.status_code == unknown.status_code == (200 if state == "connected" else 503)
    assert known.json() == unknown.json()
    async with session_factory() as s:
        await s.execute(text("delete from login_otps where phone in (:a, :b)"), {"a": cafe.owner_phone, "b": stranger})
        await s.commit()


async def test_a_forgotten_owner_pin_has_a_way_back(web, cafe):
    for _ in range(3):
        waits = await web.post("/auth/login-pin", json={"phone": cafe.owner_phone, "pin": "9999"})
    assert waits.status_code == 429
    assert await reset_owner_pin("0" + cafe.owner_phone[2:], "8642") == "Kopi WITA"
    r = await web.post("/auth/login-pin", json={"phone": cafe.owner_phone, "pin": "8642"})
    assert r.status_code == 200
    assert (await web.post("/auth/login-pin", json={"phone": cafe.owner_phone, "pin": "1234"})).status_code == 401


# ── the night ────────────────────────────────────────────────────────────────


@pytest.fixture
def one_alert(monkeypatch):
    """The night finds one thing; which rule found it does not matter here."""

    async def found(session, business, now=None):
        row = Alert(business_id=business.id, type="margin_drop", severity="high", message="Margin turun",
                    rule_key=f"margin_drop:{uuid.uuid4()}", created_at=now)
        session.add(row)
        await session.flush()
        return [row]

    monkeypatch.setattr(nightly, "run_rules", found)


async def _alerts(session_factory, bid):
    async with session_factory() as s:
        await _tenant(s, bid)
        return [(a.message, a.is_sent) for a in (await s.execute(select(Alert).where(Alert.type == "margin_drop"))).scalars()]


async def test_the_night_keeps_what_it_found_when_whatsapp_is_down(gateway, cafe, session_factory, one_alert, monkeypatch):
    monkeypatch.setattr(nightly.asyncio, "sleep", AsyncMock())
    gateway.state = "needs_link"
    assert await nightly.process_business(cafe, NIGHT) == 0
    assert await _alerts(session_factory, cafe.id) == [("Margin turun", False)]
    gateway.state = "connected"                          # the next night it goes out
    with patch.object(nightly, "run_rules", AsyncMock(return_value=[])):
        assert await nightly.process_business(cafe, NIGHT) >= 1
    assert await _alerts(session_factory, cafe.id) == [("Margin turun", True)]


async def test_the_night_waits_for_a_gateway_that_is_just_reconnecting(gateway, cafe, session_factory, one_alert, monkeypatch):
    async def back(_seconds):
        gateway.state = "connected"

    monkeypatch.setattr(nightly.asyncio, "sleep", back)
    gateway.state = "reconnecting"
    assert await nightly.process_business(cafe, NIGHT) >= 1
    assert sum("Margin turun" in m for m in gateway.sent) == 1


async def test_the_summary_of_a_wita_cafe_is_about_the_day_that_ended(gateway, cafe, one_alert):
    """The job runs at 23:30 WIB, half past midnight in Banjarmasin: it used to find an empty day."""
    await nightly.process_business(cafe, NIGHT)
    summary = [m for m in gateway.sent if "Ringkasan hari ini" in m]
    assert len(summary) == 1 and "Sabtu 26 Des" in summary[0] and "2 transaksi" in summary[0]


@pytest.mark.parametrize(("zone", "starts", "now", "speaks_about"), [
    ("Asia/Jakarta", 0, "26 16:30:00", "26 16:30:00"),    # 23:30: the day still runs
    ("Asia/Makassar", 0, "26 16:30:00", "26 15:59:59"),   # 00:30: it began 30 minutes ago
    ("Asia/Jayapura", 0, "26 16:30:00", "26 14:59:59"),   # 01:30
    ("Asia/Makassar", 4, "26 16:30:00", "26 16:30:00"),   # 00:30 belongs to the day that began at 04:00
    # siap-wa2: a late job (07:30) used to speak about the morning that had just begun
    ("Asia/Jakarta", 0, "27 00:30:00", "26 16:59:59"),
    ("Asia/Makassar", 0, "27 00:30:00", "26 15:59:59"),
    ("Asia/Makassar", 4, "27 00:30:00", "26 19:59:59"),
    ("Asia/Jakarta", 0, "26 13:00:00", "26 13:00:00"),    # four hours left is nearly over
    ("Asia/Jakarta", 0, "26 12:59:59", "25 16:59:59"),    # a second more is not
])
def test_which_day_the_night_speaks_about(zone, starts, now, speaks_about):
    at = lambda s: datetime.strptime(f"2026-12-{s} +0000", "%Y-%m-%d %H:%M:%S %z")  # noqa: E731
    biz = Business(name="x", owner_phone="1", timezone=zone, day_start_hour=starts)
    assert nightly.moment_of(biz, at(now)) == at(speaks_about)
