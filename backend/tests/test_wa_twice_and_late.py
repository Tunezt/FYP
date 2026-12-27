"""The same purchase twice, a stock-book photo, and messages that waited on the way (siap-wa part A,
after the review). The same road and the same made-up model as test_wa_asks_first.py."""
import asyncio
from datetime import datetime, timedelta, timezone
from unittest.mock import AsyncMock, patch

import pytest
from sqlalchemy import select

from app.ai.tools import TOOL_EXECUTORS
from app.models import Expense
from tests.test_wa_asks_first import ago, cost, moves, picks, shelf, stock_call  # noqa: F401
from tests.test_wa_photo_road import SECOND, _tenant, books, cafe, nota, phone, session_factory  # noqa: F401


# ── 2. the same purchase twice ───────────────────────────────────────────────


async def test_the_same_nota_from_two_numbers_is_asked_again_at_the_second_ya(phone, books):  # noqa: F811
    await phone.photo(nota("Toko Jaya", 4))
    await phone.photo(nota("Toko Jaya", 4), sender=SECOND)
    await phone.says("ya")
    second = await phone.says("ya", sender=SECOND)
    assert "Belum disimpan" in second and "mirip nota Toko Jaya" in second
    assert await books() == (11, 1, 1, 1, 1)
    await phone.says("ya", sender=SECOND)                               # warned, and yes: another purchase
    assert await books() == (15, 2, 2, 2, 0)


async def test_both_ya_at_the_same_moment(phone, books):  # noqa: F811
    for _ in range(4):                                                  # from the second on both were warned of an older one
        before = await books()
        await phone.photo(nota("Toko Bareng", 4))
        await phone.photo(nota("Toko Bareng", 4), sender=SECOND)
        await asyncio.gather(phone.says("ya"), phone.says("ya", sender=SECOND))
        assert (await books())[2] == before[2] + 1
        await phone.says("batal")
        await phone.says("batal", sender=SECOND)


async def test_the_same_typed_cost_from_two_numbers_that_both_were_warned(phone, books):  # noqa: F811
    with picks(cost(88000)):
        await phone.says("beli gas 88rb")
        assert "Sudah ada" in await phone.says("beli gas 88rb")
        assert "Sudah ada" in await phone.says("beli gas 88rb", sender=SECOND)
    await phone.says("ya")
    assert "belum kucatat" in await phone.says("ya", sender=SECOND) and (await books())[2] == 2
    await phone.says("ya", sender=SECOND)                               # asked with the newest one named: a third purchase
    assert (await books())[2] == 3


async def test_a_nota_saved_meanwhile_is_not_hidden_by_an_older_one_with_the_same_picture(phone, books):  # noqa: F811
    same, picture = nota("Toko Jaya", 4, date="2026-12-01"), b"the same picture"
    await phone.photo(same, picture)
    await phone.says("ya")
    assert "sudah tersimpan" in await phone.photo(same, picture)
    assert "sudah tersimpan" in await phone.photo(same, picture, sender=SECOND)
    await phone.says("ya")
    assert "Belum disimpan" in await phone.says("ya", sender=SECOND) and (await books())[2] == 2


@pytest.mark.parametrize("second", [
    {"date": "2026-12-20"}, {"supplier": ""}, {"supplier": "TOKO JAYA, Banjarmasin"}, {"supplier": "Toko Jya"},
])
async def test_another_picture_of_the_same_nota_read_a_little_differently(phone, second):  # noqa: F811
    await phone.photo(nota("Toko Jaya", 4))
    await phone.says("ya")
    assert "sudah tersimpan" in await phone.photo({**nota("Toko Jaya", 4), **second})


async def test_another_shop_or_another_day_is_another_purchase(phone):  # noqa: F811
    await phone.photo(nota("Toko Jaya", 4, date="2026-12-20"))
    await phone.says("ya")
    assert "sudah tersimpan" not in await phone.photo(nota("Pasar Induk", 4, date="2026-12-20"))
    await phone.says("batal")
    assert "sudah tersimpan" not in await phone.photo(nota("Toko Jaya", 4, date="2026-12-21"))


async def test_the_nota_and_the_same_purchase_typed_by_hand(phone, books):  # noqa: F811
    with picks(cost(80000, "gula aren")):
        await phone.says("beli gula aren 80rb")
    assert "sudah pernah diketik" in await phone.photo(nota("Toko Jaya", 4))
    await phone.says("batal")
    await phone.photo(nota("Toko Lain", 5))
    await phone.says("ya")
    assert (await books())[2] == 2
    with picks(cost(100000, "gula")):
        reply = await phone.says("beli gula 100rb")
    assert "Sudah ada pengeluaran" in reply and "Toko Lain" in reply and "sekali lagi" in reply and (await books())[2] == 2
    await phone.says("ya")
    assert (await books())[2] == 3


async def test_the_same_cost_typed_twice(phone, books):  # noqa: F811
    with picks(cost(88000)):
        await phone.says("beli gas 88rb")
        assert "Sudah ada" in await phone.says("tadi beli gas 88rb")
    with picks(cost(88000, "parkir")):
        assert "Sudah ada" not in await phone.says("bayar parkir 88rb")
    assert (await books())[2] == 2


# ── 3. the stock book ────────────────────────────────────────────────────────


def book(*items):
    return {"document_type": "stock_ledger", "supplier": "", "date": "", "total_amount": 0, "confidence": "high", "ambiguities": [],
            "items": [{"name": n, "quantity": q, "unit": u} for n, q, u in items]}


async def test_the_book_writes_on_the_milk_and_says_so_before(phone, shelf):  # noqa: F811
    await shelf("Susu UHT", 48, "liter")
    await shelf("Es Kopi Susu", 10, "cup", made_from="Susu UHT")
    await shelf("Biji Arabica", 6)
    asked = await phone.photo(book(("Susu", 12, "liter"), ("Kopi", 4, "kg"), ("Gula Aren", 2, "karung")))
    assert "Susu → Susu UHT: 48 → *12 liter*" in asked
    assert "❓ Gula Aren: " in asked and "karung" in asked and "Es Kopi" not in asked
    done = await phone.says("ya")
    assert (await shelf("Susu UHT"), await shelf("Es Kopi Susu"), await shelf("Biji Arabica"), await shelf("Gula Aren")) == (12, 10, 6, 7)
    assert "tidak diubah: Gula Aren" in done and "Kopi" in done


async def test_lines_the_book_leaves_open_are_left_out_and_named(phone, shelf):  # noqa: F811
    await shelf("Teh Hitam", 3)
    await shelf("Teh Hijau", 3)
    asked = await phone.photo(book(("Teh", 9, "kg"), ("Gula Aren", 4, "kg"), ("gula aren", 5, "kg")))
    assert "bisa jadi" in asked and "Teh Hitam" in asked and "Teh Hijau" in asked and "tertulis dua kali" in asked
    assert "Belum ada yang bisa disimpan" in asked
    await phone.says("ya semua")
    assert (await shelf("Teh Hitam"), await shelf("Teh Hijau"), await shelf("Gula Aren")) == (3, 3, 7)


async def test_the_book_in_grams_and_a_sale_or_a_correction_before_the_ya(phone, shelf, moves):  # noqa: F811
    assert "7 → *4,5 kg*" in await phone.photo(book(("Gula Aren", 4500, "gram")))
    await moves("Gula Aren", -1, "sale")
    await phone.says("ya")
    assert await shelf("Gula Aren") == 3.5
    await phone.photo(book(("Gula Aren", 5, "kg")))
    await moves("Gula Aren", 2, "correction")
    again = await phone.says("ya")
    assert "belum disimpan" in again and "5,5 → *5 kg*" in again and await shelf("Gula Aren") == 5.5
    await phone.says("ya")
    assert await shelf("Gula Aren") == 5


# ── 5. messages that waited ──────────────────────────────────────────────────


@pytest.mark.parametrize(("words", "call"), [
    ("stok gula aren jadi 5 kg", stock_call(5)), ("gula aren nambah 5 kg", stock_call(5)), ("beli gas 88rb", cost(88000)),
])
async def test_an_old_message_is_asked_not_carried_out(phone, books, words, call):  # noqa: F811
    with picks(call):
        await phone.send(type="text", text=words, sent_at=ago(hours=9))
    assert "baru sampai sekarang" in phone.got[-1] and "Balas *YA*" in phone.got[-1]
    assert (await books())[:3] == (7, 0, 0)
    await phone.says("ya")
    assert (await books())[:3] != (7, 0, 0)


async def test_an_old_expense_gets_the_day_it_was_written(phone, session_factory, cafe):  # noqa: F811
    with picks(cost(88000)):
        await phone.send(type="text", text="beli gas 88rb", sent_at=ago(hours=30))
    await phone.says("ya")
    async with session_factory() as s:
        await _tenant(s, cafe.id)
        at = (await s.execute(select(Expense.occurred_at))).scalar_one()
    assert timedelta(hours=29) < datetime.now(timezone.utc) - at < timedelta(hours=31)


async def test_an_old_ya_saves_nothing_and_an_old_no_only_what_it_was_about(phone, books):  # noqa: F811
    await phone.photo(nota("Toko Jaya", 4))
    await phone.send(type="text", text="ya", sent_at=ago(hours=9))
    assert (await books())[:3] == (7, 0, 0)
    await phone.send(type="text", text="batal", sent_at=ago(hours=9))
    assert (await books())[4] == 1
    await phone.says("ya")
    assert await books() == (11, 1, 1, 1, 0)


async def test_an_old_question_is_answered_for_its_own_day(phone):  # noqa: F811
    from app.ai.periods import period_range

    days, real = [], TOOL_EXECUTORS["get_sales_summary"]

    async def noted(session, business, args):
        days.append(period_range("today", business.timezone)[0])
        return await real(session, business, args)

    with picks(("get_sales_summary", {"period": "today"})), patch.dict(TOOL_EXECUTORS, get_sales_summary=noted):
        for hours in (0, 24):
            await phone.send(type="text", text="penjualan hari ini", sent_at=ago(hours=hours))
            assert ('"Hari ini" di bawah' in phone.got[-1]) is (hours == 24)
    assert days[0] - days[1] == timedelta(days=1)


async def test_a_gateway_that_says_no_time_works_as_before(phone, books):  # noqa: F811
    with picks(stock_call(5)):
        await phone.says("stok gula aren jadi 5 kg")
    assert (await books())[0] == 5


async def test_an_old_excel_is_not_applied(phone):  # noqa: F811
    with patch("app.services.stock_import.apply_stock_template", new=AsyncMock()) as apply:
        await phone.send(type="document", filename="stok.xlsx", media_b64="UEs=", sent_at=ago(hours=9),
                         mime_type="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet")
    assert "Belum ada yang berubah" in phone.got[-1] and not apply.await_count


# ── two phones, one café ─────────────────────────────────────────────────────


async def test_the_second_phone_waits_until_the_first_has_booked(phone, books, session_factory, cafe):  # noqa: F811
    """The lock per café: looking whether it is booked already and booking it are one step."""
    import asyncio

    from app.models import Expense
    from app.services.pending_changes import cafe_lock

    async with session_factory() as other:
        await _tenant(other, cafe.id)
        await cafe_lock(other, cafe.id)
        with picks(cost(88000)):
            asking = asyncio.create_task(phone.says("beli gas 88rb"))
            await asyncio.sleep(0.5)
            assert not asking.done()
            other.add(Expense(business_id=cafe.id, amount=88000, description="gas", source="manual", category="operasional"))
            await other.commit()
            reply = await asking
    assert "Sudah ada pengeluaran" in reply and "sekali lagi" in reply and (await books())[2] == 1


async def test_a_cost_behind_another_question_is_looked_at_again_before_it_is_booked(phone, books, session_factory, cafe):  # noqa: F811
    """While the first thing is answered the lock is let go, and the other phone books the same cost."""
    from app.ai.tools import TOOL_EXECUTORS
    from app.models import Expense

    stock_now = TOOL_EXECUTORS["get_stock"]

    async def meanwhile(*args):
        async with session_factory() as other:
            await _tenant(other, cafe.id)
            other.add(Expense(business_id=cafe.id, amount=61000, description="lap", source="manual", category="operasional"))
            await other.commit()
        return await stock_now(*args)

    with picks(("get_stock", {"item_name": "gula aren"}), cost(61000, "lap")), patch.dict(TOOL_EXECUTORS, get_stock=meanwhile):
        reply = await phone.says("stok gula aren brp, tadi beli lap 61rb")
    assert "Sudah ada pengeluaran" in reply and (await books())[2] == 1


# ── nearly the same nota ─────────────────────────────────────────────────────


def _shopping(total=135000, **over):
    lines = [{"name": n, "quantity": q, "unit": "kg", "unit_price": 20000, "line_total": 20000 * q} for n, q in (("Gula Aren", 1), ("Telur", 2), ("Tepung", 3))]
    return {**nota("Toko Dahlia", 1, date="2026-12-20"), "items": lines, "total_amount": total, **over}


@pytest.mark.parametrize("second", [
    {"date": "2026-12-21"}, {"date": "2026-12-19"}, {"total_amount": 135500}, {"date": "2026-12-21", "total_amount": 135500}, {"supplier": "TK DAHLIA", "total_amount": 135500},
])
async def test_the_same_goods_from_the_same_shop_a_day_apart_or_with_another_total_warn(phone, books, second):  # noqa: F811
    await phone.photo(_shopping())
    await phone.says("ya")
    reply = await phone.photo(_shopping(**second), sender=SECOND)
    assert "sudah tersimpan" in reply and (await books())[2] == 1
    await phone.says("ya", sender=SECOND)                                 # it may be a new purchase all the same
    assert (await books())[2] == 2


@pytest.mark.parametrize("second", [
    {"date": "2026-12-23", "total_amount": 135500}, {"supplier": "Pasar Induk", "total_amount": 135500},
    {"total_amount": 99000, "items": [{"name": "Gula Aren", "quantity": 1, "line_total": 20000}, {"name": "Susu", "quantity": 4, "line_total": 79000}]},
])
async def test_other_days_shops_or_goods_do_not_warn(phone, second):  # noqa: F811
    await phone.photo(_shopping())
    await phone.says("ya")
    assert "sudah tersimpan" not in await phone.photo(_shopping(**second), sender=SECOND)


async def test_both_phones_have_it_open_and_say_ya(phone, books):  # noqa: F811
    await phone.photo(_shopping())
    await phone.photo(_shopping(total=135500), sender=SECOND)
    await phone.says("ya")
    assert "Belum disimpan" in await phone.says("ya", sender=SECOND) and (await books())[2] == 1


@pytest.mark.parametrize(("total", "warned"), [(17500, True), (39000, False)])
async def test_one_line_alone_needs_nearly_the_same_total(phone, total, warned):  # noqa: F811
    await phone.photo(nota("Toko Dahlia", 1, 17000, date="2026-12-20"))
    await phone.says("ya")
    reply = await phone.photo(nota("Toko Dahlia", 1, total, date="2026-12-20"), sender=SECOND)
    assert ("sudah tersimpan" in reply) is warned
