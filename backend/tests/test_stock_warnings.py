"""A stock warning is as red as it is urgent, and one that got worse comes through.

Out, or a day and less left = high (red). Three days and less, or out before
the next delivery = medium (light red). Never "info".

Needs the local Postgres (roadmap §2). No skip marker.
"""
from datetime import datetime, timedelta, timezone
from decimal import Decimal
from unittest.mock import AsyncMock, patch

import pytest
from sqlalchemy import select

from app.ai.reply_format import build_reply_spec
from app.ai.tools import get_low_stock
from app.jobs.alert_policy import MAX_NEW_PER_NIGHT, apply_policy
from app.jobs.delivery import deliver_unsent
from app.jobs.nightly import nightly_pass
from app.jobs.rules import RuleAlert, rule_stockout_risk, run_rules
from app.models import Alert, Business, Item
from app.seed_data import OLD_ALERTS
from app.seed_data_en import OLD_ALERTS_EN
from app.services.orders import OrderLineSpec, PaymentSpec, create_order, refund_order
from app.services.stock import add_stock, set_absolute_stock
from app.services.velocity import REORDER, check_low_stock_for_item, compute_item_velocity, stock_severity
from app.whatsapp.client import _alert_text
from tests.test_alert_quality import NOW, _set_tenant, engine, session_factory, shop  # noqa: F401 (fixtures)
from tests.test_recipes import cafe  # noqa: F401 (fixture)

D = Decimal


@pytest.mark.parametrize("days, level", [(0, "high"), (0.4, "high"), (1, "high"), (1.1, "medium"), (2.6, "medium"), (3, "medium"), (4.7, "medium")])
def test_how_red(days, level):
    assert stock_severity(days) == level == stock_severity(D(str(days)))


async def _days_left(s, c, days):
    """Leave Roti with this many days of stock at its own pace. Only the days
    count here: a minimum is a warning of its own, with a test of its own."""
    roti = await s.get(Item, c["roti"])
    roti.reorder_threshold = D(0)
    usage = (await compute_item_velocity(s, roti)).average_daily_usage
    roti.current_stock = (usage * D(str(days))).quantize(D("0.001"))
    await s.flush()


async def _open(s, c):
    rows = (await s.execute(select(Alert).where(Alert.related_item_id == c["roti"], Alert.is_acknowledged.is_(False)))).scalars().all()
    return [(a.type, a.severity) for a in rows]


async def test_the_till_and_the_night_agree_and_worse_replaces_milder(session_factory, shop):
    c = shop
    async with session_factory() as s:
        await _set_tenant(s, c["bid"])
        biz = await s.get(Business, c["bid"])
        await _days_left(s, c, 4.7)                      # out before the usual delivery (7 days)
        assert [f.severity for f in await rule_stockout_risk(s, biz)] == ["medium"]
        assert await check_low_stock_for_item(s, c["bid"], c["roti"]) is None
        await _days_left(s, c, 2.6)
        assert (await check_low_stock_for_item(s, c["bid"], c["roti"])).severity == "medium"
        assert await check_low_stock_for_item(s, c["bid"], c["roti"]) is None       # said once, still unanswered
        assert await run_rules(s, biz) == []                                        # and not again by the night
        await _days_left(s, c, 0.9)
        worse = await check_low_stock_for_item(s, c["bid"], c["roti"])
        assert worse.severity == "high" and await _open(s, c) == [("low_stock", "high")]
        worse.is_acknowledged = True                                                # "Sudah ditangani"
        await s.flush()
        assert await check_low_stock_for_item(s, c["bid"], c["roti"]) is None       # the next sale does not nag
        await s.commit()


async def test_out_is_told_even_when_almost_out_was_told_today(session_factory, shop):
    c = shop
    async with session_factory() as s:
        await _set_tenant(s, c["bid"])
        await _days_left(s, c, 0.4)
        almost = await check_low_stock_for_item(s, c["bid"], c["roti"])
        almost.is_acknowledged = True                                               # read, and not yet restocked
        await _days_left(s, c, 0)
        out = await check_low_stock_for_item(s, c["bid"], c["roti"])
        assert "habis" in out.message and await _open(s, c) == [("low_stock", "high")]
        assert await check_low_stock_for_item(s, c["bid"], c["roti"]) is None       # once
        assert await run_rules(s, await s.get(Business, c["bid"])) == []
        await s.commit()


async def test_the_night_lets_a_worse_warning_through_within_the_week(session_factory, shop):
    c = shop
    async with session_factory() as s:
        await _set_tenant(s, c["bid"])
        biz = await s.get(Business, c["bid"])
        await _days_left(s, c, 4.7)
        [mild] = await run_rules(s, biz)
        assert (mild.type, mild.severity) == ("stockout_risk", "medium")
        assert await run_rules(s, biz) == []                                        # the same night again: nothing
        (await s.get(Item, c["roti"])).current_stock = D(0)
        tomorrow = mild.created_at + timedelta(days=1)
        written = await nightly_pass(s, biz, tomorrow)
        assert await _open(s, c) == [("low_stock", "high")] and written == []       # the sweep said it, the rule is quiet
        assert "habis" in (await s.execute(select(Alert.message).where(Alert.severity == "high"))).scalar_one()
        await s.rollback()
    # The rule alone, had the sweep not run, says it too, on the same day as the milder one.
    async with session_factory() as s:
        await _set_tenant(s, c["bid"])
        biz = await s.get(Business, c["bid"])
        await _days_left(s, c, 4.7)
        assert [a.severity for a in await run_rules(s, biz)] == ["medium"]
        await _days_left(s, c, 0.5)
        assert [a.severity for a in await run_rules(s, biz)] == ["high"]
        assert await _open(s, c) == [("stockout_risk", "high")]
        await s.commit()


async def test_the_message_puts_red_first_and_leaves_out_what_was_answered(session_factory, shop):
    c = shop
    async with session_factory() as s:
        await _set_tenant(s, c["bid"])
        biz = await s.get(Business, c["bid"])
        for item, severity, message, answered in ((c["kopi"], "medium", "Kopi: sisa 2 hari", False), (c["roti"], "medium", "Roti: sisa 2 hari", True),
                                                  (c["roti"], "high", "Roti: habis", False)):
            s.add(Alert(business_id=c["bid"], type="low_stock", related_item_id=item, severity=severity, message=message, is_acknowledged=answered))
        await s.flush()
        with patch("app.jobs.delivery.send_template", AsyncMock()) as send:
            assert await deliver_unsent(s, biz) == 2
        assert send.await_args.args[2][2] == "🔴 Roti: habis\nKopi: sisa 2 hari"
        await s.commit()


async def test_the_whatsapp_answer_marks_the_urgent_ones(session_factory, shop):
    c = shop
    async with session_factory() as s:
        await _set_tenant(s, c["bid"])
        biz = await s.get(Business, c["bid"])
        await _days_left(s, c, 4.7)
        (await s.get(Item, c["kopi"])).current_stock = D(0)
        await s.flush()
        facts = await get_low_stock(s, biz, {})
        assert {r["name"]: r["urgent"] for r in facts["at_risk_items"]} == {"Kopi": True, "Roti": False}
        text = build_reply_spec("get_low_stock", facts, "stok menipis?", "id").render("")
        assert text.index("🔴 Kopi") < text.index("⚠️ Roti")


async def test_an_ingredient_that_ran_out_is_told_one_never_counted_is_not(session_factory, cafe):
    c = cafe
    async with session_factory() as s:
        await _set_tenant(s, c["bid"])
        await create_order(s, business_id=c["bid"], staff_id=c["staff"],
                           lines=[OrderLineSpec(item_id=c["latte"], quantity=D(1), variant_id=c["regular"])],
                           payments=[PaymentSpec(method="cash", amount=D(22000))])
        assert await check_low_stock_for_item(s, c["bid"], c["milk"]) is None
        (await s.get(Item, c["milk"])).current_stock = D(0)
        syrup = Item(business_id=c["bid"], name="Sirup", unit="liter", current_stock=D(0), cost_price=D(1), sell_price=D(0))
        s.add(syrup)
        await s.flush()
        out = await check_low_stock_for_item(s, c["bid"], c["milk"])
        assert out.severity == "high" and out.message == "Susu UHT: habis. Pesan ulang sekarang."
        assert await check_low_stock_for_item(s, c["bid"], syrup.id) is None        # nobody has counted it yet
        await s.rollback()


async def _all(s, item_id):
    s.expire_all()
    rows = (await s.execute(select(Alert).where(Alert.related_item_id == item_id).order_by(Alert.created_at))).scalars().all()
    return [(a.severity, a.is_acknowledged) for a in rows]


async def _comes_in(s, c, qty):
    await add_stock(s, await s.get(Item, c["roti"]), D(qty))


async def _low_items(s, c, n, stock, minimum):
    items = [Item(business_id=c["bid"], name=f"Bahan {k:02}", unit="kg", current_stock=D(stock), cost_price=D(1), sell_price=D(0), reorder_threshold=D(minimum))
             for k in range(n)]
    s.add_all(items)
    await s.flush()
    return items


def _price(k, severity):
    return RuleAlert(type="supplier_price", rule_key=f"supplier_price:{k}:x:2026-09-06", severity=severity, message=f"Harga {k}", metric="supplier_price")


def _stock(item, severity, stock):
    return RuleAlert(type="stockout_risk", rule_key=f"stock:{item.id}:2026-09-06", severity=severity, message=f"{item.name}: pesan", metric="days_remaining",
                     related_item_id=item.id, details={"stock": stock})


async def test_stock_warnings_are_never_held_back_and_take_no_place_of_the_others(session_factory, shop):
    c = shop
    async with session_factory() as s:
        await _set_tenant(s, c["bid"])
        biz = await s.get(Business, c["bid"])
        items = await _low_items(s, c, 9, 50, 0)
        # The till already wrote eight that day.
        s.add_all([Alert(business_id=c["bid"], type="low_stock", related_item_id=c["kopi"], severity="medium", message="x", rule_key=f"stock:x{k}:2026-09-06",
                         is_acknowledged=True, created_at=NOW - timedelta(minutes=5)) for k in range(8)])
        await s.flush()
        others = [_price(k, "high" if k == 6 else "medium") for k in range(7)]
        night = await apply_policy(s, biz, others + [_stock(i, "medium", 50) for i in items], now=NOW)
        assert [a.type for a in night.written].count("stockout_risk") == 9
        assert [a.type for a in night.written].count("supplier_price") == MAX_NEW_PER_NIGHT and night.deferred == 2
        # Red first: the last of the seven by name, and still in.
        assert (night.written[0].message, night.written[0].severity) == ("Harga 6", "high")
        await s.rollback()


async def test_a_night_with_many_stays_readable(session_factory, shop):
    c = shop
    async with session_factory() as s:
        await _set_tenant(s, c["bid"])
        biz = await s.get(Business, c["bid"])
        items = await _low_items(s, c, 40, 50, 0)
        await apply_policy(s, biz, [_stock(i, "high" if n % 20 == 0 else "medium", 50) for n, i in enumerate(items)] + [_price(1, "medium"), _price(2, "high")], now=NOW)
        with patch("app.jobs.delivery.send_template", AsyncMock()) as send:
            assert await deliver_unsent(s, biz) == 42
        lines = send.await_args.args[2][2].split("\n")
        assert [x.lstrip("🔴 ") for x in lines[:4]] == ["Harga 2", "Bahan 00: pesan", "Bahan 20: pesan", "Harga 1"]
        assert [x.startswith("🔴") for x in lines[:4]] == [True, True, True, False] and "🔴" not in "".join(lines[4:])
        assert lines[-1] == f"(+{42 - (len(lines) - 1)} peringatan lain, lihat semua di halaman Peringatan)"
        assert len("\n".join(lines)) < 1024
        assert _alert_text("id", "x", "Kafe", "\n".join(lines)).startswith("⚠️ *42 peringatan untuk Kafe*")
        await s.rollback()


async def test_what_came_back_and_runs_out_again_is_told_again(session_factory, shop):
    """Out, nobody pressed "beres", bought again, sold out again."""
    c = shop
    async with session_factory() as s:
        await _set_tenant(s, c["bid"])
        biz = await s.get(Business, c["bid"])
        now = datetime.now(timezone.utc)
        await _days_left(s, c, 0)
        assert await check_low_stock_for_item(s, c["bid"], c["roti"], now - timedelta(days=2)) is not None
        await _comes_in(s, c, 500)
        assert await _all(s, c["roti"]) == [("high", True)]                         # the old one closes by itself
        await _days_left(s, c, 0)
        assert await check_low_stock_for_item(s, c["bid"], c["roti"], now) is not None
        assert await _all(s, c["roti"]) == [("high", True), ("high", False)]
        await s.rollback()
    # The same for what only the night finds, also when the owner had answered it.
    async with session_factory() as s:
        await _set_tenant(s, c["bid"])
        biz = await s.get(Business, c["bid"])
        await _days_left(s, c, 4.7)
        [first] = await run_rules(s, biz, now - timedelta(days=2))
        first.is_acknowledged = True
        await s.flush()
        assert await run_rules(s, biz, now) == []                                   # nothing came in: not again
        await _comes_in(s, c, 500)
        await _days_left(s, c, 4.7)
        assert [a.severity for a in await run_rules(s, biz, now)] == ["medium"]
        await s.rollback()


async def test_a_warning_nobody_answered_for_weeks_does_not_hold_the_next(session_factory, shop):
    """Written before warnings closed by themselves, or the item stayed out all the time."""
    c = shop
    async with session_factory() as s:
        await _set_tenant(s, c["bid"])
        now = datetime.now(timezone.utc)
        s.add(Alert(business_id=c["bid"], type="low_stock", related_item_id=c["roti"], severity="high", message="Roti: habis", details={"stock": 0},
                    created_at=now - timedelta(days=20)))
        await _days_left(s, c, 0)
        assert await check_low_stock_for_item(s, c["bid"], c["roti"], now) is not None
        assert await _all(s, c["roti"]) == [("high", True), ("high", False)]
        assert await check_low_stock_for_item(s, c["bid"], c["roti"], now + timedelta(days=1)) is None
        await s.rollback()


async def test_an_item_that_swings_around_the_limit_is_told_once_a_day(session_factory, shop):
    c = shop
    async with session_factory() as s:
        await _set_tenant(s, c["bid"])
        told = []
        for _ in range(4):
            await _days_left(s, c, 2.9)
            told.append(await check_low_stock_for_item(s, c["bid"], c["roti"]))
            assert await _all(s, c["roti"]) == [("medium", False)]                  # and it shows while it is true
            await _comes_in(s, c, 500)
            assert await _all(s, c["roti"]) == [("medium", True)]
        assert [t is not None for t in told] == [True, False, False, False]
        await s.rollback()
    # Without new stock, only because the pace changes: one warning for the week.
    async with session_factory() as s:
        await _set_tenant(s, c["bid"])
        now = datetime.now(timezone.utc)
        told = []
        for day in range(4):
            for days in (2.9, 8):
                await _days_left(s, c, days)
                told.append(await check_low_stock_for_item(s, c["bid"], c["roti"], now + timedelta(days=day)) is not None)
        assert told == [True] + [False] * 7 and await _all(s, c["roti"]) == [("medium", True)]
        await s.rollback()


async def test_a_little_stock_closes_only_what_is_no_longer_true(session_factory, shop):
    c = shop
    async with session_factory() as s:
        await _set_tenant(s, c["bid"])
        await _days_left(s, c, 0)
        await check_low_stock_for_item(s, c["bid"], c["roti"])
        usage = (await compute_item_velocity(s, await s.get(Item, c["roti"]))).average_daily_usage
        await _comes_in(s, c, usage * 2)                                            # two days: not out, still low
        assert await _all(s, c["roti"]) == [("high", True)]
        assert (await check_low_stock_for_item(s, c["bid"], c["roti"])).severity == "medium"
        await _comes_in(s, c, usage / 10)
        assert await _open(s, c) == [("low_stock", "medium")]                       # still true: stays
        await s.rollback()


@pytest.mark.parametrize("before", ["unanswered", "answered", "eased"])
async def test_light_red_again_after_red_is_open_and_told_like_any_new_state(session_factory, shop, before):
    """Light red, red, and after a small purchase light red again: the stock page says so, so do the alerts and the night."""
    c = shop
    async with session_factory() as s:
        await _set_tenant(s, c["bid"])
        biz = await s.get(Business, c["bid"])
        now = datetime.now(timezone.utc)
        await _days_left(s, c, 4.7)
        [first] = await nightly_pass(s, biz, now - timedelta(days=3))
        first.is_acknowledged = before == "answered"
        if before == "eased":                                                       # it sold slower for a while, no stock came in
            await _days_left(s, c, 20)
            assert await check_low_stock_for_item(s, c["bid"], c["roti"], now - timedelta(days=3)) is None and await _open(s, c) == []
        await _days_left(s, c, 0.9)
        assert (await check_low_stock_for_item(s, c["bid"], c["roti"], now - timedelta(days=2))).severity == "high"
        usage = (await compute_item_velocity(s, await s.get(Item, c["roti"]))).average_daily_usage
        await _comes_in(s, c, usage * 4)
        [again] = await nightly_pass(s, biz, now)
        assert again.severity == "medium" and await _open(s, c) == [("stockout_risk", "medium")]
        assert await nightly_pass(s, biz, now + timedelta(days=1)) == []            # said once, as always
        await s.rollback()


async def test_swinging_between_the_levels_on_one_day_tells_each_once_and_always_shows_the_true_one(session_factory, shop):
    c = shop
    async with session_factory() as s:
        await _set_tenant(s, c["bid"])
        now = datetime.now(timezone.utc)
        usage = (await compute_item_velocity(s, await s.get(Item, c["roti"]))).average_daily_usage
        told = []

        async def look(level):
            told.append(await check_low_stock_for_item(s, c["bid"], c["roti"], now) is not None)
            assert await _open(s, c) == [("low_stock", level)]

        await _days_left(s, c, 2.9)
        await look("medium")
        for _ in range(3):
            await _days_left(s, c, 0.5)
            await look("high")
            await _days_left(s, c, 0)
            await look("high")                                                      # out
            await _comes_in(s, c, usage / 2)
            await look("high")                                                      # half a day: red, and no longer "out"
            assert "habis" not in (await s.execute(select(Alert.message).where(Alert.is_acknowledged.is_(False)))).scalar_one()
            await _comes_in(s, c, usage * 2)
            await look("medium")
        assert told == [True, True, True] + [False] * 10
        await s.rollback()


async def test_low_again_after_new_stock_is_told_also_when_the_first_one_had_eased(session_factory, shop):
    c = shop
    async with session_factory() as s:
        await _set_tenant(s, c["bid"])
        now = datetime.now(timezone.utc)
        await _days_left(s, c, 0.9)
        assert await check_low_stock_for_item(s, c["bid"], c["roti"], now - timedelta(days=3)) is not None
        await _days_left(s, c, 20)                                                  # it sells slower, no stock came in
        assert await check_low_stock_for_item(s, c["bid"], c["roti"], now - timedelta(days=2)) is None and await _open(s, c) == []
        await _comes_in(s, c, 5)
        await _days_left(s, c, 0.9)
        assert await check_low_stock_for_item(s, c["bid"], c["roti"], now) is not None
        await s.rollback()


async def test_a_refund_brings_the_stock_back_and_ends_the_warning_it_answers(session_factory, shop):
    c = shop
    async with session_factory() as s:
        await _set_tenant(s, c["bid"])
        await _days_left(s, c, 0)
        await _comes_in(s, c, 1)
        sale = await create_order(s, business_id=c["bid"], staff_id=c["sari"], lines=[OrderLineSpec(item_id=c["roti"], quantity=D(1))],
                                  payments=[PaymentSpec(method="cash", amount=D(15000))])
        assert "habis" in (await check_low_stock_for_item(s, c["bid"], c["roti"])).message
        roti = await s.get(Item, c["roti"])                                         # held, still saying 0: the refund adds in the database only
        await s.refresh(roti)
        assert roti.current_stock == 0
        await refund_order(s, business_id=c["bid"], order_id=sale.order.id, staff_id=c["sari"], manager_pin="1234")
        assert roti.current_stock == 1 and await _open(s, c) == []                  # one is back: not out any more
        await nightly_pass(s, await s.get(Business, c["bid"]))
        [left] = (await s.execute(select(Alert).where(Alert.related_item_id == c["roti"], Alert.is_acknowledged.is_(False)))).scalars().all()
        assert left.severity == "high" and "habis" not in left.message and not left.is_sent
        await s.rollback()


async def test_the_next_sale_leaves_the_nights_own_warning_open_while_it_is_true(session_factory, shop):
    c = shop
    async with session_factory() as s:
        await _set_tenant(s, c["bid"])
        await _days_left(s, c, 4.7)                                                 # more than the till's three days, less than a delivery takes
        await run_rules(s, await s.get(Business, c["bid"]))
        assert await check_low_stock_for_item(s, c["bid"], c["roti"]) is None
        assert await _open(s, c) == [("stockout_risk", "medium")]
        await _days_left(s, c, 20)
        assert await check_low_stock_for_item(s, c["bid"], c["roti"]) is None
        assert await _open(s, c) == []                                              # and closes once it is not
        await s.rollback()


async def test_under_its_own_minimum_is_a_light_red_warning_too(session_factory, shop):
    """The stock page, Ringkasan and WhatsApp call it low: so do the alerts and the night."""
    c = shop
    async with session_factory() as s:
        await _set_tenant(s, c["bid"])
        biz = await s.get(Business, c["bid"])
        [susu] = await _low_items(s, c, 1, 50, 100)
        [never] = await _low_items(s, c, 1, 0, 0)
        never.name, never.reorder_threshold = "Belum dihitung", D(5)
        await nightly_pass(s, biz)
        [alert] = (await s.execute(select(Alert))).scalars().all()
        assert (alert.related_item_id, alert.type, alert.severity) == (susu.id, "low_stock", "medium")
        assert alert.message == "Bahan 00: tinggal 50 kg, minimumnya 100 kg. Siapkan pesanan ulang."
        # Counted, and then used up without a sale: out, not blank.
        await set_absolute_stock(s, susu, D(0), reason="opname")
        assert (await check_low_stock_for_item(s, c["bid"], susu.id)).message == "Bahan 00: habis. Pesan ulang sekarang."
        await s.rollback()


async def test_red_sounds_more_urgent_than_light_red_wherever_it_is_written(session_factory, shop):
    c = shop
    for lang, words in (("id", {"high": "Pesan ulang sekarang.", "medium": "Siapkan pesanan ulang."}), ("en", {"high": "Reorder now.", "medium": "Plan a reorder."})):
        async with session_factory() as s:
            await _set_tenant(s, c["bid"])
            biz = await s.get(Business, c["bid"])
            biz.language_preference = lang
            for days in (0, 0.5, 2.6, 4.7):
                await _days_left(s, c, days)
                said = [(f.severity, f.message) for f in await rule_stockout_risk(s, biz)]
                if (alert := await check_low_stock_for_item(s, c["bid"], c["roti"])) is not None:
                    said.append((alert.severity, alert.message))
                    alert.created_at, alert.rule_key = alert.created_at - timedelta(days=30), "old"
                    await s.flush()
                assert said and all(message.endswith(words[severity]) for severity, message in said), said
            await s.rollback()
    for old in (OLD_ALERTS, OLD_ALERTS_EN):
        for kind, severity, *_rest, message, _figures in old:
            assert kind == "supplier_price" or message.endswith((REORDER["id"][severity], REORDER["en"][severity])), message
