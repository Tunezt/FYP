"""The open list of changes (siap-wa, after the third review): the figures it shows are the ones of now and the ones
a YA books, an everyday correction changes the line it names, and a no to something else touches nothing."""
import re
from datetime import timedelta
from decimal import Decimal
from unittest.mock import AsyncMock, patch

import pytest

from tests.test_wa_asks_first import ago, cost, moves, picks, shelf, stock_call  # noqa: F401
from tests.test_wa_one_after_another import waiting  # noqa: F401
from tests.test_wa_photo_road import SECOND, books, cafe, nota, phone, session_factory  # noqa: F401

TALK = ("clarify", {"reply": "Gimana?"})


@pytest.fixture
def tells(phone):  # noqa: F811
    """`await tells("gula aren nambah 5 kg", stock_call(5))`: the message, and what the model makes of it if it is asked."""
    async def run(words, *calls, sender=None, sent_at=None):
        with picks(*(calls or (TALK,))):
            await phone.send(sender, type="text", text=words, sent_at=sent_at)
        return phone.got[-1]
    return run


@pytest.fixture
async def costs(tells):
    """Gas 90.000, eggs 55.000 and lamps 20.000 on the list."""
    for what, amount in (("gas", 90), ("telur ayam", 55), ("lampu", 20)):
        reply = await tells(f"kemarin beli {what} {amount}rb", cost(amount * 1000, what))
    return reply


async def booked(books):  # noqa: F811
    return (await books())[2]


async def on_the_list(waiting):  # noqa: F811
    rows = await waiting()
    return [(c.get("description") or c["item"], int(Decimal(c["amount"]))) for r in rows for c in r["changes"]]


# ── what is shown is what is booked ──────────────────────────────────────────


async def test_a_count_after_a_sale_is_the_stock_that_was_counted(shelf, moves, tells):  # noqa: F811
    await tells("gula aren kayaknya sisa 6 kg", stock_call(6))
    await moves("Gula Aren", -2, "sale")
    reply = await tells("barusan kuhitung, gula aren sisa 4,5 kg", stock_call(4.5))
    assert "*4,5 kg*" in reply
    await tells("ya")
    assert await shelf("Gula Aren") == 4.5


async def test_a_count_after_a_delivery_and_a_sale(shelf, moves, tells):  # noqa: F811
    await tells("gula aren nambah 5 kg", stock_call(5))
    await moves("Gula Aren", -2, "sale")
    reply = await tells("gula aren abis kuhitung sisa 6 kg", stock_call(6))
    assert "sekarang 5 kg. Ditambah 5 kg, jadi *10 kg*" in reply and "*6 kg*" in reply
    await tells("ya")
    assert await shelf("Gula Aren") == 6


@pytest.mark.parametrize("then", ["telur dateng 2 kg", "telur jangan", "9 jangan", "makasih ya", "halo"])
async def test_what_was_sold_since_a_count_comes_off_it_wherever_the_list_is_shown(shelf, moves, tells, then):  # noqa: F811
    await shelf("Telur Ayam", 4)
    await tells("gula aren kayaknya sisa 6 kg", stock_call(6))
    await tells("telur ayam nambah 1 kg", stock_call(1, "telur ayam"))
    await moves("Gula Aren", -2, "sale")
    reply = await tells(then, stock_call(2, "telur ayam") if "dateng" in then else TALK)
    assert re.search(r"sekarang 5 kg\. Diganti jadi \*4 kg\*|Gula Aren 5 → 4 kg", reply) and not re.search(r"Gula Aren\*? (sekarang )?7", reply), reply
    await tells("ya")
    assert await shelf("Gula Aren") == 4


async def test_the_same_count_after_a_sale_is_a_new_count(shelf, moves, tells):  # noqa: F811
    await tells("gula aren kayaknya sisa 6 kg", stock_call(6))
    await moves("Gula Aren", -2, "sale")
    reply = await tells("gula aren kayaknya sisa 6 kg", stock_call(6))
    assert "tidak kutulis dua kali" not in reply
    await tells("ya")
    assert await shelf("Gula Aren") == 6


async def test_an_old_list_is_shown_with_the_stock_of_now(shelf, moves, tells, waiting):  # noqa: F811
    await tells("gula aren kayaknya sisa 6 kg", stock_call(6))
    await moves("Gula Aren", -2, "sale")
    await waiting(age=timedelta(minutes=70))
    reply = await tells("ya")
    assert "sekarang 5 kg. Diganti jadi *4 kg*" in reply and await shelf("Gula Aren") == 5
    await tells("ya")
    assert await shelf("Gula Aren") == 4


async def test_two_phones_on_one_item(shelf, moves, tells):  # noqa: F811
    await tells("gula aren kayaknya sisa 6 kg", stock_call(6))
    await tells("gula aren nambah 5 kg", stock_call(5), sender=SECOND)
    await moves("Gula Aren", -2, "sale")
    await tells("ya", sender=SECOND)
    assert await shelf("Gula Aren") == 10
    reply = await tells("ya")                              # somebody else changed it: asked again, the count as it was given
    assert "sekarang 10 kg. Diganti jadi *6 kg*" in reply and await shelf("Gula Aren") == 10
    await tells("ya")
    assert await shelf("Gula Aren") == 6


async def test_no_long_figures_after_the_ya(shelf, tells):  # noqa: F811
    for name in ("Susu UHT", "Teh Hitam", "Telur Ayam", "Biji Arabica"):
        await shelf(name, "9.958")
        await tells(f"{name.lower()} nambah 5 kg", stock_call(5, name))
    done = await tells("ya")
    assert "9,958 → 14,958 kg" in done and not re.search(r"\d{5}", done)


async def test_messages_of_yesterday_all_stay_on_the_list(shelf, tells, waiting):  # noqa: F811
    for n, (words, call) in enumerate((("beli gas 90rb", cost(90000)), ("beli lampu 55rb", cost(55000, "lampu")), ("gula aren nambah 5 kg", stock_call(5)))):
        reply = await tells(words, call, sent_at=ago(hours=26) + 60 * n)
        assert "kulepas" not in reply
    assert [w for w, _ in await on_the_list(waiting)] == ["gas", "lampu", "Gula Aren"]


# ── a correction changes the line it names ───────────────────────────────────


async def test_corrected_back_to_what_is_there(shelf, books, tells, waiting):  # noqa: F811
    await tells("gula aren kayaknya sisa 4 kg", stock_call(4))
    await tells("kemarin beli gas 90rb", cost(90000))
    reply = await tells("eh ternyata gula aren sisa 7 kg", stock_call(7))
    assert "kucoret" in reply and "tetap *7 kg*" in reply and "4 kg*?" not in reply and "90.000" in reply
    await tells("ya")
    assert await shelf("Gula Aren") == 7 and await booked(books) == 1


async def test_corrected_back_and_nothing_else_waits(shelf, tells, waiting):  # noqa: F811
    await tells("gula aren kayaknya sisa 4 kg", stock_call(4))
    reply = await tells("gula aren sisa 7 kg", stock_call(7))
    assert "kucoret" in reply and "tetap *7 kg*" in reply and "Balas" not in reply and await waiting() == []


async def test_a_clear_count_joins_the_list_when_the_item_is_on_it(shelf, tells):  # noqa: F811
    await tells("gula aren nambah 5 kg", stock_call(5))
    reply = await tells("stok gula aren tinggal 9 kg", stock_call(9))
    assert await shelf("Gula Aren") == 7 and "*9 kg*" in reply
    await tells("ya")
    assert await shelf("Gula Aren") == 9


@pytest.mark.parametrize("words", [
    "2 jadi 60rb", "2. 60rb", "2 60rb", "no 2 60rb", "yang kedua 60rb", "telur jadi 60rb", "telurnya ganti 60rb", "ubah telur 60rb", "koreksi telur 60rb", "ganti telur jadi 60rb",
    "eh telur 60rb deng", "maaf telur 60rb", "telur salah, harusnya 60rb", "telur bukan 55rb tapi 60rb", "telur 60rb bukan 55rb", "telur dari 55rb ke 60rb", "55rb jadi 60rb", "ralat telur 60 ribu",
    "telur 60", "telurnya 60rb ya", "harga telur 60rb", "eggs should be 60k", "sorry telur ayam should be 60k not 55k", "telur ayam kemahalan, yg bener 60rb", "telurku salah ketik mestinya 60rb",
])
async def test_an_everyday_correction_of_a_cost(books, tells, waiting, costs, words):  # noqa: F811
    if words.startswith("eggs"):
        words = words.replace("eggs", "telur")
    reply = await tells(words, cost(60000, "telur ayam" if "ayam" in words else "telur"))
    assert await on_the_list(waiting) == [("gas", 90000), ("telur ayam", 60000), ("lampu", 20000)], reply
    assert "60.000" in reply and "55.000" not in reply.split("1.")[1]
    await tells("ya")
    assert await booked(books) == 3


async def test_a_corrected_cost_keeps_its_day(tells, waiting, costs):
    before = (await waiting())[0]["changes"][1]["occurred_at"]
    await tells("telur ayam kemahalan, yg bener 60rb", cost(60000, "telur ayam"))
    assert (await waiting())[0]["changes"][1]["occurred_at"] == before


async def test_a_new_purchase_of_the_same_thing_is_no_correction(books, tells, waiting, costs):  # noqa: F811
    await tells("kemarin beli telur 60rb", cost(60000, "telur"))
    assert await on_the_list(waiting) == [("gas", 90000), ("telur ayam", 55000), ("lampu", 20000), ("telur", 60000)]


async def test_another_thing_with_the_same_word_is_no_correction(tells, waiting, costs):
    await tells("telur puyuh 21rb", cost(21000, "telur puyuh"))
    assert ("telur ayam", 55000) in await on_the_list(waiting) and ("telur puyuh", 21000) in await on_the_list(waiting)


@pytest.mark.parametrize(("words", "call", "after"), [
    ("gula aren jadi 9 kg", None, 9), ("1 jadi 9 kg", None, 9), ("gula aren salah, harusnya nambah 6 kg", stock_call(6), 13), ("maaf gula aren masuknya 6 kg", stock_call(6, kind="added"), 13),
    ("bukan nambah, gula aren kepake 2 kg", stock_call(2), 5), ("gula aren ganti 6 kg", None, 13),
])
async def test_an_everyday_correction_of_a_stock_line(shelf, tells, waiting, words, call, after):  # noqa: F811
    await tells("gula aren nambah 5 kg", stock_call(5))
    reply = await tells(words, *([call] if call else []))
    assert len(await on_the_list(waiting)) == 1, reply
    await tells("ya")
    assert await shelf("Gula Aren") == after


async def test_a_correction_that_cannot_be(shelf, tells):  # noqa: F811
    await tells("gula aren kepake 5 kg", stock_call(5))
    reply = await tells("gula aren 50 kg")
    assert "cuma 7 kg" in reply and "Dikurangi 5 kg, jadi *2 kg*" in reply and "sudah berubah" not in reply
    await tells("ya")
    assert await shelf("Gula Aren") == 2


async def test_a_change_of_nothing_is_asked_back(tells):
    await tells("gula aren nambah 5 kg", stock_call(5))
    reply = await tells("gula aren 0 kg")
    assert "+0" not in reply and "Ditambah 5 kg" in reply and "isalnya" in reply


# ── a no ─────────────────────────────────────────────────────────────────────


@pytest.mark.parametrize(("words", "left"), [
    ("1 dan 3 jangan", ["telur ayam"]), ("1,3 jangan", ["telur ayam"]), ("1 3 jangan", ["telur ayam"]), ("jangan 1 sama 3", ["telur ayam"]), ("yang 1 dan 3 batal", ["telur ayam"]),
    ("telur dan lampu jangan", ["gas"]), ("gas sama telur ga jadi", ["lampu"]), ("jangan 2", ["gas", "lampu"]), ("hapus 2", ["gas", "lampu"]), ("remove 1", ["telur ayam", "lampu"]),
    ("coret telur", ["gas", "lampu"]), ("telur nggak", ["gas", "lampu"]), ("selain telur ya", ["gas", "lampu"]), ("lewati telur", ["gas", "lampu"]), ("ya kecuali 1 dan 3", ["telur ayam"]),
    ("skip the gas", ["telur ayam", "lampu"]), ("gas jangan", ["telur ayam", "lampu"]), ("2 x", ["gas", "lampu"]),
])
async def test_a_no_takes_exactly_those_lines_off(books, tells, waiting, costs, words, left):  # noqa: F811
    reply = await tells(words)
    assert [w for w, _ in await on_the_list(waiting)] == left, reply
    assert await booked(books) == 0


@pytest.mark.parametrize("first", ["gas jangan", None])
@pytest.mark.parametrize("words", ["gas jangan", "skip the gas", "gas ga jadi", "sabun jangan", "hapus sabun", "coret es batu"])
async def test_a_no_to_what_is_not_on_the_list_touches_nothing(tells, waiting, costs, first, words):
    if first is None and "gas" in words:
        return
    if first:
        await tells(first)
    before = await on_the_list(waiting)
    reply = await tells(words)
    assert await on_the_list(waiting) == before and "tidak ada di daftar" in reply and "55.000" in reply and "misalnya" in reply


@pytest.mark.parametrize("words", ["gas", "ya gas", "ok gas"])
async def test_gas_is_no_yes_while_gas_is_on_the_list_or_was(books, tells, waiting, costs, words):  # noqa: F811
    for _ in range(2):
        reply = await tells(words)
        assert await booked(books) == 0 and "55.000" in reply
        await tells("gas jangan")


async def test_gas_is_a_yes_when_no_gas_is_meant(shelf, tells):  # noqa: F811
    await tells("gula aren nambah 5 kg", stock_call(5))
    await tells("gas")
    assert await shelf("Gula Aren") == 12


@pytest.mark.parametrize("words", ["16 jangan", "1 dan 7 jangan", "salah semua", "1 ya 3 jangan", "ya telur"])
async def test_not_understood_is_asked_back_with_one_example(books, tells, waiting, costs, words):  # noqa: F811
    reply = await tells(words)
    assert len(await on_the_list(waiting)) == 3 and await booked(books) == 0 and "misalnya *2 jangan*" in reply


@pytest.mark.parametrize("words", ["lewati aja", "abaikan", "lewatin semua"])
async def test_more_ways_to_say_no_to_all(tells, waiting, costs, words):
    assert "tidak jadi" in await tells(words) and await waiting() == []


async def test_a_word_that_fits_two_lines_takes_none_off(tells, waiting, costs):
    await tells("kemarin beli telur puyuh 21rb", cost(21000, "telur puyuh"))
    reply = await tells("telur jangan")
    assert len(await on_the_list(waiting)) == 4 and "Yang mana" in reply


# ── money that came in ───────────────────────────────────────────────────────


async def test_the_question_says_that_it_is_a_cost(books, tells):  # noqa: F811
    reply = await tells("catat katering 500rb", cost(500000, "katering"))
    assert "Catat *pengeluaran" in reply.replace("Catat pengeluaran *", "Catat *pengeluaran") and "uang *keluar*" in reply and "balas *BATAL*" in reply
    reply = await tells("tambah listrik 300rb", cost(300000, "listrik"))
    assert "Kalau nomor 1 itu uang *masuk*, tulis *1 jangan*" in reply
    await tells("1 jangan")
    await tells("ya")
    assert await booked(books) == 1


async def test_a_purchase_that_says_who_paid_gets_no_such_note(tells):
    assert "uang *keluar*" not in await tells("kemarin beli gas 90rb", cost(90000))


@pytest.mark.parametrize("words", ["catat pemasukan 500rb", "input pendapatan hari ini 500rb", "terima dp 500rb", "bayar shopee masuk 500rb", "meja 5 bayar 500rb"])
async def test_income_is_answered_with_where_it_goes(books, tells, waiting, words):  # noqa: F811
    reply = await tells(words, cost(500000, "pemasukan"))
    assert "Uang masuk tidak bisa dicatat dari chat ini" in reply and "*kasir*" in reply and "*Catat penjualan dari nota kertas*" in reply
    assert "engeluaran" not in reply and await waiting() == [] and await booked(books) == 0


# ── a nota and the list ──────────────────────────────────────────────────────


async def test_a_second_nota_names_what_the_ya_is_about(phone, books, tells):  # noqa: F811
    await phone.photo(nota("Toko Satu", 4))
    with patch("app.ai.vision.revise_parse", new=AsyncMock(return_value={"unrelated": True, "parsed": {}})):
        await tells("kemarin beli gas 90rb", cost(90000))
    reply = await phone.photo(nota("Toko Dua", 5))
    asked = reply.split("Jawab dulu")[1].split(":")[0]
    assert "90.000" in asked and "Toko Satu" not in asked
    done = await tells("ya")
    assert (await books())[:3] == (7, 0, 1) and "Toko Satu" in done
    await tells("ya")
    assert (await books())[0] == 11


async def test_a_cost_that_was_asked_and_then_its_photo_is_not_booked_twice(phone, books, tells):  # noqa: F811
    assert "Catat pengeluaran *Rp 80.000*" in await tells("beli gula aren di toko melur 80rb", cost(80000, "gula aren toko melur"))
    await phone.photo(nota("Toko Melur", 4))
    await tells("ya")
    assert (await books())[2] == 1 and (await books())[4] == 1
    reply = await tells("ya")
    assert "Sudah ada pengeluaran Rp 80.000" in reply and (await books())[2] == 1


@pytest.mark.parametrize(("words", "left"), [
    ("2 tidak", {"gas": 90000, "lampu": 20000}), ("yang ke-2 jangan", {"gas": 90000, "lampu": 20000}), ("1, 3 jangan", {"telur ayam": 55000}),
    ("ya semuanya kecuali telur dan lampu", {"gas": 90000}), ("3 = 25rb", {"gas": 90000, "telur ayam": 55000, "lampu": 25000}),
    ("ganti 2 jadi 60rb", {"gas": 90000, "telur ayam": 60000, "lampu": 20000}), ("lampu itu bukan 20 tapi 25", {"gas": 90000, "telur ayam": 55000, "lampu": 25000}),
    ("telur Rp 60.000,-", {"gas": 90000, "telur ayam": 60000, "lampu": 20000}), ("gasnya jangan, telurnya 60rb", {"telur ayam": 60000, "lampu": 20000}),
])
async def test_more_everyday_answers(tells, waiting, costs, words, left):
    await tells(words)
    assert dict(await on_the_list(waiting)) == left


@pytest.mark.parametrize("words", ["gas sama telur 60rb", "1 jangan 3 ya", "1-3 jangan", "telur 1,5", "telur 2", "telur gas lampu jangan"])
async def test_an_answer_with_two_meanings_changes_nothing(tells, waiting, costs, words):
    reply = await tells(words)
    assert dict(await on_the_list(waiting)) == {"gas": 90000, "telur ayam": 55000, "lampu": 20000} and "misalnya" in reply


async def test_every_warning_on_the_list_keeps_its_sign(tells):
    from app.whatsapp.markup import to_whatsapp

    two = "1. ⚠️ Sudah ada pengeluaran Rp 1.000.\n2. ⚠️ Sudah ada pengeluaran Rp 2.000."
    assert to_whatsapp(two).count("⚠️") == 2
