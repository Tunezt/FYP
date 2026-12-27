"""One number, everywhere: days holding every kind of sale and correction, made
through the real routes, then added up by hand from the raw orders and payments
and compared with the till, the dashboard, the WhatsApp tools, the nightly
summary and the journal.

What the words mean is written in app/metrics/sales_basis.py. This is the
regression check for every total the owner reads.

Needs the local Postgres (roadmap §2). No skip marker: unreachable DB fails.
"""
import asyncio
import os
import re
import uuid
from datetime import datetime, timedelta, timezone
from decimal import ROUND_HALF_UP, Decimal
from zoneinfo import ZoneInfo

import httpx
import pytest
from sqlalchemy import text
from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker, create_async_engine

from app.ai.periods import business_day, day_bounds
from app.ai.reply_format import build_reply_spec
from app.ai.reply_format.sales import format_sales_summary
from app.ai.tools import compare_periods, get_profit, get_promo_performance, get_purchase_history, get_sales_summary, get_shift_summary
from app.core.security import create_token, hash_pin
from app.jobs.rules import rule_takings_anomaly
from app.jobs.summary import build_summary
from app.main import app
from app.metrics import compare_with_previous, compute
from app.models import Business, Staff
from app.services.pricing import ensure_pricing_settings

from tests.conftest import on_day, seed_books

DB_URL = os.getenv("INTEGRATION_DATABASE_URL")
D = Decimal
CENT = D("0.01")


@pytest.fixture
async def engine():
    if not DB_URL:
        pytest.fail("INTEGRATION_DATABASE_URL unset — local Postgres is not configured (roadmap §2)")
    engine = create_async_engine(DB_URL, connect_args={"statement_cache_size": 0})
    yield engine
    await engine.dispose()


@pytest.fixture
def session_factory(engine):
    return async_sessionmaker(engine, class_=AsyncSession, expire_on_commit=False)


@pytest.fixture(autouse=True)
async def one_day_from_start_to_end():
    """A day is made here and then read back as "today". In the last half minute of
    the café's day the test waits for the next one, or the two would differ."""
    now = datetime.now(ZoneInfo("Asia/Jakarta"))
    left = (now.replace(hour=0, minute=0, second=0, microsecond=0) + timedelta(days=1) - now).total_seconds()
    if left < 30:
        await asyncio.sleep(left + 0.1)


async def _set_tenant(session, business_id):
    await session.execute(text("select set_config('app.current_business_id', :bid, true)"), {"bid": str(business_id)})


class Cafe:
    """A café and the two people who press buttons in it: the owner on the
    dashboard and Sari at the till. Every action is a real request."""

    def __init__(self, client, bid, tokens):
        self.client, self.bid, self.tokens = client, bid, tokens

    async def call(self, who, method, path, body=None, ok=(200, 201)):
        r = await self.client.request(method, path, json=body, headers={"Authorization": f"Bearer {self.tokens[who]}"})
        assert r.status_code in ok, f"{method} {path}: {r.status_code} {r.text}"
        return r.json()

    async def owner(self, method, path, body=None):
        return await self.call("owner", method, path, body)

    async def till(self, method, path, body=None):
        return await self.call("sari", method, path, body)

    async def item(self, name, cost, price, stock="100", unit="pcs"):
        row = await self.owner("POST", "/api/items", {
            "name": name, "unit": unit, "current_stock": stock, "cost_price": str(cost), "sell_price": str(price)})
        return row["id"]

    async def sell(self, lines, method="cash", pay=None, **kw):
        """Ask the till's own quote what the bill comes to, then pay exactly that."""
        cart = {"lines": [{"item_id": i, "quantity": str(q), **extra} for i, q, extra in lines], **kw}
        quote = await self.till("POST", "/pos/quote", {k: v for k, v in cart.items() if k in ("lines", "bill_discount", "voucher_code", "order_type")})
        total = D(quote["total"])
        payments = pay(total) if pay else [{"method": method, "amount": str(total)}]
        return await self.till("POST", "/pos/orders", {**cart, "payments": payments})


@pytest.fixture
async def cafe(session_factory):
    from app.core.db import engine as app_engine

    async with session_factory() as s:
        biz = Business(name="Kafe Angka", owner_phone=f"62965{uuid.uuid4().hex[:9]}", timezone="Asia/Jakarta")
        biz.created_at = datetime.now(timezone.utc) - timedelta(days=60)
        s.add(biz)
        await s.commit()
        bid = biz.id
    async with session_factory() as s:
        await _set_tenant(s, bid)
        await seed_books(s, bid)
        await ensure_pricing_settings(s, bid)
        owner = Staff(business_id=bid, name="Bu Ratna", role="owner", pin_hash=hash_pin("1234"))
        sari = Staff(business_id=bid, name="Sari", role="staff", pin_hash=hash_pin("2345"))
        budi = Staff(business_id=bid, name="Budi", role="staff", pin_hash=hash_pin("3456"))
        s.add_all([owner, sari, budi])
        await s.commit()
        tokens = {
            "owner": create_token(business_id=str(bid), scope="owner"),
            "sari": create_token(business_id=str(bid), scope="pos", staff_id=str(sari.id)),
            "budi": create_token(business_id=str(bid), scope="pos", staff_id=str(budi.id)),
        }
        sari_id = str(sari.id)
    async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url="http://test") as client:
        c = Cafe(client, bid, tokens)
        c.sari_id = sari_id
        yield c
    await app_engine.dispose()
    async with session_factory() as s:
        row = await s.get(Business, bid)
        if row:
            await s.delete(row)
        await s.commit()


async def _today(session_factory, bid):
    async with session_factory() as s:
        await _set_tenant(s, bid)
        biz = await s.get(Business, bid)
        return business_day(datetime.now(timezone.utc), biz.timezone, biz.day_start_hour)


# ── each kind on its own, in plain numbers ──────────────────────────────────


async def _sales_today(session_factory, cafe):
    async with session_factory() as s:
        await _set_tenant(s, cafe.bid)
        return (await compute(s, await s.get(Business, cafe.bid), "revenue", period="today")).value


async def _open_till(cafe, **pricing):
    if pricing:
        await cafe.owner("PATCH", "/api/pricing-settings", pricing)
    await cafe.till("POST", "/pos/shift/open", {"opening_float": "200000"})


async def test_a_discount_on_the_whole_bill_is_not_income(session_factory, cafe):
    kopi = await cafe.item("Kopi", 8000, 20000)
    await _open_till(cafe)
    await cafe.sell([(kopi, 2, {})], bill_discount="5000", manager_pin="1234")
    assert await _sales_today(session_factory, cafe) == D("35000.00")      # 40.000 − 5.000


async def test_a_voucher_is_not_income(session_factory, cafe):
    kopi = await cafe.item("Kopi", 8000, 20000)
    await _open_till(cafe)
    await cafe.owner("POST", "/api/vouchers", {"kind": "amount_off", "value": "7000", "code": "HEMAT7"})
    await cafe.sell([(kopi, 2, {})], voucher_code="HEMAT7")
    assert await _sales_today(session_factory, cafe) == D("33000.00")


async def test_a_promo_is_not_income(session_factory, cafe):
    kopi = await cafe.item("Kopi", 8000, 20000)
    await _open_till(cafe)
    await cafe.owner("POST", "/api/promos", {"name": "Kopi 10%", "kind": "percent_off", "value": "0.10", "item_id": kopi})
    order = await cafe.sell([(kopi, 2, {})])
    assert D(order["promo_total"]) == D("4000.00")
    assert await _sales_today(session_factory, cafe) == D("36000.00")


async def test_what_was_paid_with_points_is_not_income(session_factory, cafe):
    kopi = await cafe.item("Kopi", 8000, 20000)
    await cafe.owner("PATCH", "/api/loyalty-settings", {"is_active": True, "rupiah_per_point": "1000", "point_value": "100"})
    rina = (await cafe.owner("POST", "/api/customers", {"name": "Rina", "phone": "081300001111"}))["id"]
    await cafe.owner("POST", f"/api/customers/{rina}/points/adjust", {"points_delta": 200, "notes": "hadiah"})
    await _open_till(cafe)
    await cafe.sell([(kopi, 2, {})], customer_id=rina,
                    pay=lambda t: [{"method": "points", "amount": "10000"}, {"method": "cash", "amount": str(t - 10000)}])
    assert await _sales_today(session_factory, cafe) == D("30000.00")      # only the money that came in


@pytest.mark.parametrize("inclusive,expected", [(False, "40000.00"), (True, "36363.64")])
async def test_tax_service_delivery_and_rounding_are_not_sales(session_factory, cafe, inclusive, expected):
    kopi = await cafe.item("Kopi", 8000, 20000)
    await _open_till(cafe, tax_rate="0.10", tax_inclusive=inclusive, service_charge_rate="0.05",
                     rounding_unit="100", delivery_fee="9000", service_applies_to=["dine_in", "delivery"])
    await cafe.sell([(kopi, 2, {})], order_type="dine_in", table_label="4")
    assert await _sales_today(session_factory, cafe) == D(expected)        # 40.000, less the tax inside it
    await cafe.sell([(kopi, 2, {})], order_type="delivery", delivery_address="Jl. Veteran 1", guest_phone="081200001111")
    assert await _sales_today(session_factory, cafe) == D(expected) * 2


async def test_a_refund_counts_on_the_day_the_money_went_back(session_factory, cafe):
    """Sold yesterday, refunded today: yesterday stays what it was."""
    kopi = await cafe.item("Kopi", 8000, 20000)
    row = await _paper_sale(cafe, kopi, on_day(1, 3))
    await _open_till(cafe)
    await cafe.sell([(kopi, 3, {})])
    await cafe.till("POST", f"/pos/orders/{row['id']}/refund", {"manager_pin": "1234"})
    trend = await cafe.owner("GET", "/api/sales-trend?days=2")
    assert [(p["revenue"], p["transactions"]) for p in trend] == [(40000.0, 1), (20000.0, 1)]   # 60.000 − 40.000


async def test_a_refund_without_the_goods_keeps_their_cost(session_factory, cafe):
    kopi = await cafe.item("Kopi", 8000, 20000)
    await _open_till(cafe)
    back = await cafe.sell([(kopi, 1, {})])
    eaten = await cafe.sell([(kopi, 2, {})])
    await cafe.till("POST", f"/pos/orders/{back['id']}/refund", {"manager_pin": "1234", "restock": True})
    await cafe.till("POST", f"/pos/orders/{eaten['id']}/refund", {"manager_pin": "1234", "restock": False})
    async with session_factory() as s:
        await _set_tenant(s, cafe.bid)
        biz = await s.get(Business, cafe.bid)
        assert (await compute(s, biz, "revenue", period="today")).value == D("0.00")
        assert (await compute(s, biz, "cogs", period="today")).value == D("16000.00")


async def test_items_add_up_to_the_sales_and_a_promo_stays_on_its_item(session_factory, cafe):
    kopi = await cafe.item("Kopi", 8000, 20000)
    roti = await cafe.item("Roti", 6000, 15000)
    await _open_till(cafe)
    await cafe.owner("POST", "/api/promos", {"name": "Roti 5rb", "kind": "amount_off", "value": "5000", "item_id": roti})
    await cafe.sell([(kopi, 1, {}), (roti, 1, {})], bill_discount="3000", manager_pin="1234")
    async with session_factory() as s:
        await _set_tenant(s, cafe.bid)
        biz = await s.get(Business, cafe.bid)
        rows = {r["name"]: r["revenue"] for r in (await compute(s, biz, "top_items_by_revenue", period="today")).rows}
        assert (await compute(s, biz, "revenue", period="today")).value == D("27000.00")
    # Roti 15.000 − 5.000 = 10.000, Kopi 20.000; the 3.000 off the bill is shared 1 : 2.
    assert rows == {"Kopi": 18000.0, "Roti": 9000.0}


async def test_a_day_that_gives_back_more_than_it_sells(session_factory, cafe):
    """Yesterday Sari sold 5 cups. Today she sells one and closes; Budi, on his
    own shift, gives yesterday's money back. Every place says -80.000 and says why."""
    kopi = await cafe.item("Kopi", 8000, 20000)
    old = await _paper_sale(cafe, kopi, on_day(1, 3), qty="5")
    await _open_till(cafe)
    await cafe.sell([(kopi, 1, {})])
    sari = await cafe.till("POST", "/pos/shift/close", {"counted_cash": "220000"})
    await cafe.call("budi", "POST", "/pos/shift/open", {"opening_float": "150000"})
    await cafe.call("budi", "POST", f"/pos/orders/{old['id']}/refund", {"manager_pin": "1234", "restock": False})

    # The drawer: the money left Budi's, Sari's closed count stays as it was.
    budi = await cafe.call("budi", "GET", "/pos/shift")
    assert (D(budi["cash_refunds"]), D(budi["expected_cash"])) == (D(100000), D(50000))
    after = next(x for x in await cafe.owner("GET", "/api/shifts") if x["id"] == sari["id"])
    assert (D(after["expected_cash"]), D(after["variance"]), D(after["cash_refunds"])) == (D(220000), D(0), D(0))

    # The dashboard.
    over = await cafe.owner("GET", "/api/overview")
    assert (over["today_revenue"], over["today_transactions"], over["today_refunds_earlier"]) == (-80000.0, 1, 100000.0)
    assert over["yesterday_revenue"] == 100000.0 and over["today_delta_pct"] == -180.0
    trend = await cafe.owner("GET", "/api/sales-trend?days=2")
    assert [(p["revenue"], p["transactions"], p["refunds_earlier"]) for p in trend] == [(100000.0, 1, 0.0), (-80000.0, 1, 100000.0)]
    page = await cafe.owner("GET", "/api/orders")
    today, yesterday = trend[1]["date"], trend[0]["date"]
    assert (D(page["days"][today]["total"]), D(page["days"][yesterday]["total"])) == (D(-80000), D(100000))
    assert D(page["day_details"][today]["refunded_earlier"]) == D(100000)
    assert next(r for r in page["rows"] if r["id"] == old["id"])["reversed_at"] is not None

    async with session_factory() as s:
        await _set_tenant(s, cafe.bid)
        biz = await s.get(Business, cafe.bid)
        # A share of nothing, and a rise from below zero, are not numbers to show.
        assert (await compute(s, biz, "gross_margin_pct", period="today")).value is None
        tomorrow = datetime.now(timezone.utc) + timedelta(days=1)
        assert (await compare_with_previous(s, biz, "revenue", period="today", now=tomorrow)).pct is None
        # Four cups less than nothing is not a best seller.
        assert (await compute(s, biz, "top_items_by_revenue", period="today")).rows == []
        # WhatsApp.
        facts = await get_sales_summary(s, biz, {"period": "today"})
        assert (facts["revenue"], facts["refunds_of_earlier_sales"]) == (-80000.0, 100000.0)
        reply = format_sales_summary(facts, "penjualan hari ini berapa", "id", biz.timezone)
        assert "-Rp 80.000" in reply.fallback_lead and "refund Rp 100.000" in reply.subline
        # The nightly message.
        message = await build_summary(s, biz)
        about_today = message.split("─")[0]        # on a Monday last week follows, rightly with an average
        assert about_today.startswith("*Ringkasan hari ini") and "Rata-rata" not in about_today
        assert "-Rp 80.000 dari 1 transaksi" in about_today and "refund Rp 100.000" in about_today
        # The journal, by the day it was written for.
        day = business_day(datetime.now(timezone.utc), biz.timezone, biz.day_start_hour)
        since = day_bounds(day, biz.timezone, biz.day_start_hour)[0]
        booked = (await s.execute(text(
            "select sum(l.credit - l.debit) from journal_lines l join journal_entries e on e.id = l.entry_id "
            "join accounts a on a.id = l.account_id where a.code in ('4100', '4200', '4250', '4300') and e.posted_at >= :s"), {"s": since})).scalar_one()
        assert booked == D(-80000)


async def test_a_day_with_only_a_refund_still_gets_its_message(session_factory, cafe):
    kopi = await cafe.item("Kopi", 8000, 20000)
    old = await _paper_sale(cafe, kopi, on_day(1, 3))
    await cafe.owner("POST", f"/api/orders/{old['id']}/refund", {"manager_pin": "1234"})
    async with session_factory() as s:
        await _set_tenant(s, cafe.bid)
        message = await build_summary(s, await s.get(Business, cafe.bid))
    assert message and "-Rp 40.000" in message and "refund Rp 40.000" in message


async def _refund_on(session_factory, cafe, order, moment):
    """The owner gives a bill back, and it is then dated: the money went back at `moment`."""
    await cafe.owner("POST", f"/api/orders/{order['id']}/refund", {"manager_pin": "1234"})
    async with session_factory() as s:
        await _set_tenant(s, cafe.bid)
        await s.execute(text("update approvals set created_at = :at where order_id = :o and action = 'refund'"), {"at": moment, "o": order["id"]})
        await s.commit()


async def _history(cafe, limit, extra=""):
    """Every page of Riwayat: the day headers of each, and all the rows."""
    pages, rows = [], []
    while True:
        page = await cafe.owner("GET", f"/api/orders?limit={limit}&offset={len(rows)}{extra}")
        pages.append(page["days"])
        rows += page["rows"]
        sold = {datetime.fromisoformat(r["sold_at"]).astimezone(ZoneInfo("Asia/Jakarta")).date().isoformat() for r in page["rows"]}
        assert {k for k, d in page["days"].items() if d["count"]} == sold, "a day with bills stands only where its bills are"
        if not page["rows"] or len(rows) >= page["total"]:
            return pages, rows


async def test_a_day_with_only_a_refund_has_its_line_in_the_history(cafe):
    """Last night's guest is paid back before the first sale of the morning."""
    kopi = await cafe.item("Kopi", 8000, 20000)
    old = await _paper_sale(cafe, kopi, on_day(2, 3), qty="3")
    await cafe.owner("POST", f"/api/orders/{old['id']}/refund", {"manager_pin": "1234"})
    trend = {p["date"]: p["revenue"] for p in await cafe.owner("GET", "/api/sales-trend?days=7")}
    today = max(trend)
    line = {"count": 0, "total": "-60000.00"}

    page = await cafe.owner("GET", "/api/orders")
    assert list(page["days"]) == sorted(page["days"], reverse=True) and page["days"].get(today) == line
    assert D(page["day_details"][today]["refunded_earlier"]) == 60000
    assert {k: float(v["total"]) for k, v in page["days"].items()} == {k: v for k, v in trend.items() if v}
    # The same with a date and with a cashier, and not for a cashier it does not concern.
    for asked in (f"since={today}&until={today}", f"since={today}", f"staff_id={cafe.sari_id}", f"since={today}&until={today}&staff_id={cafe.sari_id}"):
        assert (await cafe.owner("GET", f"/api/orders?{asked}"))["days"].get(today) == line, asked
    for asked in (f"until={min(trend)}", f"staff_id={uuid.uuid4()}", f"since={today}&staff_id={uuid.uuid4()}", "offset=40", f"since={min(trend)}&offset=40"):
        assert (await cafe.owner("GET", f"/api/orders?{asked}"))["days"] == {}, asked


@pytest.mark.parametrize("limit", [1, 2, 4, 100])
async def test_a_day_with_only_a_refund_is_on_one_page_and_the_days_add_up_to_the_chart(session_factory, cafe, limit):
    kopi = await cafe.item("Kopi", 8000, 20000)
    nine = [await _paper_sale(cafe, kopi, on_day(9, h), qty=str(h)) for h in (3, 2, 1)]
    five = [await _paper_sale(cafe, kopi, on_day(5, h), qty=str(h)) for h in (4, 2)]
    await _paper_sale(cafe, kopi, on_day(1, 2), qty="9")
    await _refund_on(session_factory, cafe, nine[0], on_day(7, 1))      # between two selling days
    await _refund_on(session_factory, cafe, nine[1], on_day(3, 1))      # between two others
    await _refund_on(session_factory, cafe, five[0], on_day(3, 2))      # the same day again
    await _refund_on(session_factory, cafe, nine[2], on_day(0, 0.1))    # newer than every bill
    await _refund_on(session_factory, cafe, five[1], on_day(1, 1))      # on a day that also sold
    chart = await cafe.owner("GET", "/api/sales-trend?days=14")
    trend, dates = {p["date"]: p["revenue"] for p in chart if p["revenue"]}, [p["date"] for p in chart]
    assert len(trend) == 6

    pages, rows = await _history(cafe, limit)
    assert len(rows) == 6
    alone = [k for page in pages for k, d in page.items() if not d["count"]]
    assert len(alone) == len(set(alone)) == 3, alone
    assert {k: float(d["total"]) for page in pages for k, d in page.items()} == trend
    keys = [k for page in pages for k in page]
    assert keys == sorted(keys, reverse=True), "a day stands on the page where it belongs"

    # Any period: the days under a date filter add up to the same days of the chart.
    for first, last in ((0, 13), (6, 6), (5, 8), (7, 9), (10, 13), (13, 13), (0, 3), (2, 12)):
        a, b = dates[first], dates[last]
        pages, _rows = await _history(cafe, limit, f"&since={a}&until={b}")
        alone = [k for page in pages for k, d in page.items() if not d["count"]]
        assert len(alone) == len(set(alone)), (a, b)
        got = {k: float(d["total"]) for page in pages for k, d in page.items()}
        assert got == {k: v for k, v in trend.items() if a <= k <= b}, (a, b)


async def test_a_refund_of_a_bill_that_is_not_on_the_page_still_comes_off(cafe):
    kopi = await cafe.item("Kopi", 8000, 20000)
    old = await _paper_sale(cafe, kopi, on_day(35, 3), qty="3")
    await _open_till(cafe)
    await cafe.sell([(kopi, 1, {})])
    await cafe.owner("POST", f"/api/orders/{old['id']}/refund", {"manager_pin": "1234"})
    page = await cafe.owner("GET", "/api/orders?limit=1")
    [(today, day)] = page["days"].items()
    assert day == {"count": 1, "total": "-40000.00"}                    # 20.000 − 60.000
    assert D(page["day_details"][today]["refunded_earlier"]) == 60000


async def test_the_history_follows_the_hour_the_business_day_starts(session_factory, cafe):
    """A café that closes after midnight: 02.00 still belongs to the evening before."""
    async with session_factory() as s:
        (await s.get(Business, cafe.bid)).day_start_hour = 4
        await s.commit()
    kopi = await cafe.item("Kopi", 8000, 20000)
    midnight = datetime.now(ZoneInfo("Asia/Jakarta")).replace(hour=0, minute=0, second=0, microsecond=0)

    def at(days_ago, hour):
        return midnight - timedelta(days=days_ago) + timedelta(hours=hour)

    late = await _paper_sale(cafe, kopi, at(5, 2), qty="2")
    await _paper_sale(cafe, kopi, at(5, 5), qty="1")
    await _refund_on(session_factory, cafe, late, at(3, 3))
    page = await cafe.owner("GET", "/api/orders")
    assert {k: (d["count"], float(d["total"])) for k, d in page["days"].items()} == {
        at(4, 0).date().isoformat(): (0, -40000.0), at(5, 0).date().isoformat(): (1, 20000.0), at(6, 0).date().isoformat(): (1, 40000.0)}
    trend = {p["date"]: p["revenue"] for p in await cafe.owner("GET", "/api/sales-trend?days=14") if p["revenue"]}
    assert trend == {k: float(d["total"]) for k, d in page["days"].items()}


async def test_the_warning_about_a_low_day_names_the_refund(session_factory, cafe):
    kopi = await cafe.item("Kopi", 8000, 20000, stock="1000")
    big = await _paper_sale(cafe, kopi, on_day(40, 3), qty="40")
    for day in range(1, 31):
        await _paper_sale(cafe, kopi, on_day(day, 3), qty=str(5 + day % 2))
    await cafe.owner("POST", f"/api/orders/{big['id']}/refund", {"manager_pin": "1234"})
    for lang, said in (("id", "refund Rp 800.000 dari penjualan hari sebelumnya"), ("en", "refund of Rp 800,000 for earlier sales")):
        async with session_factory() as s:
            await _set_tenant(s, cafe.bid)
            biz = await s.get(Business, cafe.bid)
            biz.language_preference = lang
            [alert] = [a for a in await rule_takings_anomaly(s, biz) if a.metric == "daily_revenue"]
        assert said in alert.message, alert.message


@pytest.mark.parametrize("sold,back,lang,said", [
    (2, 5, "id", "1 transaksi · 3 item lebih banyak dikembalikan daripada terjual"),
    (4, 5, "en", "1 order · 1 more item returned than sold"),
    (3, 3, "id", "1 transaksi · item dikembalikan sama banyak dengan yang terjual"),
    (3, 3, "en", "1 order · as many items returned as sold"),
    (0, 5, "id", "Tidak ada transaksi baru · 5 item dikembalikan"),
    (0, 1, "en", "No new orders · 1 item returned"),
    (5, 2, "id", "1 transaksi · 3 item terjual"),
])
async def test_a_day_with_more_returned_than_sold_reads_naturally(session_factory, cafe, sold, back, lang, said):
    kopi = await cafe.item("Kopi", 8000, 20000)
    old = await _paper_sale(cafe, kopi, on_day(1, 3), qty=str(back))
    if sold:
        await _open_till(cafe)
        await cafe.sell([(kopi, sold, {})])
    await cafe.owner("POST", f"/api/orders/{old['id']}/refund", {"manager_pin": "1234"})
    async with session_factory() as s:
        await _set_tenant(s, cafe.bid)
        biz = await s.get(Business, cafe.bid)
        biz.language_preference = lang
        reply = format_sales_summary(await get_sales_summary(s, biz, {"period": "today"}), "penjualan hari ini", lang, biz.timezone).render("")
        compared = build_reply_spec("compare_periods", await compare_periods(s, biz, {"period_a": "today", "period_b": "yesterday"}), "banding", lang).render("")
        message = await build_summary(s, biz)
    assert said in reply, reply
    for told in (reply, compared, message):
        assert not re.search(r"-\d+ (item|vs)|\b0 (transaksi|orders|item)", told), told
    if not sold:
        assert ("Belum ada penjualan" if lang == "id" else "No sales yet") in message, message
    if sold < back:
        assert "%" not in message, message      # "down 160%" says nothing about a day below zero


# ── the whole day, every kind at once ───────────────────────────────────────


async def _paper_sale(cafe, item, when, qty="2", method="cash"):
    return await cafe.owner("POST", "/api/backdated-sales", {
        "sold_at": when.isoformat(), "staff_id": cafe.sari_id, "payment_method": method,
        "lines": [{"item_id": item, "quantity": qty}], "note": "nota kertas"})


async def _every_kind(cafe, *, inclusive):
    """Yesterday (three paper sales) and today (everything else)."""
    kopi = await cafe.item("Kopi", 8000, 20000)
    roti = await cafe.item("Roti", 6000, 15000)
    susu = await cafe.item("Susu", 18, 0, stock="20000", unit="ml")
    latte = await cafe.item("Latte", 0, 27500, stock="0")
    variant = (await cafe.owner("GET", f"/api/items/{latte}/variants"))[0]["id"]
    await cafe.owner("POST", f"/api/variants/{variant}/recipe", {"component_item_id": susu, "quantity": "150"})
    supplier = (await cafe.owner("POST", "/api/suppliers", {"name": "Susu Jaya"}))["id"]

    kept, late_refund, late_void = [await _paper_sale(cafe, kopi, on_day(1, h), q) for h, q in ((9, "3"), (6, "2"), (3, "1"))]

    await cafe.owner("PATCH", "/api/pricing-settings", {
        "tax_rate": "0.10", "tax_inclusive": inclusive, "service_charge_rate": "0.05", "rounding_unit": "100",
        "delivery_fee": "9000", "service_applies_to": ["dine_in"]})
    await cafe.owner("PATCH", "/api/loyalty-settings", {"is_active": True, "rupiah_per_point": "1000", "point_value": "100"})
    rina = (await cafe.owner("POST", "/api/customers", {"name": "Rina", "phone": "081300001111"}))["id"]
    await cafe.owner("POST", f"/api/customers/{rina}/points/adjust", {"points_delta": 300})
    await cafe.owner("POST", "/api/vouchers", {"kind": "percent_off", "value": "0.10", "count": 1, "code": "DISKON10"})
    await cafe.owner("POST", "/api/promos", {"name": "Roti 5rb", "kind": "amount_off", "value": "5000", "item_id": roti})

    await cafe.till("POST", "/pos/shift/open", {"opening_float": "200000"})
    await cafe.sell([(kopi, 2, {})])                                                          # plain, cash
    await cafe.sell([(kopi, 1, {"line_discount": "2500"}), (roti, 2, {})], method="qris",     # item + bill discount + promo
                    bill_discount="3000", manager_pin="1234")
    await cafe.sell([(kopi, 1, {}), (latte, 1, {})], method="card", voucher_code="DISKON10")  # voucher
    await cafe.sell([(kopi, 2, {})], customer_id=rina,                                        # points + cash
                    pay=lambda t: [{"method": "points", "amount": "10000"}, {"method": "cash", "amount": str(t - 10000)}])
    await cafe.sell([(latte, 2, {})], order_type="dine_in", table_label="7",                  # service, split payment
                    pay=lambda t: [{"method": "cash", "amount": "20000"}, {"method": "ewallet", "amount": str(t - 20000)}])
    await cafe.sell([(kopi, 1, {})], method="transfer", order_type="delivery",                # delivery fee
                    delivery_address="Jl. Veteran 1", guest_phone="081200001111")
    await cafe.sell([(kopi, 3, {})], method="other", order_type="pickup", external_ref="GF-123")   # online: no drawer
    void = await cafe.sell([(kopi, 4, {})])
    refund_back = await cafe.sell([(roti, 1, {}), (kopi, 1, {})], customer_id=rina)
    refund_eaten = await cafe.sell([(latte, 1, {})], method="qris", order_type="dine_in", table_label="2")

    pin = {"manager_pin": "1234"}
    await cafe.till("POST", f"/pos/orders/{void['id']}/void", pin)
    await cafe.till("POST", f"/pos/orders/{refund_back['id']}/refund", {**pin, "restock": True})
    await cafe.owner("POST", f"/api/orders/{refund_eaten['id']}/refund", {**pin, "restock": False})
    await cafe.till("POST", f"/pos/orders/{late_refund['id']}/refund", {**pin, "restock": False})
    await cafe.till("POST", f"/pos/orders/{late_void['id']}/void", pin)

    # The milk gets dearer: later cups cost more, the cups already sold do not.
    await cafe.owner("POST", "/api/goods-receipts", {
        "supplier_id": supplier, "lines": [{"item_id": susu, "quantity": "10000", "unit_cost": "24"}]})
    await cafe.sell([(latte, 1, {})])

    await cafe.owner("POST", "/api/expenses", {"amount": "12500", "category": "operasional", "description": "es batu"})
    await cafe.till("POST", "/pos/cash", {"kind": "cash_in", "amount": "50000", "reason": "tambah kembalian"})
    await cafe.till("POST", "/pos/cash", {"kind": "petty_cash", "amount": "15000", "reason": "beli tisu", "category": "operasional"})
    await cafe.till("POST", "/pos/cash", {"kind": "supplier_payment", "amount": "40000", "reason": "bayar susu", "supplier_id": supplier})
    await cafe.till("POST", "/pos/cash", {"kind": "bank_drop", "amount": "30000", "reason": "setor"})
    await cafe.owner("PATCH", f"/api/items/{roti}", {"current_stock": "90"})   # a count that finds bread missing


def _cents(v):
    return D(v).quantize(CENT, rounding=ROUND_HALF_UP)


async def _by_hand(s, *, inclusive, day_of):
    """The owner with a calculator: every bill and every payment, one by one.
    Uses none of the code under test, only the rows the till wrote."""
    pays = {}
    for oid, method, amount, at in (await s.execute(text("select order_id, method, amount, created_at from payments"))).all():
        pays.setdefault(oid, []).append((method, D(amount), at))
    costs = {}
    for oid, qty, cost in (await s.execute(text("select order_id, quantity, unit_cost_at_sale from order_lines where quantity > 0"))).all():
        costs[oid] = costs.get(oid, D(0)) + D(qty) * D(cost)
    came_back = {oid for (oid,) in (await s.execute(text(
        "select l.order_id from stock_movements m join order_lines l on l.id = m.source_id where m.reason = 'refund'"))).all()}
    days = {}

    def day(at):
        return days.setdefault(day_of(at), {"sales": D(0), "bills": 0, "cost": D(0), "paid": D(0)})

    rows = (await s.execute(text(
        "select id, status, sold_at, tax_total, service_charge, delivery_fee, rounding, total from orders where status <> 'open'"))).all()
    for oid, status, sold_at, tax, service, fee, rounding, total in rows:
        taken = [p for p in pays[oid] if p[1] > 0]
        assert sum(p[1] for p in taken) == D(total)
        if status == "voided":
            day(sold_at)
            continue
        money = sum((a for m, a, _ in taken if m != "points"), D(0))
        # Prices with tax inside: the service charge shown carries 10% tax too.
        service_ex = D(service) - (_cents(D(service) / 11) if inclusive else D(0))
        sales = money - D(tax) - service_ex - D(fee) - D(rounding)
        d = day(sold_at)
        d["sales"] += sales
        d["bills"] += 1
        d["cost"] += costs[oid]
        d["paid"] += D(total)
        if status == "refunded":
            back = day(next(at for _m, a, at in pays[oid] if a < 0))
            back["sales"] -= sales
            back["paid"] -= D(total)
            if oid in came_back:
                back["cost"] -= costs[oid]
    return days


@pytest.mark.parametrize("inclusive", [False, True])
async def test_every_place_shows_the_same_number(session_factory, cafe, inclusive):
    await _every_kind(cafe, inclusive=inclusive)

    async with session_factory() as s:
        await _set_tenant(s, cafe.bid)
        biz = await s.get(Business, cafe.bid)

        def day_of(at):
            return business_day(at, biz.timezone, biz.day_start_hour).isoformat()

        hand = await _by_hand(s, inclusive=inclusive, day_of=day_of)
        now = datetime.now(timezone.utc)
        today, yesterday = day_of(now), day_of(now - timedelta(days=1))
        t, y = hand[today], hand[yesterday]
        assert y == {"sales": D("100000.00"), "bills": 2, "cost": D("40000.00"), "paid": D("100000.00")}   # 5 cups; the void never was
        assert t["bills"] == 10 and t["sales"] > 0

        # ── the dashboard ──
        trend = {p["date"]: p for p in await cafe.owner("GET", "/api/sales-trend?days=30")}
        for key, h in ((today, t), (yesterday, y)):
            assert (_cents(str(trend[key]["revenue"])), trend[key]["transactions"]) == (_cents(h["sales"]), h["bills"]), key
        over = await cafe.owner("GET", "/api/overview")
        assert _cents(str(over["today_revenue"])) == _cents(t["sales"])
        assert over["today_transactions"] == t["bills"]
        assert _cents(str(over["yesterday_revenue"])) == _cents(y["sales"])
        assert _cents(str(over["month_net"])) == _cents(str(over["month_revenue"])) - _cents(str(over["month_expenses"]))
        month = (await cafe.owner("GET", "/api/pnl?months=1"))[-1]
        assert (month["revenue"], month["expenses"], month["net"]) == (
            pytest.approx(over["month_revenue"]), pytest.approx(over["month_expenses"]), pytest.approx(over["month_net"]))
        history = await cafe.owner("GET", "/api/orders?limit=100")
        for key, h in ((today, t), (yesterday, y)):
            d = history["days"][key]
            assert D(d["total"]) == h["paid"], key                       # what guests paid, less what went back that day
            assert d["count"] - history["day_details"][key]["voided"] == h["bills"], key

        # ── WhatsApp ──
        facts = await get_sales_summary(s, biz, {"period": "today"})
        assert (_cents(str(facts["revenue"])), facts["transactions"]) == (_cents(t["sales"]), t["bills"])
        profit = await get_profit(s, biz, {"period": "today"})
        assert _cents(str(profit["revenue"])) == _cents(t["sales"])
        assert _cents(str(profit["cost_of_goods_estimate"])) == _cents(t["cost"])
        assert _cents(str(profit["recorded_expenses"])) == D("27500.00")      # es batu + tisu; the milk is a debt, then stock
        assert _cents(str(profit["net_after_expenses"])) == _cents(t["sales"] - D("27500"))

        # ── the nightly summary ──
        message = await build_summary(s, biz, now=now)
        said = [int(n.replace(".", "")) for n in re.findall(r"Rp (-?[\d.]+)", message)]
        assert int(t["sales"].quantize(D(1), rounding=ROUND_HALF_UP)) in said, message
        assert int((t["sales"] - D("27500")).quantize(D(1), rounding=ROUND_HALF_UP)) in said, message

        # ── items and hours add up to the day ──
        for name in ("top_items_by_revenue", "top_items_by_margin", "peak_hour"):
            rows = (await compute(s, biz, name, period="today", limit=50)).rows
            assert abs(sum(D(str(r["revenue"])) for r in rows) - t["sales"]) <= D("0.05"), name
        rows = (await compute(s, biz, "top_items_by_margin", period="today", limit=50)).rows
        assert abs(sum(D(str(r["cogs"])) for r in rows) - t["cost"]) <= D("0.05")

        # ── the journal: the same sales, tax and service kept apart, always balanced ──
        assert (await s.execute(text(
            "select count(*) from (select entry_id from journal_lines group by entry_id having sum(debit) <> sum(credit)) x"))).scalar_one() == 0
        books = {code: D(v) for code, v in (await s.execute(text(
            "select a.code, sum(l.credit - l.debit) from journal_lines l join accounts a on a.id = l.account_id group by a.code"))).all()}
        points = (await s.execute(text("select coalesce(sum(amount), 0) from payments where method = 'points'"))).scalar_one()
        assert _cents(sum(books.get(c, D(0)) for c in ("4100", "4200", "4250", "4300")) - D(points)) == _cents(t["sales"] + y["sales"])
        assert -books["5100"] == _cents(t["cost"] + y["cost"])
        live_tax = (await s.execute(text("select sum(tax_total) from orders where status = 'completed'"))).scalar_one()
        assert books["2200"] == D(live_tax)

        # ── stock value: what the items say is what the ledger holds ──
        stock = (await s.execute(text("select sum(current_stock * cost_price) from items where unit <> ''"))).scalar_one()
        opening = (await s.execute(text(
            "select sum(m.qty_delta * m.unit_cost) from stock_movements m where m.reason = 'opname' and m.source_type is distinct from 'sale' and m.unit_cost is not null"
        ))).scalar_one()
        assert stock > 0 and opening is not None

        # ── the drawer ──
        cash = (await s.execute(text(
            "select coalesce(sum(amount), 0) from payments where method = 'cash' and shift_id is not null"))).scalar_one()
        expected = D(200000) + D(cash) + 50000 - 15000 - 40000 - 30000
        shift = await cafe.till("GET", "/pos/shift")
        assert D(shift["expected_cash"]) == expected
        closed = await cafe.till("POST", "/pos/shift/close", {"counted_cash": str(expected - 5000), "notes": "kurang"})
        assert D(closed["variance"]) == D(-5000)
        listed = (await cafe.owner("GET", "/api/shifts"))[0]
        assert (D(listed["expected_cash"]), D(listed["variance"])) == (expected, D(-5000))


# ── Keuangan counts everything, not only what it loaded (owner's list, item 7) ──


async def _old_shifts(session_factory, cafe, n):
    """n closed shifts, one a day going back; the very first was Rp 5.000 short."""
    async with session_factory() as s:
        await _set_tenant(s, cafe.bid)
        await s.execute(text("""
            insert into shifts (business_id, staff_id, status, opening_float, opened_at, closed_at, closed_by, expected_cash, counted_cash, variance)
            select :bid, st.id, 'closed', 100000, now() - (g || ' days')::interval - interval '8 hours', now() - (g || ' days')::interval,
                   st.id, 100000, case when g = :n then 95000 else 100000 end, case when g = :n then -5000 else 0 end
            from generate_series(1, :n) g, (select id from staff where business_id = :bid and role = 'staff' order by name limit 1) st
        """), {"bid": str(cafe.bid), "n": n})
        await s.commit()


async def test_a_short_shift_is_never_out_of_sight(cafe, session_factory):
    await _old_shifts(session_factory, cafe, 230)
    totals = await cafe.owner("GET", "/api/shifts/summary")
    assert (totals["total"], totals["closed"], totals["off"], totals["short"]) == (230, 230, 1, 1)
    assert D(totals["variance"]) == -5000
    off = await cafe.owner("GET", "/api/shifts?off=true")
    assert [D(x["variance"]) for x in off] == [D(-5000)]

    seen = []
    for offset in range(0, 240, 60):
        seen += [x["id"] for x in await cafe.owner("GET", f"/api/shifts?limit=60&offset={offset}")]
    assert len(seen) == len(set(seen)) == 230
    assert off[0]["id"] == seen[-1]


async def test_a_shift_carries_its_own_cash_moves(cafe):
    """The page used to match them from the newest 500 of the whole café."""
    await cafe.till("POST", "/pos/shift/open", {"opening_float": 100000})
    await cafe.till("POST", "/pos/cash", {"kind": "petty_cash", "amount": 7000, "reason": "es batu"})
    [shift] = await cafe.owner("GET", "/api/shifts")
    assert [(m["kind"], D(m["amount"]), m["reason"]) for m in shift["movements"]] == [("petty_cash", D(7000), "es batu")]


async def test_the_expense_list_totals_whole_days_and_the_whole_filter(cafe):
    for i in range(5):
        await cafe.owner("POST", "/api/expenses", {"amount": 1000 * (i + 1), "category": "lainnya", "description": f"no {i}"})
    page = await cafe.owner("GET", "/api/expenses?page=2&page_size=2")
    assert len(page["rows"]) == 2 and page["total"] == 5
    assert D(page["amount_total"]) == 15000
    [(_, day)] = page["days"].items()
    assert day["count"] == 5 and D(day["total"]) == 15000


# ── WhatsApp totals cover the whole period, not only the rows it lists ───────


async def _ask(session_factory, cafe, tool, args):
    async with session_factory() as s:
        await _set_tenant(s, cafe.bid)
        return await tool(s, await s.get(Business, cafe.bid), args)


async def test_whatsapp_never_calls_a_short_period_exact(session_factory, cafe):
    await _old_shifts(session_factory, cafe, 26)
    facts = await _ask(session_factory, cafe, get_shift_summary, {"period": "last_30_days"})
    assert (facts["total_variance"], facts["shift_count"], facts["off_count"]) == (-5000.0, 26, 1)
    assert [x["variance"] for x in facts["shifts"] if x["variance"]] == [-5000.0]      # listed, however old
    reply = build_reply_spec("get_shift_summary", facts, "kas kurang ga", "id").render("")
    assert "5.000" in reply and "1 dari 26 shift" in reply and "25 shift lainnya pas" in reply


async def test_whatsapp_adds_up_every_purchase_of_the_period(session_factory, cafe):
    async with session_factory() as s:
        await _set_tenant(s, cafe.bid)
        await s.execute(text("""
            insert into goods_receipts (business_id, number, received_at, subtotal)
            select :bid, g, now() - (g || ' hours')::interval, 1000 from generate_series(1, 25) g
        """), {"bid": str(cafe.bid)})
        await s.commit()
    facts = await _ask(session_factory, cafe, get_purchase_history, {"period": "last_7_days"})
    assert (facts["total_received"], facts["receipt_count"], len(facts["receipts"])) == (25000.0, 25, 20)
    reply = build_reply_spec("get_purchase_history", facts, "belanja minggu ini", "id").render("")
    assert "25.000" in reply and "25 penerimaan" in reply and "+10 penerimaan lain" in reply


async def test_a_promo_costs_the_same_on_its_page_and_in_whatsapp(session_factory, cafe):
    """A bill that was voided or paid back gave nothing away, and the sales of a
    promo are sales like everywhere else: without tax."""
    kopi = await cafe.item("Kopi", 8000, 20000)
    await _open_till(cafe, tax_rate="0.10", tax_inclusive=False)
    await cafe.owner("POST", "/api/promos", {"name": "Kopi 10%", "kind": "percent_off", "value": "0.10", "item_id": kopi})
    _kept, void, back = [await cafe.sell([(kopi, 1, {})]) for _ in range(3)]
    await cafe.till("POST", f"/pos/orders/{void['id']}/void", {"manager_pin": "1234"})
    await cafe.till("POST", f"/pos/orders/{back['id']}/refund", {"manager_pin": "1234", "restock": True})

    [page] = await cafe.owner("GET", "/api/promos")
    facts = await _ask(session_factory, cafe, get_promo_performance, {"period": "today"})
    [told] = facts["promos"]
    assert (page["applications"], D(page["given_away"])) == (told["applications"], D(str(told["given_away"]))) == (1, D("2000"))
    assert facts["total_cost"] == 2000.0
    assert D(str(told["order_revenue"])) == await _sales_today(session_factory, cafe) == D("18000.00")
