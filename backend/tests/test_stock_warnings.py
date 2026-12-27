"""A stock warning is as red as it is urgent, and one that got worse comes through.

Out, or a day and less left = high (red). Three days and less, or out before
the next delivery = medium (light red). Never "info".

Needs the local Postgres (roadmap §2). No skip marker.
"""
from datetime import timedelta
from decimal import Decimal
from unittest.mock import AsyncMock, patch

import pytest
from sqlalchemy import select

from app.ai.reply_format import build_reply_spec
from app.ai.tools import get_low_stock
from app.jobs.delivery import deliver_unsent
from app.jobs.nightly import nightly_pass
from app.jobs.rules import rule_stockout_risk, run_rules
from app.models import Alert, Business, Item
from app.services.orders import OrderLineSpec, PaymentSpec, create_order
from app.services.velocity import check_low_stock_for_item, compute_item_velocity, stock_severity
from tests.test_alert_quality import _set_tenant, engine, session_factory, shop  # noqa: F401 (fixtures)
from tests.test_recipes import cafe  # noqa: F401 (fixture)

D = Decimal


@pytest.mark.parametrize("days, level", [(0, "high"), (0.4, "high"), (1, "high"), (1.1, "medium"), (2.6, "medium"), (3, "medium"), (4.7, "medium")])
def test_how_red(days, level):
    assert stock_severity(days) == level == stock_severity(D(str(days)))


async def _days_left(s, c, days):
    """Leave Roti with this many days of stock at its own pace."""
    roti = await s.get(Item, c["roti"])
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
