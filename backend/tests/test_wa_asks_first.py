"""Nothing in stock, costs or purchases changes unless the owner clearly asked for exactly that, and
the question before a YA shows what will change (siap-wa part A, after the review).

Whole road, from the gateway webhook to the database, with what the model picks and reads made up:
these tests say what the app lets through when the model is wrong."""
import uuid
from datetime import datetime, timedelta, timezone
from decimal import Decimal
from types import SimpleNamespace
from unittest.mock import AsyncMock, patch

import pytest
from sqlalchemy import func, select, text

from app.ai import memory
from app.ai.tools import TOOL_EXECUTORS
from app.models import Business, Expense, Item, PendingConfirmation, StockMovement
from app.services.receipts import classify_reply_keyword
from app.services.stock import open_item_stock, record_movement
from app.whatsapp import processor
from tests.test_wa_photo_road import SECOND, _picks, _tenant, books, cafe, nota, phone, session_factory  # noqa: F401


def picks(*calls):
    return patch("app.ai.router.force_tool_call", new=_picks(*calls))


def stock_call(number, item="gula aren", **more):
    return "correct_stock", {"item_name": item, "new_quantity": number, **more}


def cost(amount, what="gas"):
    return "record_expense", {"amount": amount, "description": what}


def ago(**since):
    return int((datetime.now(timezone.utc) - timedelta(**since)).timestamp())


@pytest.fixture
def shelf(session_factory, cafe):  # noqa: F811
    """`await shelf("Susu UHT", 48, "liter")` puts an item there, `await shelf("Susu UHT")` reads it."""
    async def run(name, stock=None, unit="kg", made_from=None):
        from app.models import RecipeLine
        from app.services.catalog import ensure_default_variant

        async with session_factory() as s:
            await _tenant(s, cafe.id)
            if stock is None:
                item = (await s.execute(select(Item).where(Item.name == name))).scalar_one()
                moved = (await s.execute(select(func.sum(StockMovement.qty_delta)).where(StockMovement.item_id == item.id))).scalar_one()
                assert moved == item.current_stock                     # the ledger always adds up
                return float(item.current_stock)
            item = Item(business_id=cafe.id, name=name, unit=unit, current_stock=Decimal(stock), cost_price=Decimal(0), sell_price=Decimal(0))
            s.add(item)
            await s.flush()
            await open_item_stock(s, item, reason="opname", source_type="test")
            if made_from:
                variant = await ensure_default_variant(s, item, default_name="Standar")
                source = (await s.execute(select(Item).where(Item.name == made_from))).scalar_one()
                s.add(RecipeLine(business_id=cafe.id, variant_id=variant.id, component_item_id=source.id, quantity=Decimal("0.1")))
            await s.commit()

    return run


@pytest.fixture
def moves(session_factory, cafe):  # noqa: F811
    """Something else happens to an item meanwhile."""
    async def run(name, delta, reason):
        async with session_factory() as s:
            await _tenant(s, cafe.id)
            item = (await s.execute(select(Item).where(Item.name == name))).scalar_one()
            item.current_stock += Decimal(delta)
            await record_movement(s, business_id=cafe.id, item_id=item.id, qty_delta=Decimal(delta), reason=reason)
            await s.commit()

    return run


# ── 1. "+5 kg" is not "5 kg" ─────────────────────────────────────────────────


@pytest.mark.parametrize(("words", "number", "shown", "after"), [
    ("gula aren nambah 5 kg", 5, "Ditambah 5 kg, jadi *12 kg*?", 12),
    ("tadi dateng gula aren 5 kilo", 5, "Ditambah 5 kg, jadi *12 kg*?", 12),
    ("we added 5 kg of gula aren today", 5, "Add 5 kg, making it *12 kg*?", 12),
    ("gula aren kepake 2 kg hari ini", 2, "Dikurangi 2 kg, jadi *5 kg*?", 5),
    ("gula aren tumpah 500 gram", 500, "Dikurangi 0,5 kg, jadi *6,5 kg*?", 6.5),
    ("gula aren nambah 5 kg jadi 12 kg", 5, "Diganti jadi *12 kg*?", 12),
    ("gula aren nmbh 5 kg", 5, "Diganti jadi *5 kg*?", 5),
])
async def test_a_change_is_asked_with_the_sum_made_and_one_ya_is_enough(phone, shelf, words, number, shown, after):  # noqa: F811
    with picks(stock_call(number)):
        asked = await phone.says(words)
    assert shown in asked and "7 kg" in asked and ("Balas *YA*" in asked or "Reply *YES*" in asked)
    assert await shelf("Gula Aren") == 7
    done = await phone.says("ya")
    assert await shelf("Gula Aren") == after, done
    assert "✅" in done and "Gula Aren" in done
    await phone.says("ya")                                              # a second YA has nothing left to do
    assert await shelf("Gula Aren") == after


async def test_no_to_the_question(phone, shelf):  # noqa: F811
    with picks(stock_call(5)):
        await phone.says("gula aren nambah 5 kg")
    assert "Tidak ada yang berubah" in await phone.says("ga jadi ya")
    await phone.says("ya")
    assert await shelf("Gula Aren") == 7


async def test_what_is_sold_between_the_question_and_the_ya_is_kept(phone, shelf, moves):  # noqa: F811
    with picks(stock_call(5)):
        await phone.says("gula aren nambah 5 kg")
    await moves("Gula Aren", -1, "sale")
    await phone.says("ya")
    assert await shelf("Gula Aren") == 11


async def test_somebody_else_changed_it_meanwhile_so_it_is_asked_again(phone, shelf, moves):  # noqa: F811
    with picks(stock_call(5)):
        await phone.says("gula aren nambah 5 kg")
    await moves("Gula Aren", 5, "purchase")                             # the nota of the same delivery
    again = await phone.says("ya")
    assert "belum kucatat" in again and "12 kg" in again and "*17 kg*" in again and await shelf("Gula Aren") == 12
    await phone.says("batal")
    with picks(stock_call(12)):
        await phone.says("gula aren kepake 12 kg")
    await moves("Gula Aren", -3, "sale")
    assert "Belum ada yang kucatat" in await phone.says("ya") and await shelf("Gula Aren") == 9


async def test_less_than_nothing_is_not_even_asked(phone, books, shelf):  # noqa: F811
    with picks(stock_call(9)):
        reply = await phone.says("gula aren kepake 9 kg")
    assert "cuma 7 kg" in reply and "Belum ada yang kucatat" in reply
    assert await shelf("Gula Aren") == 7 and (await books())[4] == 0


async def test_two_changes_in_one_question_and_a_total_beside_it(phone, books, shelf):  # noqa: F811
    await shelf("Susu UHT", 48, "liter")
    with picks(stock_call(5), stock_call(2, "susu uht"), cost(88000)):
        reply = await phone.says("gula aren nambah 5 kg, susu uht kepake 2 liter, beli gas 88rb")
    assert "88.000" in reply and reply.count("Balas *YA*") == 1 and "*12 kg*" in reply and "*46 liter*" in reply
    assert (await books())[2] == 1 and await shelf("Susu UHT") == 48
    await phone.says("ya")
    assert (await shelf("Gula Aren"), await shelf("Susu UHT")) == (12, 46)


async def test_the_owner_named_two_possible_items_and_the_model_chose(phone, shelf):  # noqa: F811
    await shelf("Gula Pasir", 4)
    with picks(stock_call(5, "gula pasir")):
        reply = await phone.says("stok gula jadi 5 kg")
    assert "*Gula Pasir*" in reply and "Balas *YA*" in reply and await shelf("Gula Pasir") == 4


async def test_the_answer_to_a_question_back_completes_it(phone, shelf):  # noqa: F811
    with picks(stock_call(9)):
        assert "tulis misalnya" in await phone.says("tolong benerin stok gula aren")
    with picks(stock_call(9)):
        reply = await phone.says("9 kg")
    assert "*9 kg*" in reply and "Balas *YA*" in reply and await shelf("Gula Aren") == 7


# ── 6. sentences that ask for nothing ────────────────────────────────────────


@pytest.mark.parametrize(("words", "call"), [
    ("jangan catat gas 88rb", cost(88000)), ("gas 88rb itu udah kucatat belum", cost(88000)), ("batalkan pengeluaran gas 88rb tadi", cost(88000)),
    ("kemarin gas 88rb kok ga ada", cost(88000)), ("oke bagus lanjut", cost(88000)), ("satu lagi dong", cost(750000, "?")),
    ("jual 3 kopi sama 2 teh", stock_call(6)), ("besok gula aren nambah 5 kg", stock_call(5)), ("jangan ubah stok gula aren jadi 5 kg", stock_call(5)),
])
async def test_nothing_is_written_and_no_ya_can_write_it(phone, books, cafe, words, call):  # noqa: F811
    memory._chats.clear()
    memory.remember(memory.chat_key(cafe.owner_phone, cafe.id), "beli gas 88rb", "record_expense", {"amount": 88000}, "✅")
    with picks(call):
        reply = await phone.says(words)
    assert "Belum ada yang kucatat" in reply, reply
    await phone.says("ya")
    assert await books() == (7, 0, 0, 0, 0)


async def test_was_it_recorded_is_looked_up(phone, books):  # noqa: F811
    with picks(cost(88000)):
        await phone.says("beli gas 88rb")
        assert "Sudah tercatat: pengeluaran Rp" in await phone.says("gas 88rb itu udah kucatat belum")
        no = await phone.says("batalkan pengeluaran gas 88rb tadi")
        assert "tidak bisa menghapusnya" in no and "buka Keuangan, ketuk barisnya, lalu Batalkan" in no
        no = await phone.says("pengeluaran gas 88rb kecatat dua kali")
        assert "tidak bisa kuubah" in no and "buka Keuangan, ketuk barisnya, lalu Batalkan" in no
    assert (await books())[2] == 1


async def test_yesterdays_purchase_is_asked_with_its_day(phone, session_factory, cafe):  # noqa: F811
    with picks(cost(88000)):
        assert "untuk tanggal" in await phone.says("kemarin beli gas 88rb")
    await phone.says("ya")
    async with session_factory() as s:
        await _tenant(s, cafe.id)
        at = (await s.execute(select(Expense.occurred_at))).scalar_one()
    assert timedelta(hours=23) < datetime.now(timezone.utc) - at < timedelta(hours=25)


async def test_an_order_only_with_the_amounts_that_were_said(phone):  # noqa: F811
    order = ("draft_purchase_order", {"supplier_name": "Toko Jaya", "lines": [{"item_name": "gula aren", "quantity": 10}]})
    with picks(order), patch.dict(TOOL_EXECUTORS, draft_purchase_order=AsyncMock(return_value={"drafted": False, "reason": "supplier_not_found"})) as tools:
        assert "Belum ada pesanan" in await phone.says("pesan gula ke toko jaya")
        assert "Belum ada pesanan" in await phone.says("jangan pesan gula 10 kg ke toko jaya")
        assert not tools["draft_purchase_order"].await_count
        await phone.says("pesan gula aren 10 kg ke toko jaya")
        assert tools["draft_purchase_order"].await_count == 1


# ── 10, 16. what the owner is told ────────────────────────────────────────


async def test_the_fourth_thing_is_named(phone, books):  # noqa: F811
    with picks(("get_stock", {"item_name": "gula aren"}), ("get_sales_summary", {"period": "today"}), ("get_low_stock", {}), cost(88000)):
        reply = await phone.says("stok gula aren, jualan hari ini, yang mau habis, beli gas 88rb")
    assert "Belum kukerjakan: pengeluaran gas" in reply and (await books())[2] == 0


async def test_the_first_of_two_fails(phone, books):  # noqa: F811
    broken = AsyncMock(side_effect=RuntimeError("no database"))
    with picks(("get_stock", {"item_name": "gula aren"}), cost(88000)), patch.dict(TOOL_EXECUTORS, get_stock=broken):
        reply = await phone.says("stok gula aren? eh beli gas 88rb")
    assert "Belum ada yang kucatat" in reply and "asbor" not in reply and (await books())[2] == 0


# ── 11. yes and no ───────────────────────────────────────────────────────────


@pytest.mark.parametrize("words", [
    "jangan disimpan ya", "tidak usah ya", "ga jadi ya", "ok batal", "gajadi", "yaudah batal aja", "simpan jangan", "ya jangan", "gak usah disimpan", "ngga jadi deh",
    "batalin aja notanya", "tak payah", "stop", "cancel please", "no thanks", "never mind", "don't save it", "👎", "jgn dicatat", "ga usah dong kak", "hapus aja foto ini",
])
def test_a_clear_no(words):
    assert classify_reply_keyword(words) == "deny"


@pytest.mark.parametrize("words", [
    "jangan batal", "ga jadi dibatalkan", "jangan dihapus ya", "tidak salah", "bukan itu", "jangan lupa simpan", "ya salah", "belum", "nanti aja ya", "ga ada gula", "jangan 3 kg tapi 4 kg",
])
def test_not_a_clear_no_and_not_a_yes(words):
    assert classify_reply_keyword(words) == "other"


@pytest.mark.parametrize("ok", ["ok", "boleh", "sip", "👍"])
async def test_ok_to_something_else_saves_no_nota(phone, books, ok):  # noqa: F811
    await phone.photo(nota("Toko Jaya", 4))
    with (picks(("clarify", {"reply": "Mau kubuatkan ringkasan minggu ini?"})),
          patch("app.ai.vision.revise_parse", new=AsyncMock(return_value={"unrelated": True, "parsed": {}}))):
        assert "belum disimpan: balas *YA*" in await phone.says("kamu bisa apa aja sih")
    reply = await phone.says(ok)
    assert await books() == (7, 0, 0, 0, 1) and "Nota Toko Jaya" in reply and "belum disimpan" in reply
    await phone.says(ok)                                                # now it is the answer to exactly that
    assert await books() == (11, 1, 1, 1, 0)


async def test_ya_after_an_error_is_not_about_the_nota(phone, books):  # noqa: F811
    await phone.photo(nota("Toko Jaya", 4))
    with patch("app.ai.vision.revise_parse", new=AsyncMock(side_effect=RuntimeError("down"))):
        await phone.says("omzet minggu ini gimana")
    assert "belum disimpan" in await phone.says("ya") and (await books())[2] == 0


async def test_a_photo_and_a_change_wait_beside_each_other(phone, books):  # noqa: F811
    await phone.photo(nota("Toko Jaya", 4))
    with (picks(stock_call(5)), patch("app.ai.vision.revise_parse", new=AsyncMock(return_value={"unrelated": True, "parsed": {}}))):
        await phone.says("gula aren nambah 5 kg")
    reply = await phone.says("ya")                                      # the change was asked last
    assert (await books())[:3] == (12, 0, 0) and "masih menunggu" in reply and "Toko Jaya" in reply
    await phone.says("ya")
    assert (await books())[:3] == (16, 1, 1)


# ── 15. the question that came before the café was chosen ────────────────────


@pytest.fixture
async def second_cafe(session_factory, cafe):  # noqa: F811
    async with session_factory() as s:
        other = Business(name="Warung Dua", owner_phone=f"62896{uuid.uuid4().int % 10**8:08d}",
                         extra_owner_numbers=[{"name": "Anak", "phone": cafe.owner_phone, "added_at": "2026-12-01T00:00:00+00:00"}])
        s.add(other)
        await s.commit()
    yield other
    processor._held_questions.clear()
    async with session_factory() as s:
        await s.delete(await s.get(Business, other.id))
        await s.commit()


async def test_the_first_question_is_answered_after_the_choice(phone, second_cafe):  # noqa: F811
    with picks(("get_stock", {"item_name": "gula aren"})):
        assert "Kopi Foto" in await phone.says("stok gula aren berapa")
        answered = await phone.says("kopi foto")
        assert "Gula Aren" in answered and "7 kg" in answered.replace("\u00a0", " ")
        assert "Kopi Foto" in await phone.says("ganti toko")
        assert (await phone.says("kopi foto")).startswith("Oke, sekarang pakai data")


async def test_a_greeting_is_not_kept(phone, second_cafe):  # noqa: F811
    await phone.says("halo kak")
    assert (await phone.says("1")).startswith("Oke, sekarang pakai data")
