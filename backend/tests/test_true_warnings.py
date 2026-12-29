"""A stock warning is true, comes in time and says the same number as the stock page (siap-bahan-rapi).

The last points from the check of the ingredient warnings: a trial sale before the
opening, "kiriman biasa 7 hari" in a cafe without deliveries, figures of days ago in a
warning that is still open, an ingredient that has a recipe of its own, and the
warnings that change with the sale.

Needs the local Postgres (roadmap §2). No skip marker.
"""
from datetime import datetime, timedelta, timezone
from decimal import Decimal
from types import SimpleNamespace
from unittest.mock import AsyncMock, patch

import pytest
from sqlalchemy import select

from app.ai.reply_format import build_reply_spec
from app.ai.tools import get_low_stock, get_stock
from app.api.dashboard import alerts as alerts_page
from app.api.dashboard import inventory
from app.jobs.delivery import deliver_unsent
from app.jobs.nightly import nightly_pass
from app.jobs.rules import rule_stockout_risk
from app.models import Alert, Business, Item
from app.services import velocity
from app.services.catalog import ensure_default_variant, set_recipe_line
from app.services.orders import void_order
from app.services.receiving import GrLineSpec, receive_goods
from app.services.sales import record_sale
from app.services.stock import add_stock
from app.services.velocity import _fmt_num, compute_item_velocity, pace_before, stock_text
from tests.test_ingredient_warnings import _sell, _used, _warnings, resto  # noqa: F401 (fixture)
from tests.test_recipes import _set_tenant, cafe, engine, session_factory  # noqa: F401 (fixtures)

D = Decimal


async def _page(s, c, name):
    return {i.name: i for i in await inventory(SimpleNamespace(session=s, business_id=c["bid"]))}[name]


async def _delivered(s, c, item, days_ago, quantity=1):
    await receive_goods(s, c["bid"], lines=[GrLineSpec(item_id=c[item], quantity=D(quantity), unit_cost=D(1000))],
                        received_at=datetime.now(timezone.utc) - timedelta(days=days_ago))


# ── the days of a new cafe ───────────────────────────────────────────────────


@pytest.mark.parametrize("trial", [14.8, 15.5, 16.9])
async def test_a_plate_sold_to_try_the_till_does_not_open_the_cafe(session_factory, resto, trial):
    c = resto
    async with session_factory() as s:
        await _set_tenant(s, c["bid"])
        await _sell(s, c, days_ago=trial)
        await _sell(s, c, quantity=30)                                   # the opening day: 3,9 kg used, 1,97 left
        assert await _used(s, c["ikan"], D("3.900"), days=1)
        assert (await compute_item_velocity(s, await s.get(Item, c["ikan"]))).days_remaining == D("0.5")
        [alert] = await _warnings(s)
        assert (alert.related_item_id, alert.severity) == (c["ikan"], "high")
        await s.rollback()


async def test_a_cancelled_first_sale_does_not_open_the_cafe(session_factory, resto):
    c = resto
    async with session_factory() as s:
        await _set_tenant(s, c["bid"])
        gone = await _sell(s, c, quantity=2, days_ago=9)
        await void_order(s, business_id=c["bid"], order_id=gone, staff_id=c["staff"], manager_pin="1234")
        await _sell(s, c, quantity=10, days_ago=0.2)
        assert await _used(s, c["ikan"], D("1.300"), days=1)
        await s.rollback()


# ── how long deliveries usually take ─────────────────────────────────────────


async def test_nobody_says_how_long_deliveries_take_before_there_were_two(session_factory, resto):
    c = resto
    async with session_factory() as s:
        await _set_tenant(s, c["bid"])
        biz = await s.get(Business, c["bid"])
        (await s.get(Item, c["ikan"])).current_stock = D("7.8")
        await _sell(s, c, quantity=10)                                   # 1,3 a day, 6,5 kg left: five days
        [alert] = await nightly_pass(s, biz)
        assert (alert.type, alert.severity) == ("stockout_risk", "medium")           # still warned, at seven days
        assert alert.message == "Ikan Haruan: sisa ±5 hari (6,5 kg, pakai 1,3/hari). Siapkan pesanan ulang."
        fish = await _page(s, c, "Ikan Haruan")
        assert (fish.days_remaining, fish.delivery_days, fish.delivery_known) == (5.0, 7, False)
        # Nor does the name of the warning, on the page and in the message.
        ctx = SimpleNamespace(session=s, business_id=c["bid"])
        assert [a.type for a in await alerts_page(ctx, limit=50, since=None, until=None, severity=None)] == ["low_stock"]
        with patch("app.jobs.delivery.send_template", AsyncMock()) as send:
            assert await deliver_unsent(s, biz) == 1
        assert send.call_args.args[2][0] == "stok menipis"
        for ask, facts in (("get_low_stock", await get_low_stock(s, biz, {})), ("get_stock", await get_stock(s, biz, {"item_name": "Ikan Haruan"}))):
            assert "kiriman" not in build_reply_spec(ask, facts, "stok ikan?", "id").render("")
        biz.language_preference = "en"
        [english] = [f for f in await rule_stockout_risk(s, biz) if f.related_item_id == c["ikan"]]
        assert english.message == "Ikan Haruan: ~5 days left (6.5 kg on hand, 1.3/day). Plan a reorder."
        await s.rollback()


async def test_after_two_deliveries_it_is_said(session_factory, resto):
    c = resto
    async with session_factory() as s:
        await _set_tenant(s, c["bid"])
        biz = await s.get(Business, c["bid"])
        for days_ago in (12, 2):
            await _delivered(s, c, "ikan", days_ago)
        (await s.get(Item, c["ikan"])).current_stock = D("7.8")
        await _sell(s, c, quantity=10)
        [alert] = await nightly_pass(s, biz)
        assert alert.message == "Ikan Haruan: sisa ±5 hari (6,5 kg, pakai 1,3/hari); kiriman biasa 10 hari. Siapkan pesanan ulang."
        fish = await _page(s, c, "Ikan Haruan")
        assert (fish.delivery_days, fish.delivery_known) == (10, True)
        ctx = SimpleNamespace(session=s, business_id=c["bid"])
        assert [a.type for a in await alerts_page(ctx, limit=50, since=None, until=None, severity=None)] == ["stockout_risk"]
        await s.rollback()


# ── a warning that stays open ────────────────────────────────────────────────


@pytest.mark.parametrize("deliveries, words", [
    ((), ["sisa ±5 hari (6,5 kg, pakai 1,3/hari). Siapkan", "sisa ±2,5 hari (4,4 kg, pakai 1,8/hari). Siapkan"]),
    ((12, 2), ["sisa ±5 hari (6,5 kg, pakai 1,3/hari); kiriman biasa 10 hari. Siapkan", "sisa ±2,5 hari (4,4 kg, pakai 1,8/hari); kiriman biasa 10 hari. Siapkan"]),
])
async def test_the_night_writes_todays_figures_into_a_warning_that_is_still_open(session_factory, resto, deliveries, words):
    c = resto
    now = datetime.now(timezone.utc)
    async with session_factory() as s:
        await _set_tenant(s, c["bid"])
        biz = await s.get(Business, c["bid"])
        fish = await s.get(Item, c["ikan"])
        for days_ago in deliveries:
            await _delivered(s, c, "ikan", days_ago)
        fish.current_stock = D("7.8")
        await _sell(s, c, quantity=10, days_ago=1)
        [alert] = await nightly_pass(s, biz, now)
        assert words[0] in alert.message
        first = (alert.id, alert.created_at, alert.rule_key, alert.severity)
        alert.is_sent = True
        await s.flush()
        fish.current_stock = D("4.4")                                    # the next evening
        await _sell(s, c, quantity=17, days_ago=0.0001)
        fish.current_stock = D("4.4")
        await s.flush()
        assert await nightly_pass(s, biz, now + timedelta(days=1)) == []             # not a new one
        [still] = await _warnings(s, c["ikan"], only_open=False)
        assert (still.id, still.created_at, still.rule_key, still.severity) == first and still.is_sent     # and not sent again
        assert words[1] in still.message
        assert (still.details["stock"], still.details["days_remaining"]) == (4.4, 2.5)
        assert (await _page(s, c, "Ikan Haruan")).current_stock == D("4.400")
        await s.rollback()


@pytest.mark.parametrize("left, says", [("5.2", "sisa ±4 hari"), ("3.3", "sisa ±2,5 hari"), ("1.2", "sisa ±0,9 hari"), ("0", "habis"), ("300", None)])
@pytest.mark.parametrize("ago", [timedelta(days=1), timedelta(0), timedelta(days=-1)])
async def test_a_warning_the_version_before_wrote_as_info_does_not_stop_the_night(session_factory, resto, left, says, ago):
    """It called two to three days left "low", a level nothing writes any more. One can be open on the day of the change."""
    c = resto
    now = datetime.now(timezone.utc)
    async with session_factory() as s:
        await _set_tenant(s, c["bid"])
        biz = await s.get(Business, c["bid"])
        fish = await s.get(Item, c["ikan"])
        await _sell(s, c, quantity=10, days_ago=1)
        fish.current_stock = D(left)
        s.add(Alert(business_id=c["bid"], type="low_stock", rule_key=f"stock:{fish.id}:{(now - ago).date()}", related_item_id=fish.id, metric="days_remaining",
                    severity="low", message="Ikan Haruan: sisa ±2,6 hari", details={"days_remaining": 2.6, "stock": 3.4, "daily_usage": 1.3}, created_at=now - ago))
        await s.flush()
        await nightly_pass(s, biz, now)
        still = await _warnings(s, c["ikan"])
        if says is None:
            assert still == []
        else:
            assert says in still[-1].message and still[-1].message.endswith(("Pesan ulang sekarang.", "Siapkan pesanan ulang."))
            assert still[-1].severity == ("high" if left in ("1.2", "0") else "medium")
        await s.rollback()


async def test_a_warning_the_owner_answered_stays_as_it_was(session_factory, resto):
    c = resto
    now = datetime.now(timezone.utc)
    async with session_factory() as s:
        await _set_tenant(s, c["bid"])
        biz = await s.get(Business, c["bid"])
        fish = await s.get(Item, c["ikan"])
        fish.current_stock = D("7.8")
        await _sell(s, c, quantity=10, days_ago=1)
        [alert] = await nightly_pass(s, biz, now)
        said, figures = alert.message, dict(alert.details)
        alert.is_acknowledged = True                                     # "Sudah ditangani"
        fish.current_stock = D("2.6")                                    # half the pace over two days: four days left, still low
        await s.flush()
        await nightly_pass(s, biz, now + timedelta(days=1))
        [same] = await _warnings(s, c["ikan"], only_open=False)
        assert (same.message, same.details, same.is_acknowledged) == (said, figures, True)
        await s.rollback()


async def test_an_open_one_about_the_minimum_gets_todays_amount_too(session_factory, resto):
    c = resto
    now = datetime.now(timezone.utc)
    async with session_factory() as s:
        await _set_tenant(s, c["bid"])
        biz = await s.get(Business, c["bid"])
        fish = await s.get(Item, c["ikan"])
        fish.current_stock, fish.reorder_threshold = D(60), D(59)
        await _sell(s, c, quantity=10)
        [alert] = await _warnings(s)
        fish.current_stock = D(50)
        await s.flush()
        await nightly_pass(s, biz, now)
        [still] = await _warnings(s)
        assert still.id == alert.id and still.message == "Ikan Haruan: tinggal 50 kg, minimumnya 59 kg. Siapkan pesanan ulang."
        await s.rollback()


# ── an ingredient with a recipe of its own ───────────────────────────────────


@pytest.fixture
async def with_sambal(session_factory, resto):
    """Sambal is made of the cafe's beans here (any ingredient) and 20 g of it goes with every plate."""
    c = resto
    async with session_factory() as s:
        await _set_tenant(s, c["bid"])
        fish = await s.get(Item, c["ikan"])
        fish.current_stock = D(500)
        sambal = Item(business_id=c["bid"], name="Sambal", unit="kg", current_stock=D(1), cost_price=D(1000), sell_price=D(5000), uom_id=fish.uom_id)
        s.add(sambal)
        await s.flush()
        own = await ensure_default_variant(s, sambal)
        await set_recipe_line(s, own, await s.get(Item, c["beans"]), quantity=D(100), uom_id=c["g"])
        line = await set_recipe_line(s, await ensure_default_variant(s, await s.get(Item, c["nasi"])), sambal, quantity=D(20), uom_id=c["g"])
        await s.commit()
        c = {**c, "sambal": sambal.id, "sambal_line": line.id}
    yield c


async def test_sambal_that_the_rice_takes_from_its_own_stock_is_warned_about(session_factory, with_sambal):
    c = with_sambal
    async with session_factory() as s:
        await _set_tenant(s, c["bid"])
        biz = await s.get(Business, c["bid"])
        await _sell(s, c, quantity=40)                                   # 0,8 kg used, 0,2 left
        [alert] = await _warnings(s)                                     # with that sale
        assert (alert.related_item_id, alert.severity) == (c["sambal"], "high")
        assert alert.message == "Sambal: sisa ±0,2 hari (0,2 kg, pakai 0,8/hari). Pesan ulang sekarang."
        page = await _page(s, c, "Sambal")
        assert (page.made_to_order, page.servings_left, page.current_stock, page.days_remaining, page.avg_daily_usage) == (False, None, D("0.200"), 0.2, 0.8)
        [low] = [r for r in (await get_low_stock(s, biz, {}))["at_risk_items"] if r["name"] == "Sambal"]
        assert (low["current_stock"], low["urgent"]) == (0.2, True)
        assert "🔴 Stok *Sambal* tinggal *0,2 kg*." in build_reply_spec("get_stock", await get_stock(s, biz, {"item_name": "sambal"}), "stok sambal?", "id").render("")
        assert [f.severity for f in await rule_stockout_risk(s, biz) if f.related_item_id == c["sambal"]] == ["high"]
        for a in await _warnings(s):                                     # the night finds it by itself too
            await s.delete(a)
        await s.flush()
        await nightly_pass(s, biz)
        assert [a.related_item_id for a in await _warnings(s)] == [c["sambal"]]
        # The dish that nothing else uses stays as it was.
        rice = await _page(s, c, "Nasi Kuning")
        assert rice.made_to_order and rice.servings_left == 10 and rice.limiting_ingredient == "Sambal" and rice.days_remaining is None
        await s.rollback()


async def test_sambal_sold_by_itself_is_made_from_its_recipe_and_takes_none_of_its_stock(session_factory, with_sambal):
    c = with_sambal
    async with session_factory() as s:
        await _set_tenant(s, c["bid"])
        await _sell(s, c, quantity=5)
        await _sell(s, c, "sambal", 3, price=5000)
        assert (await s.get(Item, c["sambal"])).current_stock == D("0.900")
        assert await _used(s, c["sambal"], D("0.100"), days=1)
        await s.rollback()


async def test_used_by_nothing_any_more_it_is_made_to_order_again(session_factory, with_sambal):
    from app.models import RecipeLine
    from app.services.catalog import deactivate_recipe_line, made_to_order_item_ids

    c = with_sambal
    async with session_factory() as s:
        await _set_tenant(s, c["bid"])
        assert c["sambal"] not in await made_to_order_item_ids(s) and c["nasi"] in await made_to_order_item_ids(s)
        await deactivate_recipe_line(s, await s.get(RecipeLine, c["sambal_line"]))
        assert c["sambal"] in await made_to_order_item_ids(s)
        page = await _page(s, c, "Sambal")
        assert page.made_to_order and page.servings_left == 50 and page.days_remaining is None
        await s.rollback()


# ── the warning changes with the sale ────────────────────────────────────────


async def test_the_sales_make_it_light_red_then_red_then_out(session_factory, resto):
    c = resto
    async with session_factory() as s:
        await _set_tenant(s, c["bid"])
        seen = []
        for plates, left in ((10, None), (2, None), (12, None), (1, "0.130")):       # 3,6 days; 2,8; 0,9; the last plate
            if left:
                (await s.get(Item, c["ikan"])).current_stock = D(left)
                await s.flush()
            await _sell(s, c, quantity=plates)
            seen.append([(a.severity, a.message.split(". ")[0]) for a in await _warnings(s, c["ikan"])])
        assert seen == [[], [("medium", "Ikan Haruan: sisa ±2,8 hari (4,44 kg, pakai 1,6/hari)")],
                        [("high", "Ikan Haruan: sisa ±0,9 hari (2,88 kg, pakai 3,1/hari)")], [("high", "Ikan Haruan: habis")]]
        assert len(await _warnings(s, c["ikan"], only_open=False)) == 3   # each said once, the worse one in place of the milder
        await s.rollback()


async def test_a_cancelled_sale_closes_the_warning_it_caused(session_factory, resto):
    """1,3 days left by that one bill. Without it nothing was used: nothing to warn about."""
    c = resto
    async with session_factory() as s:
        await _set_tenant(s, c["bid"])
        order = await _sell(s, c, quantity=20)
        assert [a.severity for a in await _warnings(s)] == ["medium"]
        await void_order(s, business_id=c["bid"], order_id=order, staff_id=c["staff"], manager_pin="1234")
        assert await _warnings(s) == []
        await s.rollback()


@pytest.mark.parametrize("came_in, plates, message", [
    (0, 2, "Ikan Haruan: sisa ±2,8 hari (4,44 kg, pakai 1,6/hari)"),     # ten plates at the other till, and these two are too many
    (2, 15, "Ikan Haruan: sisa ±1,5 hari (4,75 kg, pakai 3,3/hari)"),    # and two kilos came in: they do not hide the ten
])
async def test_what_the_other_till_sold_while_this_one_waited_counts(session_factory, resto, monkeypatch, came_in, plates, message):
    c = resto
    async with session_factory() as s:
        await _set_tenant(s, c["bid"])

        async def the_other_first(session, *a):
            before = await pace_before(session, *a)
            monkeypatch.setattr(velocity, "pace_before", pace_before)
            async with session_factory() as other:
                await _set_tenant(other, c["bid"])
                await _sell(other, c, quantity=10)
                if came_in:
                    await add_stock(other, await other.get(Item, c["ikan"]), D(came_in), unit_cost=D(1000))
                await other.commit()
            return before

        monkeypatch.setattr(velocity, "pace_before", the_other_first)
        await _sell(s, c, quantity=plates)
        [alert] = await _warnings(s, c["ikan"])
        assert alert.message.startswith(message)
        await s.rollback()


# ── words ────────────────────────────────────────────────────────────────────


async def test_a_little_left_is_not_zero_days(session_factory, resto):
    c = resto
    async with session_factory() as s:
        await _set_tenant(s, c["bid"])
        biz = await s.get(Business, c["bid"])
        await _sell(s, c, quantity=46)                                   # 5,98 used, 0,02 left
        [alert] = await _warnings(s, c["ikan"])
        assert alert.message == "Ikan Haruan: sisa <0,1 hari (0,02 kg, pakai 6/hari). Pesan ulang sekarang."
        [rule] = [f for f in await rule_stockout_risk(s, biz) if f.related_item_id == c["ikan"]]
        assert rule.message == alert.message
        said = [build_reply_spec(ask, facts, "stok ikan?", "id").render("") for ask, facts in (
            ("get_low_stock", await get_low_stock(s, biz, {})), ("get_stock", await get_stock(s, biz, {"item_name": "Ikan Haruan"})))]
        assert "(<0,1 hr)" in said[0] and "<0,1 hari lagi" in said[1] and "±0 " not in "".join(said)
        biz.language_preference = "en"
        [rule] = [f for f in await rule_stockout_risk(s, biz) if f.related_item_id == c["ikan"]]
        assert rule.message == "Ikan Haruan: <0.1 days left (0.02 kg on hand, 6/day). Reorder now."
        await s.rollback()


def test_thousands_are_written_as_in_whatsapp():
    from app.ai.reply_format.core import fmt_stock

    for amount, indonesian, english in (("2000", "2.000", "2,000"), ("1234567.5", "1.234.567,5", "1,234,567.5"), ("999.99", "999,99", "999.99"), ("0.035", "0,035", "0.035")):
        assert (stock_text(D(amount), "id"), stock_text(D(amount), "en")) == (indonesian, english)
        assert (fmt_stock(amount, "g", "id"), fmt_stock(amount, "g", "en")) == (f"{indonesian} g", f"{english} g")
    assert (_fmt_num(D("1500"), "id"), _fmt_num(D("1500"), "en")) == ("1.500", "1,500")


async def test_the_old_one_item_sale_warns_for_its_ingredients(session_factory, resto):
    c = resto
    async with session_factory() as s:
        await _set_tenant(s, c["bid"])
        await record_sale(s, business_id=c["bid"], staff_id=c["staff"], item_id=c["nasi"], quantity=D(30))
        assert [(a.related_item_id, a.severity) for a in await _warnings(s)] == [(c["ikan"], "high")]
        await s.rollback()
