"""Several changes typed one after another before the first is answered (siap-wa, after the second review):
one open question lists them all, one YA books every one of them once, and none leaves without a word."""
from datetime import datetime, timedelta, timezone
from decimal import Decimal
from unittest.mock import AsyncMock, patch

import pytest
from sqlalchemy import select

from app.ai.gemini import QuotaExhausted
from app.ai.tools import TOOL_EXECUTORS
from app.models import Expense, PendingConfirmation
from app.services.receipts import classify_reply_keyword
from tests.test_wa_asks_first import ago, cost, moves, picks, shelf, stock_call  # noqa: F401
from tests.test_wa_photo_road import SECOND, _tenant, books, cafe, nota, phone, session_factory  # noqa: F401


@pytest.fixture
def waiting(session_factory, cafe):  # noqa: F811
    """The open questions, or (with `age`) all of them made that much older."""
    async def run(age: timedelta | None = None):
        async with session_factory() as s:
            await _tenant(s, cafe.id)
            rows = (await s.execute(select(PendingConfirmation))).scalars().all()
            if age:
                for r in rows:
                    moved = {k: (datetime.fromisoformat(r.payload[k]) - age).isoformat() for k in ("read_out_at", "asked_at")}
                    r.payload = {**r.payload, **moved, "changes": [{**c, "at": (datetime.fromisoformat(c["at"]) - age).isoformat()} for c in r.payload["changes"]]}
                    r.expires_at -= age
                await s.commit()
            return [r.payload for r in rows]
    return run


@pytest.fixture
async def three(phone, shelf):  # noqa: F811
    """Sugar +5, milk +10, eggs +2, typed in a row; the last answer."""
    await shelf("Susu UHT", 40, "liter")
    await shelf("Telur Ayam", 4)
    for words, call in (("gula aren nambah 5 kg", stock_call(5)), ("susu uht nambah 10 liter", stock_call(10, "susu uht")),
                        ("telur ayam nambah 2 kg", stock_call(2, "telur ayam"))):
        with picks(call):
            reply = await phone.says(words)
    return reply


async def three_items(shelf):  # noqa: F811
    return await shelf("Gula Aren"), await shelf("Susu UHT"), await shelf("Telur Ayam")


async def test_one_question_lists_all_and_one_ya_books_all(phone, shelf, three, waiting):  # noqa: F811
    assert "*12 kg*" in three and "*50 liter*" in three and "*6 kg*" in three and three.count("Balas *YA*") == 1
    assert len(await waiting()) == 1 and await three_items(shelf) == (7, 40, 4)
    done = await phone.says("ya")
    assert await three_items(shelf) == (12, 50, 6)
    assert all(name in done for name in ("Gula Aren", "Susu UHT", "Telur Ayam"))
    await phone.says("ya")
    assert await three_items(shelf) == (12, 50, 6)


async def test_seven_costs_of_yesterday(phone, books, session_factory, cafe):  # noqa: F811
    things = {"gas": 90000, "telur": 55000, "galon": 20000, "sabun": 15000, "tisu": 12000, "es batu": 10000, "parkir": 5000}
    for what, amount in things.items():
        with picks(cost(amount, what)):
            await phone.says(f"kemarin beli {what} {amount}")
    done = await phone.says("ya")
    assert (await books())[2] == 7 and (await books())[4] == 0 and all(what in done for what in things)


@pytest.mark.parametrize("words", ["yang telur jangan", "telur ayam batal", "ya, tapi telur jangan", "yang 3 jangan", "nomor 3 gausah", "ya kecuali telur", "telur ayam ga jadi ya", "yang terakhir batalin"])
async def test_a_no_to_one_of_them(phone, shelf, three, words):  # noqa: F811
    reply = await phone.says(words)
    assert "Telur Ayam" in reply.split("\n")[0] and "Balas *YA*" in reply and "*12 kg*" in reply and "*50 liter*" in reply and "*6 kg*" not in reply
    assert await three_items(shelf) == (7, 40, 4)
    await phone.says("ya")
    assert await three_items(shelf) == (12, 50, 4)


@pytest.mark.parametrize("words", ["gula aren 6 kg", "eh gula aren 6 kg bukan 5 kg", "gula arennya 6000 gram", "yang 1 harusnya 6 kg", "ya, gula aren 6 kg"])
async def test_another_figure_for_one_of_them(phone, shelf, three, words):  # noqa: F811
    reply = await phone.says(words)
    assert "Ditambah 6 kg, jadi *13 kg*" in reply and "*50 liter*" in reply and await shelf("Gula Aren") == 7
    await phone.says("ya")
    assert await three_items(shelf) == (13, 50, 6)


async def test_two_answers_in_one_message(phone, shelf, three):  # noqa: F811
    reply = await phone.says("telur jangan, gula aren 6 kg")
    assert "*13 kg*" in reply and "*6 kg*" not in reply
    await phone.says("ya")
    assert await three_items(shelf) == (13, 50, 4)


@pytest.mark.parametrize("words", ["yang itu jangan", "ya yang gula aren aja", "6 kg", "gula aren sama telur ayam 6 kg", "telur jangan 2 kg", "yang 9 jangan", "gula aren jangan sampe kelupaan dong"])
async def test_not_sure_which_one_so_it_asks(phone, shelf, three, words):  # noqa: F811
    with picks(("clarify", {"reply": "Gimana?"})):
        reply = await phone.says(words)
    assert "Yang mana" in reply and all(x in reply for x in ("*12 kg*", "*50 liter*", "*6 kg*")), reply
    await phone.says("ya")
    assert await three_items(shelf) == (12, 50, 6)


async def test_no_to_all_names_them(phone, shelf, three, waiting):  # noqa: F811
    reply = await phone.says("batal")
    assert all(name in reply for name in ("Gula Aren", "Susu UHT", "Telur Ayam")) and "Tidak ada yang berubah" in reply
    assert await waiting() == [] and await three_items(shelf) == (7, 40, 4)


async def test_the_last_one_taken_off_leaves_nothing(phone, waiting):  # noqa: F811
    with picks(stock_call(5)):
        await phone.says("gula aren nambah 5 kg")
    assert "Tidak ada yang berubah" in await phone.says("gula aren jangan") and await waiting() == []


async def test_one_is_no_longer_true_at_the_ya(phone, shelf, moves, three):  # noqa: F811
    await moves("Susu UHT", 24, "purchase")
    reply = await phone.says("ya")
    assert await three_items(shelf) == (12, 64, 6)
    assert "Gula Aren" in reply and "Telur Ayam" in reply and "sekarang 64 liter" in reply and "*74 liter*" in reply and "belum kucatat" in reply
    await phone.says("ya")
    assert await three_items(shelf) == (12, 74, 6)


async def test_one_cannot_be_done_any_more_at_the_ya(phone, shelf, moves):  # noqa: F811
    with picks(stock_call(5)):
        await phone.says("gula aren kepake 5 kg")
    with picks(cost(90000)):
        await phone.says("kemarin beli gas 90rb")
    await moves("Gula Aren", -4, "sale")
    reply = await phone.says("ya")
    assert "90.000" in reply and "Gula Aren" in reply and "tidak bisa" in reply.lower() and await shelf("Gula Aren") == 3


async def test_the_same_item_twice_adds_up_and_says_so(phone, shelf):  # noqa: F811
    for words, number in (("gula aren nambah 5 kg", 5), ("gula aren nambah 3 kg", 3)):
        with picks(stock_call(number)):
            reply = await phone.says(words)
    assert "*12 kg*" in reply and "*15 kg*" in reply
    await phone.says("ya")
    assert await shelf("Gula Aren") == 15


async def test_the_same_line_sent_again_is_written_once_and_that_is_said(phone, shelf, waiting):  # noqa: F811
    with picks(stock_call(5)):
        await phone.says("gula aren nambah 5 kg")
        reply = await phone.says("gula aren nambah 5 kg")
    assert "sudah ada di daftar" in reply and len((await waiting())[0]["changes"]) == 1
    await phone.says("ya")
    assert await shelf("Gula Aren") == 12


async def test_the_oldest_is_over_an_hour_old(phone, shelf, waiting):  # noqa: F811
    await shelf("Susu UHT", 40, "liter")
    with picks(stock_call(5)):
        await phone.says("gula aren nambah 5 kg")
    await waiting(age=timedelta(minutes=70))
    with picks(stock_call(3, "susu uht")):
        reply = await phone.says("susu uht nambah 3 liter")
    assert "*12 kg*" in reply and "kamu tulis" in reply and "*43 liter*" in reply
    await phone.says("ya")
    assert (await shelf("Gula Aren"), await shelf("Susu UHT")) == (12, 43)


async def test_one_of_days_ago_is_let_go_by_name(phone, shelf, waiting):  # noqa: F811
    await shelf("Susu UHT", 40, "liter")
    with picks(stock_call(5)):
        await phone.says("gula aren nambah 5 kg")
    await waiting(age=timedelta(days=2))
    with picks(stock_call(3, "susu uht")):
        reply = await phone.says("susu uht nambah 3 liter")
    assert "Gula Aren" in reply and "kulepas" in reply
    await phone.says("ya")
    assert (await shelf("Gula Aren"), await shelf("Susu UHT")) == (7, 43)


async def test_a_full_list_names_what_did_not_fit(phone, books):  # noqa: F811
    from app.services.pending_changes import MOST_WAITING

    for i in range(MOST_WAITING + 1):
        with picks(cost(10000 + i * 1000, f"barang{'abcdefghijklmnopqrstuvwxyz'[i]}")):
            reply = await phone.says(f"kemarin beli barang{'abcdefghijklmnopqrstuvwxyz'[i]} {10000 + i * 1000}")
    assert "belum masuk daftar" in reply and f"{10 + MOST_WAITING}.000" in reply and len(reply) < 3500
    assert len(await phone.says("ya")) < 3500 and (await books())[2] == MOST_WAITING


async def test_two_phones_each_have_their_own_list(phone, shelf, cafe):  # noqa: F811
    await shelf("Susu UHT", 40, "liter")
    with picks(stock_call(5)):
        await phone.says("gula aren nambah 5 kg")
    with picks(stock_call(3, "susu uht")):
        reply = await phone.says("susu uht nambah 3 liter", sender=SECOND)
    assert "Gula" not in reply
    await phone.says("ya")
    assert (await shelf("Gula Aren"), await shelf("Susu UHT")) == (12, 40)
    await phone.says("ya", sender=SECOND)
    assert (await shelf("Gula Aren"), await shelf("Susu UHT")) == (12, 43)


async def test_a_photo_between_two_changes(phone, books, shelf):  # noqa: F811
    await shelf("Susu UHT", 40, "liter")
    with picks(stock_call(5)):
        await phone.says("gula aren nambah 5 kg")
    await phone.photo(nota("Toko Jaya", 4))
    with (picks(stock_call(3, "susu uht")), patch("app.ai.vision.revise_parse", new=AsyncMock(return_value={"unrelated": True, "parsed": {}}))):
        reply = await phone.says("susu uht nambah 3 liter")
    assert "*12 kg*" in reply and "*43 liter*" in reply
    reply = await phone.says("ya")
    assert await shelf("Gula Aren") == 12 and await shelf("Susu UHT") == 43 and (await books())[2] == 0 and "Toko Jaya" in reply
    await phone.says("ya")
    assert await shelf("Gula Aren") == 16 and (await books())[2] == 1


async def test_a_sure_order_in_between_is_booked_and_the_list_stays(phone, books, shelf, three):  # noqa: F811
    with picks(cost(20000, "es batu")):
        reply = await phone.says("beli es batu 20rb")
    assert (await books())[2] == 1 and "Telur Ayam" in reply and "belum disimpan" in reply
    await phone.says("ya")
    assert await three_items(shelf) == (12, 50, 6)


async def test_a_change_survives_when_another_part_of_the_message_fails(phone, shelf):  # noqa: F811
    broken = AsyncMock(side_effect=RuntimeError("no database"))
    with picks(stock_call(5), ("get_sales_summary", {"period": "today"})), patch.dict(TOOL_EXECUTORS, get_sales_summary=broken):
        reply = await phone.says("gula aren nambah 5 kg, penjualan hari ini berapa")
    assert "*12 kg*" in reply and "penjualan" in reply and "gagal" in reply
    await phone.says("ya")
    assert await shelf("Gula Aren") == 12


async def test_a_cost_is_booked_on_the_day_it_was_typed(phone, session_factory, cafe, waiting):  # noqa: F811
    with picks(cost(176000)):
        reply = await phone.says("beli gas 2 tabung 88rb")
    assert "2 x 88.000" in reply and "176.000" in reply
    await waiting(age=timedelta(minutes=50))
    await phone.says("ya")
    async with session_factory() as s:
        await _tenant(s, cafe.id)
        e = (await s.execute(select(Expense))).scalar_one()
    assert e.amount == Decimal(176000) and timedelta(minutes=49) < datetime.now(timezone.utc) - e.occurred_at < timedelta(minutes=52)


async def test_the_server_before_this_one_lets_the_question_go(phone, session_factory, cafe):  # noqa: F811
    """It deletes a question whose time is over and answers "ya" in a normal sentence; on any other it breaks."""
    with picks(stock_call(5)):
        await phone.says("gula aren nambah 5 kg")
    async with session_factory() as s:
        await _tenant(s, cafe.id)
        row = (await s.execute(select(PendingConfirmation))).scalar_one()
    assert row.kind == "chat_change" and row.expires_at < datetime.now(timezone.utc)
    assert "✅" in await phone.says("ya")


# ── what is said ─────────────────────────────────────────────────────────────


async def test_nothing_waits_does_not_speak_of_a_photo(phone):  # noqa: F811
    for words in ("ya", "batal"):
        reply = await phone.says(words)
        assert "menunggu" in reply and "foto" not in reply


@pytest.mark.parametrize("words", ["skip aja", "ndak usah", "tolak", "bukan nota ini", "jangan dicatat dulu", "skip", "tolak aja", "ndak jadi"])
def test_more_ways_to_say_no(words):
    assert classify_reply_keyword(words) == "deny"


@pytest.mark.parametrize(("words", "told"), [("beli gas 88rb", True), ("gula aren abis", True), ("jualan hari ini berapa", False), ("beli gas 88rb udah kucatat belum?", False),
                                               ("stok gula aren brp, tadi beli lap 61rb", True)])
async def test_no_quota_says_that_the_cost_was_not_booked(phone, words, told):  # noqa: F811
    with patch("app.ai.router.force_tool_call", new=AsyncMock(side_effect=QuotaExhausted(daily=False))):
        reply = await phone.says(words)
    assert ("belum kucatat" in reply) is told, reply
