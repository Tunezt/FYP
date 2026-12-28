"""Small words and numbers that made the owner stop and think (siap-kata): whole rupiah on WhatsApp, "telur jangan"
right after the eggs were booked, a wrong PIN, what is alike on a nota, and the first days of a café.

Whole road where there is one: gateway webhook to database, or the API the page asks."""
import re
from datetime import datetime, timedelta, timezone
from decimal import Decimal
from types import SimpleNamespace
from unittest.mock import AsyncMock, patch

import pytest
from sqlalchemy import select, update

from app.ai.composer import compose_reply
from app.ai.reply_format import build_reply_spec, fmt_rp, whole_rp
from app.models import Business, Order
from app.services.invoice_draft import match_item
from tests.test_reversal_screen import _auth, _set_tenant, client, engine, shop  # noqa: F401
from tests.test_wa_asks_first import cost, moves, picks, shelf, stock_call  # noqa: F401
from tests.test_wa_photo_road import books, cafe, phone, session_factory  # noqa: F401

# ── whole rupiah ─────────────────────────────────────────────────────────────


@pytest.mark.parametrize(("value", "lang", "said"), [
    ("3201263.95", "id", "Rp 3.201.264"), ("3201263.95", "en", "Rp 3,201,264"), ("178437.5", "id", "Rp 178.438"), (178437.5, "en", "Rp 178,438"),
    ("-178437.5", "id", "-Rp 178.438"), ("0.4", "id", "Rp 0"), ("-0.4", "id", "Rp 0"), ("35000", "id", "Rp 35.000"), (None, "id", "Rp 0"),
])
def test_an_amount_on_whatsapp_is_whole_rupiah(value, lang, said):
    assert fmt_rp(value, lang) == said


@pytest.mark.parametrize(("written", "sent"), [
    ("Paling laku *Rp 3.201.263,95* ya", "Paling laku *Rp 3.201.264* ya"), ("Sales were *Rp 3,201,263.95*.", "Sales were *Rp 3,201,264*."),
    ("Rp 178437.5 saja", "Rp 178438 saja"), ("-Rp 25.000,49", "-Rp 25.000"), ("Rp\u00a0999.999,50.", "Rp\u00a01.000.000."),
    ("sekitar Rp 1,5 juta", "sekitar Rp 1,5 juta"), ("Rp 1.250.000", "Rp 1.250.000"), ("Rp 12,500", "Rp 12,500"), ("12,5% dari Rp 88.000", "12,5% dari Rp 88.000"),
])
def test_a_model_that_writes_cents_is_rounded(written, sent):
    assert whole_rp(written) == sent


async def test_the_best_sellers_have_no_cents(cafe):  # noqa: F811
    facts = {"period": "this_month", "revenue": 3379701.45, "transactions": 41, "top_items": [
        {"name": "Nasi Kuning", "quantity": 120, "revenue": 3201263.95}, {"name": "Es Teh", "quantity": 30, "revenue": 178437.5}]}
    with patch("app.ai.composer.generate_text", new=AsyncMock(return_value="Omzet bulan ini *Rp 3.379.701,45*.")):
        reply = await compose_reply(cafe, "yang paling laku bulan ini apa", "get_sales_summary", facts)
    assert build_reply_spec("get_sales_summary", facts, "yang paling laku bulan ini apa", "id") is not None
    assert "3.201.264" in reply.replace("\u00a0", " ") and "178.438" in reply
    assert not re.search(r"\d,\d{1,2}\b(?!%)", reply), reply


# ── "telur jangan", right after the eggs were booked ─────────────────────────

THREE = "gula aren nambah 5 kg, telur tinggal 2, sama beli lampu 20rb"


@pytest.fixture
async def eggs_booked(phone, shelf):  # noqa: F811
    """One message: eggs and lamps are plain and go into the books, the sugar is asked."""
    await shelf("Telur Ayam", 4)
    with picks(stock_call(5, kind="added"), stock_call(2, "telur"), cost(20000, "beli lampu")):
        asked = await phone.says(THREE)
    assert await shelf("Telur Ayam") == 2 and "Ditambah 5 kg" in asked


@pytest.mark.parametrize("words", ["telur jangan", "lampunya 25rb, telur jangan", "yang telur ga jadi"])
async def test_a_no_to_what_was_just_booked_says_so_and_how_to_put_it_right(phone, shelf, eggs_booked, words):  # noqa: F811
    reply = await phone.says(words)
    assert "tidak ada yang kuubah" not in reply and "tidak ada di daftar" not in reply
    assert "*Telur Ayam* tadi sudah kucatat (-2 kg), sekarang *2 kg*" in reply
    assert "Ditambah 5 kg" in reply and "Balas *YA*" in reply                       # the sugar is still open
    assert ("Pengeluaran *Rp 20.000* (beli lampu) tadi sudah tercatat." in reply) is ("lampu" in words)
    if "lampu" in words:
        assert "Pengeluaran yang salah bisa dibatalkan di dashboard: buka Keuangan, ketuk barisnya, lalu Batalkan." in reply
    way_back = re.search(r"tulis: \*(stok telur ayam jadi 4 kg)\*", reply)[1]
    with picks(stock_call(4, "telur ayam")):
        await phone.says(way_back)                                                  # and that sentence works
    assert await shelf("Telur Ayam") == 4 and await shelf("Gula Aren") == 7
    await phone.says("ya")
    assert await shelf("Gula Aren") == 12


async def test_the_way_back_keeps_what_was_sold_since(phone, shelf, moves, eggs_booked):  # noqa: F811
    await moves("Telur Ayam", -1, "sale")
    reply = await phone.says("telur jangan")
    assert "sekarang *1 kg*" in reply and "*stok telur ayam jadi 3 kg*" in reply


async def test_what_an_earlier_message_booked_is_not_named_as_from_this_one(phone, shelf):  # noqa: F811
    from tests.test_wa_photo_road import asyncio

    with picks(cost(88000, "gas")):
        await phone.says("beli gas 88rb")
    await asyncio.sleep(1.2)
    with picks(stock_call(5, kind="added")):
        await phone.says("gula aren nambah 5 kg")
    assert "Tidak ada yang berubah" in (reply := await phone.says("batal")) and "88.000" not in reply


@pytest.mark.parametrize("words", ["ga jadi", "batal", "gula aren jangan"])
async def test_a_no_to_the_question_names_what_the_same_message_booked(phone, shelf, eggs_booked, words):  # noqa: F811
    reply = await phone.says(words)
    assert "Tidak ada yang berubah" not in reply and "Gula Aren +5 kg" in reply and "ini *sudah* tercatat" in reply
    assert "*Telur Ayam*" in reply and "Rp 20.000" in reply
    assert await shelf("Telur Ayam") == 2 and await shelf("Gula Aren") == 7


async def test_a_no_when_nothing_waits_any_more(phone, shelf):  # noqa: F811
    await shelf("Telur Ayam", 4)
    with picks(stock_call(2, "telur")):
        await phone.says("telur tinggal 2")
    with picks(stock_call(2, "telur")):
        reply = await phone.says("eh yang telur tadi jangan")
    assert "Belum ada yang kucatat" not in reply and "sekarang *2 kg*" in reply and "*stok telur ayam jadi 4 kg*" in reply
    with picks(cost(88000, "gas")):
        await phone.says("beli gas 88rb")
        reply = await phone.says("gas jangan")
    assert "Belum ada yang kucatat" not in reply and "Rp 88.000" in reply and "Keuangan" in reply


async def test_an_expense_that_was_cancelled_on_the_dashboard_is_not_in_the_books_any_more(phone, session_factory, cafe):  # noqa: F811
    from app.models import Expense
    from app.services.expenses import cancel_expense

    with picks(cost(88000, "gas")):
        await phone.says("beli gas 88rb")
        async with session_factory() as s:
            await _set_tenant(s, cafe.id)
            await cancel_expense(s, cafe, (await s.execute(select(Expense.id))).scalar_one())
            await s.commit()
        reply = await phone.says("gas jangan")
    assert reply.replace("\u00a0", " ") == "Belum ada yang kucatat.\n\nPengeluaran Rp 88.000 juga tidak ada di catatan 7 hari terakhir."


async def test_a_count_that_was_right_already_is_no_change_to_put_right(phone, shelf):  # noqa: F811
    await shelf("Telur Ayam", 2)
    with picks(stock_call(5, kind="added"), stock_call(2, "telur"), cost(20000, "beli lampu")):
        await phone.says(THREE)
    reply = await phone.says("telur jangan")
    assert "tidak ada yang kuubah" in reply and "0 kg)" not in reply and "jadi 2 kg" not in reply
    assert "*Telur Ayam*" not in (reply := await phone.says("batal")) and "Rp 20.000" in reply


async def test_what_was_never_booked_is_still_not_on_the_list(phone, eggs_booked):  # noqa: F811
    assert "tidak ada di daftar" in await phone.says("sabun jangan")


async def test_a_change_of_yesterday_is_no_answer_to_a_no_of_today(phone, shelf, session_factory, cafe):  # noqa: F811
    from sqlalchemy import text

    await shelf("Telur Ayam", 4)
    with picks(stock_call(2, "telur")):
        await phone.says("telur tinggal 2")
    async with session_factory() as s:
        await _set_tenant(s, cafe.id)
        # The ledger is append-only for the app; the test moves the message itself back in time instead.
        booked = (await s.execute(text("select max(created_at) from stock_movements where source_type = 'whatsapp'"))).scalar_one()
    later = SimpleNamespace(now=lambda tz=None: booked + timedelta(hours=2))
    with patch("app.services.pending_changes.datetime", later), picks(stock_call(2, "telur")):
        reply = await phone.says("telur jangan")
    assert "Belum ada yang kucatat" in reply


# ── "mirip dengan" ───────────────────────────────────────────────────────────

SHELF = ["Americano", "Biji Arabica", "Bubuk Matcha", "Cappuccino", "Croissant", "Cup Plastik 16oz", "Es Kopi Susu", "Gula Aren", "Kopi Arabica (cup)",
         "Matcha Latte", "Nasi Goreng Spesial", "Pisang Goreng Keju", "Roti Bakar Coklat", "Susu UHT", "Teh Hitam", "Teh Tarik", "Telur Ayam"]
SHELF_EN = ["16oz Cold Cups", "Arabica Beans", "Black Tea Leaves", "Butter Croissant", "Chocolate Toast", "Crispy Cheese Banana", "Free-Range Eggs",
            "Fresh UHT Milk", "House Fried Rice", "Matcha Powder", "Palm Sugar"]


@pytest.mark.parametrize(("read", "alike", "shelf_"), [
    ("Kantong kresek", None, SHELF), ("Tisu gulung", None, SHELF), ("Sabun cuci piring", None, SHELF), ("Galon air mineral", None, SHELF), ("Plastic bags", None, SHELF_EN),
    ("Gula pasir", "Gula Aren", SHELF), ("Susu bubuk", "Susu UHT", SHELF), ("Teh melati", "Teh Hitam", SHELF), ("Telor ayam kampung", "Telur Ayam", SHELF), ("Matcha bubuk", "Bubuk Matcha", SHELF),
    ("Brown sugar", "Palm Sugar", SHELF_EN),
])
async def test_only_what_is_alike_is_suggested(read, alike, shelf_):
    item, near = await match_item(None, read, [SimpleNamespace(name=n) for n in shelf_])
    if alike is None:
        assert item is None and near == []
    else:
        assert alike in [*near, *([item.name] if item else [])], near


# ── a wrong PIN ──────────────────────────────────────────────────────────────


@pytest.mark.parametrize("what", ["void", "refund"])
async def test_the_owner_with_a_wrong_pin_hears_that_it_is_wrong(client, shop, what):  # noqa: F811
    path, wrong = f"orders/{shop['evening']}/{what}", {"manager_pin": "9999"}
    r = await client.post(f"/api/{path}", json=wrong, headers=_auth(shop["ownertok"]))
    assert r.status_code == 403 and r.json()["detail"].startswith("PIN salah") and "minta" not in r.json()["detail"]
    r = await client.post(f"/pos/{path}", json=wrong, headers=_auth(shop["postok"]))
    assert r.status_code == 403 and "minta pemilik atau manajer" in r.json()["detail"]       # a cashier does have to ask
    assert (await client.post(f"/api/{path}", json={"manager_pin": "1234"}, headers=_auth(shop["ownertok"]))).status_code == 200


# ── the first days ───────────────────────────────────────────────────────────


async def test_the_trend_says_which_days_were_before_the_first_sale(client, session_factory, shop):  # noqa: F811
    async def before():
        days = (await client.get("/api/sales-trend?days=30", headers=_auth(shop["ownertok"]))).json()
        return [d["before_first_sale"] for d in days]

    assert await before() == [False] * 30                            # sold since September
    now = datetime.now(timezone.utc)
    async with session_factory() as s:
        await _set_tenant(s, shop["bid"])
        await s.execute(update(Order).where(Order.id != shop["late"]).values(status="voided"))
        await s.execute(update(Order).where(Order.id == shop["late"]).values(sold_at=now - timedelta(days=1)))
        await s.commit()
    assert await before() == [True] * 28 + [False] * 2               # a voided test sale is no first sale
    async with session_factory() as s:
        await _set_tenant(s, shop["bid"])
        await s.execute(update(Order).values(status="voided"))
        await s.commit()
    assert await before() == [True] * 30


async def test_the_overview_knows_what_is_done_of_the_first_steps(client, session_factory, shop):  # noqa: F811
    from app.services.shifts import open_shift

    async def seen():
        o = (await client.get("/api/overview", headers=_auth(shop["ownertok"]))).json()
        return o["ever_sold"], o["till_opened"]

    assert await seen() == (True, True)
    async with session_factory() as s:
        await _set_tenant(s, shop["bid"])
        await s.execute(update(Order).values(status="voided"))
        await s.commit()
    assert await seen() == (False, False)
    async with session_factory() as s:
        await _set_tenant(s, shop["bid"])
        await open_shift(s, business_id=shop["bid"], staff_id=shop["sari"], opening_float=Decimal(100000))
        await s.commit()
    assert await seen() == (False, True)
    async with session_factory() as s:
        assert (await s.execute(select(Business.id).where(Business.id == shop["bid"]))).scalar_one() == shop["bid"]
