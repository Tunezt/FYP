"""An ingredient is warned about like everything that is sold: days left from what sales
used up, with the sale that causes it, in the same words everywhere (siap-bahan).

A new cafe on its first day: 6 kg of fish, 30 plates of Nasi Kuning of 130 g each.
3,9 kg used, 2,1 kg left. 2,1 / 3,9 = 0,54 day: red. It said "aman".

Needs the local Postgres (roadmap §2). No skip marker.
"""
from datetime import datetime, timedelta, timezone
from decimal import Decimal
from types import SimpleNamespace

import pytest
from sqlalchemy import event, select, text

from app.ai.reply_format import build_reply_spec
from app.ai.tools import get_low_stock, get_stock
from app.api.dashboard import inventory
from app.jobs.nightly import nightly_pass
from app.jobs.rules import rule_stockout_risk, run_rules
from app.metrics import compute
from app.models import Alert, Business, Item, StockMovement
from app.services import velocity
from app.services.catalog import ensure_default_variant, set_recipe_line
from app.services.orders import OrderLineSpec, PaymentSpec, create_order, refund_order, void_order
from app.services.stock import add_stock, hold_stock, open_item_stock, record_movement, set_absolute_stock
from app.services.units import ensure_standard_uoms
from app.services.velocity import check_low_stock_for_item, compute_item_velocity, pace_before
from tests.test_recipes import _set_tenant, cafe, engine, session_factory  # noqa: F401 (fixtures)

D = Decimal


@pytest.fixture
async def resto(session_factory, cafe):
    """The cafe of the recipe tests with a plate of Nasi Kuning: 130 g fish and 200 g rice."""
    c = cafe
    async with session_factory() as s:
        await _set_tenant(s, c["bid"])
        uoms = await ensure_standard_uoms(s, c["bid"])
        items = {}
        for name, unit, stock, price in (("Nasi Kuning", "porsi", 0, 28000), ("Ikan Haruan", "kg", 6, 0), ("Beras", "kg", 100, 0)):
            items[name] = Item(business_id=c["bid"], name=name, unit=unit, current_stock=D(stock), cost_price=D(1000), sell_price=D(price),
                               uom_id=uoms[unit].id if unit in uoms else None)
            s.add(items[name])
            await s.flush()
            await open_item_stock(s, items[name], unit_cost=D(1000))
        plate = await ensure_default_variant(s, items["Nasi Kuning"])
        await set_recipe_line(s, plate, items["Ikan Haruan"], quantity=D(130), uom_id=c["g"])
        await set_recipe_line(s, plate, items["Beras"], quantity=D(200), uom_id=c["g"])
        await s.commit()
        c = {**c, "nasi": items["Nasi Kuning"].id, "ikan": items["Ikan Haruan"].id, "beras": items["Beras"].id}
    yield c


async def _sell(s, c, item="nasi", quantity=1, days_ago=0.0, price=None):
    price = price or {"nasi": 28000, "latte": 22000}[item]
    made = await create_order(
        s, business_id=c["bid"], staff_id=c["staff"], lines=[OrderLineSpec(item_id=c[item], quantity=D(quantity))],
        payments=[PaymentSpec(method="cash", amount=D(price) * D(quantity))],
        sold_at=datetime.now(timezone.utc) - timedelta(days=days_ago) if days_ago else None, watch_stock=not days_ago)
    return made.order.id


async def _used(s, item_id, total, days=14):
    """Is `total` what was used of it, spread over `days`? Asked of the item alone and of the list of all."""
    per_day = (D(total) / days).quantize(D("0.001"))
    alone = (await compute_item_velocity(s, await s.get(Item, item_id))).average_daily_usage
    biz = await s.get(Business, (await s.get(Item, item_id)).business_id)
    listed = {r["item_id"]: r["daily_usage"] for r in (await compute(s, biz, "stock_days_remaining")).rows}[item_id]
    assert (alone, listed) == (per_day, float(per_day))
    return True


async def _warnings(s, item_id=None, only_open=True):
    rows = (await s.execute(select(Alert).order_by(Alert.created_at).execution_options(populate_existing=True))).scalars().all()
    return [a for a in rows if (item_id is None or a.related_item_id == item_id) and not (only_open and a.is_acknowledged)]


async def test_the_fish_of_the_first_day_is_red_at_once_and_the_same_everywhere(session_factory, resto):
    c = resto
    async with session_factory() as s:
        await _set_tenant(s, c["bid"])
        biz = await s.get(Business, c["bid"])
        await _sell(s, c, quantity=30)
        # The sale itself told it: the fish, not the dish beside it, and not the rice (94 kg).
        [alert] = await _warnings(s)
        assert (alert.related_item_id, alert.type, alert.severity) == (c["ikan"], "low_stock", "high")
        assert alert.message == "Ikan Haruan: sisa ±0,5 hari (2,1 kg, pakai 3,9/hari). Pesan ulang sekarang."
        page = {i.name: i for i in await inventory(SimpleNamespace(session=s, business_id=c["bid"]))}
        assert (page["Ikan Haruan"].days_remaining, page["Ikan Haruan"].avg_daily_usage) == (0.5, 3.9)
        assert (page["Beras"].days_remaining, page["Beras"].avg_daily_usage) == (15.7, 6.0)
        assert page["Nasi Kuning"].days_remaining is None and page["Nasi Kuning"].made_to_order
        [rule] = [f for f in await rule_stockout_risk(s, biz) if f.related_item_id == c["ikan"]]
        assert rule.severity == "high" and rule.message.startswith("Ikan Haruan: sisa ±0,5 hari (2,1 kg, pakai 3,9/hari)")
        facts = await get_low_stock(s, biz, {})
        [fish] = [r for r in facts["at_risk_items"] if r["name"] == "Ikan Haruan"]
        assert (fish["days_remaining"], fish["urgent"]) == (0.5, True)
        assert "🔴 Ikan Haruan\n_2,1 kg · ±0,5 hr_" in build_reply_spec("get_low_stock", {"at_risk_items": [fish, {**fish, "name": "x"}]}, "stok apa yg mau abis", "id").render("")
        said = build_reply_spec("get_stock", await get_stock(s, biz, {"item_name": "Ikan Haruan"}), "stok ikan?", "id").render("")
        assert "🔴 Stok *Ikan Haruan* tinggal *2,1 kg*." in said and "±0,5 hari lagi" in said and "aman" not in said
        # The next plate, and the night: said once.
        await _sell(s, c)
        await nightly_pass(s, biz)
        assert len(await _warnings(s, c["ikan"], only_open=False)) == 1
        await s.rollback()


async def test_only_sales_that_stand_are_usage(session_factory, resto):
    c = resto
    async with session_factory() as s:
        await _set_tenant(s, c["bid"])
        await _sell(s, c, quantity=4, days_ago=15)                       # before the window
        await _sell(s, c, quantity=10, days_ago=13)
        assert await _used(s, c["ikan"], D("1.300")) and await _used(s, c["beras"], D("2.000"))
        gone, back, eaten = [await _sell(s, c, quantity=n) for n in (1, 2, 3)]
        assert await _used(s, c["ikan"], D("2.080"))
        await void_order(s, business_id=c["bid"], order_id=gone, staff_id=c["staff"], manager_pin="1234")
        await refund_order(s, business_id=c["bid"], order_id=back, staff_id=c["staff"], manager_pin="1234")
        await refund_order(s, business_id=c["bid"], order_id=eaten, staff_id=c["staff"], manager_pin="1234", restock=False)
        assert await _used(s, c["ikan"], D("1.300")) and await _used(s, c["nasi"], 10)     # the dish counts the same way
        fish = await s.get(Item, c["ikan"])
        await set_absolute_stock(s, fish, D(3), reason="opname")
        await record_movement(s, business_id=c["bid"], item_id=fish.id, qty_delta=D("-0.5"), reason="waste")
        await set_absolute_stock(s, fish, D(1), reason="correction")
        await add_stock(s, fish, D(4), unit_cost=D(1000))
        assert await _used(s, c["ikan"], D("1.300"))
        await s.rollback()


async def test_an_old_sale_cancelled_today_takes_nothing_off(session_factory, resto):
    c = resto
    async with session_factory() as s:
        await _set_tenant(s, c["bid"])
        await _sell(s, c, "latte", days_ago=15)
        await _sell(s, c, "latte", days_ago=12.5)                        # a running cafe, not a trial sale before the opening
        old = await _sell(s, c, quantity=4, days_ago=15)
        await _sell(s, c, quantity=10, days_ago=2)
        await void_order(s, business_id=c["bid"], order_id=old, staff_id=c["staff"], manager_pin="1234")
        assert await _used(s, c["ikan"], D("1.300")) and await _used(s, c["nasi"], 10)
        await s.rollback()


async def test_sold_itself_and_used_in_recipes_counts_both(session_factory, resto):
    """Milk by the liter over the counter, and 120 ml in every latte."""
    c = resto
    async with session_factory() as s:
        await _set_tenant(s, c["bid"])
        milk = await s.get(Item, c["milk"])
        milk.sell_price = D(20000)
        await ensure_default_variant(s, milk)
        await _sell(s, c, "milk", 3, price=20000)
        await _sell(s, c, "latte", 5)
        assert await _used(s, c["milk"], D("3.600"), days=1)
        assert milk.current_stock == D("6.400") and (await compute_item_velocity(s, milk)).days_remaining == D("1.8")
        [alert] = await _warnings(s, c["milk"])                          # by the latte, not by the liter sold before it (7 left, 3 a day: 2,3)
        assert alert.severity == "medium" and "sisa ±2,3 hari (7 liter, pakai 3/hari)" in alert.message
        await s.rollback()


async def test_below_its_minimum_out_and_back(session_factory, resto):
    c = resto
    async with session_factory() as s:
        await _set_tenant(s, c["bid"])
        fish = await s.get(Item, c["ikan"])
        fish.current_stock, fish.reorder_threshold = D(60), D(59)
        await _sell(s, c, quantity=10)                                   # 58,7 kg: 45 days, but under its minimum
        [alert] = await _warnings(s)
        assert (alert.severity, alert.message) == ("medium", "Ikan Haruan: tinggal 58,7 kg, minimumnya 59 kg. Siapkan pesanan ulang.")
        await add_stock(s, fish, D(1), unit_cost=D(1000))
        assert await _warnings(s) == []                                  # goods in: over
        fish.current_stock = D("0.260")
        await s.flush()
        order = await _sell(s, c, quantity=2)
        [alert] = await _warnings(s)
        assert (alert.severity, alert.message) == ("high", "Ikan Haruan: habis. Pesan ulang sekarang.")
        fish.reorder_threshold = D(0)
        await add_stock(s, fish, D(50), unit_cost=D(1000))
        assert await _warnings(s) == []
        # A cancelled sale brings it back too.
        fish.current_stock = D("1.300")
        await s.flush()
        order = await _sell(s, c, quantity=10)
        assert len(await _warnings(s, c["ikan"])) == 1
        fish.current_stock = D(40)
        await s.flush()
        await void_order(s, business_id=c["bid"], order_id=order, staff_id=c["staff"], manager_pin="1234")
        assert await _warnings(s) == []
        await s.rollback()


async def test_a_new_cafe_is_counted_from_its_first_sale_not_from_the_made_up_ones_of_october(session_factory, resto):
    c = resto

    async def per_day(s):
        return (await compute_item_velocity(s, await s.get(Item, c["ikan"]))).average_daily_usage

    async with session_factory() as s:
        await _set_tenant(s, c["bid"])
        fish = await s.get(Item, c["ikan"])
        fish.current_stock = D(1000)
        for days_ago in (90, 80, 61):                                    # October
            await _sell(s, c, quantity=50, days_ago=days_ago)
        await _sell(s, c, quantity=10, days_ago=0.3)
        assert await per_day(s) == D("1.300")                            # the first day counts as one
        await _sell(s, c, quantity=30, days_ago=4)
        assert await per_day(s) == D("1.300")                            # 40 plates in four days
        reading = await compute(s, await s.get(Business, c["bid"]), "stock_days_remaining", item_id=c["ikan"])
        assert reading.rows[0]["daily_usage"] == 1.3
        await _sell(s, c, "latte", 1, days_ago=10)                       # days of the cafe, not of the dish
        assert await per_day(s) == D("0.520")
        await s.rollback()


async def test_for_a_cafe_that_has_been_selling_for_two_weeks_it_stays_fourteen(session_factory, resto):
    """Also when it was shut on the day the window begins: shut on Monday and Tuesday, asked on Sunday night."""
    c = resto
    async with session_factory() as s:
        await _set_tenant(s, c["bid"])
        (await s.get(Item, c["ikan"])).current_stock = D(1000)
        for days_ago in (15.2, 11.9, 3):
            await _sell(s, c, quantity=70, days_ago=days_ago)
        assert (await compute_item_velocity(s, await s.get(Item, c["ikan"]))).average_daily_usage == D("1.300")     # 140 plates / 14
        await s.rollback()


async def test_the_till_asks_the_same_few_questions_for_one_ingredient_and_for_ten(session_factory, engine, resto, monkeypatch):
    """Ingredients are used by every sale, and the other tills wait: no question per ingredient."""
    c = resto
    asked = []
    event.listen(engine.sync_engine, "before_cursor_execute", lambda conn, cur, q, *_: asked.append(q))

    async def count(s, plates=1):
        await s.flush()
        s.expire_all()
        asked.clear()
        await _sell(s, c, quantity=plates)
        return len(asked)

    async with session_factory() as s:
        await _set_tenant(s, c["bid"])
        plate = await ensure_default_variant(s, await s.get(Item, c["nasi"]))
        (await s.get(Item, c["ikan"])).current_stock = D(1000)
        await _sell(s, c, quantity=10, days_ago=1)
        fine = await count(s)
        more = [Item(business_id=c["bid"], name=f"Bumbu {k}", unit="kg", current_stock=D(1000), cost_price=D(1), sell_price=D(0)) for k in range(8)]
        s.add_all(more)
        await s.flush()
        for item in more:
            await set_recipe_line(s, plate, item, quantity=D("0.1"))
        ids = [i.id for i in more]
        assert await count(s) == fine
        for i in ids:
            (await s.get(Item, i)).current_stock = D("0.7")
        news = await count(s)                                            # eight run low at once: asked once what was said, written together
        assert len(await _warnings(s)) == 8 and news <= fine + 2
        known = await count(s)                                           # low, and said
        assert len(await _warnings(s, only_open=False)) == 8 and known <= fine + 1

        async def others_sold(*a):                                       # another till was first: this one waited for it
            before = await pace_before(*a)
            for pace in before.values():
                pace.stock += D("0.001")
            return before

        for i in ids:                                                    # still light red after it: nothing new to say
            (await s.get(Item, i)).current_stock = D("0.6")
        with monkeypatch.context() as m:
            m.setattr(velocity, "pace_before", others_sold)
            met = await count(s)
        assert len(await _warnings(s, only_open=False)) == 8 and met <= fine + 2
        assert (await s.execute(select(StockMovement.id).where(StockMovement.item_id == ids[0], StockMovement.reason == "sale"))).all()
        await s.rollback()


async def test_what_the_night_said_while_a_sale_was_on_its_way_is_not_said_twice(session_factory, resto, monkeypatch):
    """The sale has read what was said, then the night writes, then the sale gets to its own warning."""
    c = resto
    async with session_factory() as s:
        await _set_tenant(s, c["bid"])
        await _sell(s, c, quantity=10, days_ago=1)
        (await s.get(Item, c["ikan"])).current_stock = D("3")
        await s.commit()

    async def slowly(*a):
        before = await pace_before(*a)
        async with session_factory() as night:
            await _set_tenant(night, c["bid"])
            await nightly_pass(night, await night.get(Business, c["bid"]))
            await night.commit()
        return before

    monkeypatch.setattr(velocity, "pace_before", slowly)
    async with session_factory() as s:
        await _set_tenant(s, c["bid"])
        await _sell(s, c)
        [alert] = await _warnings(s)
        assert alert.related_item_id == c["ikan"] and alert.severity == "medium"
        await s.rollback()


async def test_the_night_does_not_wait_for_a_till_out_of_turn(session_factory, resto):
    """A till holds the fish. The rules of the night, which hold other items already,
    leave it to the till instead of waiting: the two would wait for each other."""
    c = resto
    async with session_factory() as s:
        await _set_tenant(s, c["bid"])
        await _sell(s, c, quantity=30, days_ago=1)
        await s.commit()
    async with session_factory() as till, session_factory() as night:
        for s in (till, night):
            await _set_tenant(s, c["bid"])
        await hold_stock(till, [c["ikan"]])
        await night.execute(text("set local lock_timeout = '2s'"))
        biz = await night.get(Business, c["bid"])
        assert [a for a in await run_rules(night, biz) if a.related_item_id == c["ikan"]] == []
        await till.rollback()
        assert [a.severity for a in await run_rules(night, biz) if a.related_item_id == c["ikan"]] == ["high"]
        await night.rollback()


async def test_the_next_sale_leaves_what_the_night_said_of_an_ingredient(session_factory, resto):
    """Five days left: more than the till's three, less than a delivery takes. Said by the night, and still true at the next plate."""
    c = resto
    async with session_factory() as s:
        await _set_tenant(s, c["bid"])
        biz = await s.get(Business, c["bid"])
        fish = await s.get(Item, c["ikan"])
        fish.current_stock = D("7.8")
        await _sell(s, c, quantity=10)                                   # 1,3 a day, 6,5 kg left
        assert await _warnings(s) == []
        [night] = await nightly_pass(s, biz)
        assert (night.related_item_id, night.severity) == (c["ikan"], "medium") and "sisa ±5 hari" in night.message
        await _sell(s, c)
        [still] = await _warnings(s)
        assert still.id == night.id
        fish.current_stock = D(500)
        await s.flush()
        await _sell(s, c)
        assert await _warnings(s) == []                                  # and is over once it is not
        await s.rollback()


async def test_the_single_check_and_the_sale_agree(session_factory, resto):
    c = resto
    async with session_factory() as s:
        await _set_tenant(s, c["bid"])
        await _sell(s, c, quantity=30)
        assert await check_low_stock_for_item(s, c["bid"], c["ikan"]) is None       # the sale said it already
        assert await check_low_stock_for_item(s, c["bid"], c["nasi"]) is None       # a dish is never warned about
        for a in await _warnings(s):
            await s.delete(a)
        await s.flush()
        alone = await check_low_stock_for_item(s, c["bid"], c["ikan"])
        assert alone.message == "Ikan Haruan: sisa ±0,5 hari (2,1 kg, pakai 3,9/hari). Pesan ulang sekarang."
        await s.rollback()


@pytest.mark.parametrize("lang, single, several", [
    ("id", "🔴 Stok *Ikan* tinggal *2,1 kg*.\n_±0,5 hari lagi, di bawah batas minimum 5 kg — perlu restok._", "±0,5 hari lagi · menipis"),
    ("en", "🔴 *Ikan* is down to *2.1 kg*.\n_~0.5 days left, below minimum of 5 kg — consider restocking._", "~0.5 days left · LOW"),
])
def test_whatsapp_never_calls_a_low_item_fine(lang, single, several):
    low = {"name": "Ikan", "current_stock": 2.1, "unit": "kg", "reorder_threshold": 5.0, "below_reorder_threshold": True, "days_remaining": 0.5, "running_low": True, "urgent": True}
    by_days = {**low, "name": "Beras", "reorder_threshold": 1.0, "below_reorder_threshold": False, "days_remaining": 5.2, "urgent": False}
    fine = {**by_days, "name": "Garam", "days_remaining": 60.0, "running_low": False}

    def say(*items):
        return build_reply_spec("get_stock", {"found": True, "items": list(items)}, "stok?", lang).render("")

    assert say(low) == single
    out = {**by_days, "current_stock": 0, "days_remaining": 0.0, "urgent": True}
    word = "habis" if lang == "id" else "is out of stock"
    assert say(out).startswith("🔴") and f"*Beras* {word}." in say(out) and "0 kg" not in say(out)
    [both, alone] = [build_reply_spec("get_low_stock", {"at_risk_items": rows}, "mau abis?", lang).render("") for rows in ([out, low], [out])]
    assert f"🔴 Beras\n_{word.removeprefix('is ')}_" in both and f"*Beras* {word}." in alone
    assert "⚠️" in say(by_days) and "aman" not in say(by_days) and "OK" not in say(by_days)
    assert "⚠️" not in say(fine) and ("aman" in say(fine) or "OK" in say(fine))
    assert several in say(low, by_days) and "di atas minimum" not in say(low, by_days)
    assert say(low, by_days, *[{**fine, "name": f"x{k}"} for k in range(6)]).startswith(("Total *8* barang terdata (2 menipis)", "You track *8* items (2 low)"))
