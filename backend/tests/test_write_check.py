"""What the owner's own words allow the assistant to write (siap-wa part A, review findings 1 and 6).

Only text in, a verdict out: no database, no model. `sure` is the only one that books; everything
that is neither clearly a total nor clearly a purchase must come out as a question or as nothing."""
from decimal import Decimal

import pytest

from app.ai.write_check import each_said, part_about, read_expense, read_stock

STAFF = frozenset({"sari", "budi"})


def stock(words, number, unit="kg", item="Gula Aren", said_kind=""):
    r = read_stock(words, item, unit, number, said_kind)
    return r.verdict, r.mode if r.verdict == "ask" else r.why, r.amount


# ── "+5 kg" is never a new total ─────────────────────────────────────────────


@pytest.mark.parametrize("words", [
    "gula aren nambah 5 kg", "nambah gula aren 5 kg", "gula aren tambah 5kg", "tambahin gula aren 5 kg ya", "gula aren masuk 5 kg",
    "gula aren dateng 5 kg", "baru dateng gula aren 5 kg", "tadi beli gula aren 5 kg", "gula aren 5 kg masuk", "gula aren sekarang 5 kg masuk",
    "gula aren sekarang nambah 5 kg", "stok gula aren +5 kg", "gula aren ditambah lima kilo", "dapet kiriman gula aren 5 kg", "restock gula aren 5 kg",
    "added 5 kg gula aren", "bought 5 kg of gula aren today", "gula aren 5 kg arrived", "just received 5 kg gula aren", "gula aren baru sampai tambah 5 kg",
    "stok gula aren jadi nambah 5 kg", "gula aren sudah ditambah 5 kg", "gula aren dibeli 5 kg semalam", "gula aren isi ulang 5 kilo",
])
def test_goods_that_came_in(words):
    assert stock(words, 5) == ("ask", "added", Decimal(5))


@pytest.mark.parametrize("words", [
    "gula aren kepake 5 kg", "gula aren kepakai 5 kg hari ini", "pake gula aren 5 kg", "gula aren keluar 5 kg", "gula aren berkurang 5 kg",
    "kurangin gula aren 5 kg", "gula aren tumpah 5 kg", "gula aren 5 kg kebuang", "gula aren rusak 5 kg", "gula aren habis 5 kg hari ini",
    "stok gula aren jadi kepake 5 kg", "gula aren sekarang 5 kg tumpah", "used 5 kg gula aren", "spilled 5 kg of gula aren", "gula aren dah guna 5 kg",
    "threw away 5 kg gula aren", "gula aren -5 kg", "gula aren diambil 5 kg buat dapur",
])
def test_goods_that_went_out(words):
    assert stock(words, 5) == ("ask", "used", Decimal(5))


@pytest.mark.parametrize("words", [
    "gula aren nambh 5 kg", "gula aren sekarang tmbah 5 kg", "gula aren jadi kepke 5 kg", "gula aren 5 kg", "stok gula aren 5 kg", "gula aren 5 kg lagi",
    "stok gula aren harusnya 5 kg", "batas gula aren jadi 5 kg", "gula aren sekarang bukan 5 kg", "gula aren tinggal 5 kg kemarin", "gula aren sisa 5 kg di toko sebelah", "gula aren sampe 5 kg", "gula aren masok 5 kg tinggal angkut", "set gula aren 5 kg", "gula aren baru 5 kg",
    "stok gula aren jadi 5 kg buat minggu depan", "gula aren harusnya sisa 5 kg tapi hilang 1", "sekarang 5 kg",
])
def test_a_word_nobody_thought_of_leads_to_a_question(words):
    assert stock(words, 5)[0] == "ask"


def test_the_question_uses_what_the_model_heard_only_when_the_words_do_not_tell():
    assert stock("gula aren 5 kg", 5, said_kind="added") == ("ask", "added", Decimal(5))
    assert stock("gula aren kepake 5 kg", 5, said_kind="added") == ("ask", "used", Decimal(5))
    assert stock("gula aren tinggal 5 kg", 5, said_kind="used")[0] == "ask"         # they disagree: ask
    assert read_stock("gula aren 5 kg", "Gula Aren", "kg", 5).unclear


@pytest.mark.parametrize(("words", "number"), [
    ("gula aren nambah 5 kg jadi 8 kg", 8), ("gula aren nambah 5 kg jadi 8 kg", 5), ("gula aren kepake 5 kg sisa 8 kg", 5),
    ("gula aren kepake 5 kg, sekarang tinggal 8 kg", 8), ("added 5 kg gula aren, now 8 kg", 8), ("gula aren dari 3 kg jadi 8 kg", 8),
])
def test_a_change_and_a_total_together_mean_the_total_and_are_asked(words, number):
    assert stock(words, number) == ("ask", "total", Decimal(8))


@pytest.mark.parametrize(("words", "number"), [
    ("stok gula aren jadi 5 kg", 5), ("gula aren tinggal 5 kg", 5), ("gula aren sisa 5", 5), ("gula aren sekarang 5 kg", 5),
    ("stok gula aren ternyata 5,5 kg", 5.5), ("update gula aren jadi 12 kg ya", 12), ("gula arennya tinggal lima kilo", 5), ("gula aren abis", 0),
    ("stok gula aren udah habis", 0), ("gula aren stock is 5 kg", 5), ("gula aren baki 5 kg", 5), ("tolong ubah stok gula aren jadi dua puluh lima kg", 25),
    ("gula sisa 5 kg", 5), ("stok gula aren jadi 5 kilogram", 5), ("jangan lupa stok gula aren jadi 5 kg", 5),
])
def test_a_clear_total_is_booked(words, number):
    read = read_stock(words, "Gula Aren", "kg", number)
    assert read.verdict == ("sure" if "lupa" not in words else read.verdict) and read.verdict != "nothing"
    assert read.amount == Decimal(str(number)) and read.mode == "total"


@pytest.mark.parametrize(("words", "number", "why"), [
    ("jangan ubah stok gula aren jadi 5 kg", 5, "no"), ("gula aren ga jadi 5 kg", 5, "no"), ("batalin stok gula aren 5 kg tadi", 5, "no"),
    ("don't set gula aren to 5 kg", 5, "no"), ("gula aren masih 5 kg?", 5, "asks"), ("stok gula aren berapa", 0, "asks"), ("gula aren udah abis belum", 0, "asks"),
    ("gula aren 5 kg kok ilang", 5, "asks"), ("besok gula aren nambah 5 kg", 5, "plan"), ("mau beli gula aren 5 kg", 5, "plan"), ("gula aren 5 kg belum masuk", 5, "plan"),
    ("gula aren mau habis", 0, "plan"), ("gula aren hampir habis", 0, "figure"), ("gula aren ga abis", 0, "figure"), ("benerin stok gula aren", 10, "figure"),
    ("jual 3 kopi sama 2 teh", 6, "figure"), ("jual 3 kopi sama 2 teh", 5, "figure"), ("gula aren kejual 5 kg", 5, "sold"),
    ("beli gula aren 5 kg 200rb", 200000, "figure"), ("gula aren jadi 5 karung", 5, "unit"),
])
def test_what_asks_for_nothing(words, number, why):
    if words.startswith("jual"):
        assert read_stock(words, "Teh Hitam", "kg", number).verdict == "nothing"
    else:
        assert stock(words, number)[:2] == ("nothing", why)


def test_figures_are_counted_in_the_unit_of_the_item():
    assert stock("gula aren jadi 500 gram", 500) == ("ask", "total", Decimal("0.5"))
    assert stock("gula aren jadi 500 gram", 0.5) == ("ask", "total", Decimal("0.5"))
    assert stock("gula aren nambah setengah kilo", 0.5) == ("ask", "added", Decimal("0.5"))
    assert stock("susu uht kepake 250 ml", 250, "liter", "Susu UHT") == ("ask", "used", Decimal("0.25"))
    assert stock("cup plastik 16oz jadi 1000 cup", 1000, "pcs", "Cup Plastik 16oz")[0] == "sure"
    assert stock("cup plastik 16oz tinggal dikit", 16, "pcs", "Cup Plastik 16oz")[0] == "nothing"


# ── expenses ─────────────────────────────────────────────────────────────────


@pytest.mark.parametrize(("words", "amount"), [
    ("tadi beli gas 88 ribu", 88000), ("beli gas 2 tabung 88rb", 88000), ("bayar listrik 1,5 juta", 1500000),
    ("bayar listrik Rp 850.000", 850000), ("udah bayar listrik 850rb", 850000), ("beli susu uht 10 liter 200rb", 200000),
    ("bayar gaji Sari dua juta lima ratus ribu", 2500000), ("paid 88k for gas", 88000),
    ("beli jajan 20rb", 20000), ("barusan bayar listrik 850rb pake transfer", 850000), ("spent 50k on parking", 50000),
    ("beli gas seharga 88rb", 88000), ("pengeluaran parkir 5rb", 5000), ("belanja 1 juta 500 ribu", 1500000),
])
def test_a_purchase_that_was_said_is_booked(words, amount):
    assert read_expense(words, amount, staff=STAFF).verdict == "sure"


@pytest.mark.parametrize(("words", "amount"), [
    ("jangan lupa catat gas 88rb", 88000), ("mau catat gas 88rb", 88000), ("gajian Sari 1,5jt", 1500000),
    ("gas 88rb", 88000), ("gas 88", 88000), ("kemarin beli gas 88rb", 88000), ("jgann catat gas 88rb", 88000),
    ("hutang beli gas 88rb", 88000), ("beli gas 88rb belum bayar", 88000), ("refund beli gas 88rb", 88000),
    ("ada yang bayar 500rb", 500000), ("harga beli gas 88rb", 88000),
    ("biaya gas naik 88rb", 88000), ("beli gas 88rb diskon 10rb", 88000), ("beli gas 88rb pake uang pribadi", 88000),
    ("beli gas 88rb pakai uang 100rb", 88000), ("tanggal 12 bayar listrik 850rb", 850000), ("gas 88rb belum dicatat", 88000),
    ("beli gas 2 tabung 88rb", 176000), ("beli sayur 15rb sama tempe 10rb", 25000), ("beli es batu 20rb sama Budi", 20000),
])
def test_a_purchase_that_is_not_certain_is_asked(words, amount):
    assert read_expense(words, amount, staff=STAFF).verdict == "ask"


@pytest.mark.parametrize(("words", "amount"), [
    ("catat gas 88rb", 88000), ("input listrik 300rb", 300000), ("record gas 88k", 88000), ("tambah 50rb gas", 50000), ("masukin gas 88rb", 88000), ("tulis katering 500rb", 500000),
    ("budi beli gas 88rb", 88000), ("bu ani bayar 200rb", 200000), ("kopi dibayar 88rb", 88000), ("ada yang beli kopi 88rb", 88000), ("beli baju 150rb", 150000),
    ("bayar cicilan motor 700rb", 700000), ("beli 3 kopi 75rb", 75000), ("bayar kopi 25rb", 25000), ("beli gas 88jt", 88000000), ("beli gas 88rb atau 90rb", 88000),
    ("beli gas 88rb telur 60rb", 88000), ("beli gas 88rb buat rumah", 88000), ("bayar dp katering 500rb", 500000), ("biasanya beli gas 88rb", 88000), ("modal 1jt", 1000000),
])
def test_only_a_word_for_paying_with_nothing_else_beside_it_books(words, amount):
    assert read_expense(words, amount, staff=STAFF, goods=frozenset({"kopi", "telur"})).verdict == "ask"


@pytest.mark.parametrize(("words", "amount"), [
    ("dapat 500rb dari katering", 500000), ("pelanggan bayar 88rb", 88000), ("meja 5 bayar 88rb", 88000), ("bayar meja 5 88rb", 88000), ("omzet keluar 500rb", 500000),
    ("customer paid 88k", 88000), ("table 4 paid 88k", 88000), ("terima dp 500rb", 500000), ("jual minyak jelantah 50rb", 50000), ("uang masuk 300rb", 300000), ("income 200k", 200000),
    ("gofood bayar 215rb td", 215000), ("bayar gofood cair 410rb", 410000), ("bayar dari shopeefood masuk 340rb", 340000), ("catat omzet hari ini 2jt", 2000000),
    ("paid by customer 75k", 75000), ("dibayar pelanggan 75rb", 75000), ("pembayaran dari tamu 75rb", 75000), ("transfer dari pelanggan 75rb", 75000),
])
def test_income_is_never_offered_as_a_cost(words, amount):
    read = read_expense(words, amount)
    assert (read.verdict, read.why) == ("nothing", "income")


@pytest.mark.parametrize(("words", "amount"), [
    ("jangan catat gas 88rb", 88000), ("gas 88rb itu udah kucatat belum", 88000), ("batalkan pengeluaran gas 88rb tadi", 88000), ("kemarin gas 88rb kok ga ada", 88000),
    ("ubah gas 88rb jadi 90rb", 90000), ("beli gas tadi salah catat, harusnya 90rb", 90000), ("pengeluaran gas 88rb dobel", 88000),
    ("pengeluaran gas 88rb kecatat dua kali", 88000), ("hapus gas 88rb", 88000), ("beli gas 88rb ga jadi", 88000), ("besok bayar listrik 850rb", 850000), ("mau beli gas 88rb", 88000), ("gas 88rb udah dicatat", 88000),
    ("oke bagus lanjut", 88000), ("satu lagi dong", 750000), ("bayar listrik 850rb", 8500000), ("harga gas 88rb ga", 88000), ("beli gas 3 tabung", 3),
    ("cancel the 88k gas", 88000), ("don't record gas 88k", 88000), ("ga usah dicatat gas 88rb", 88000), ("berapa harga gas, 88rb ya", 88000),
])
def test_an_expense_nobody_asked_for(words, amount):
    assert read_expense(words, amount).verdict == "nothing"


def test_who_paid_is_known_only_when_the_words_say_it():
    assert not read_expense("kemarin beli gas 88rb", 88000).unclear
    assert read_expense("paid by bu ani 75k", 75000).unclear and read_expense("catat gas 88rb", 88000).unclear


def test_yesterday_is_heard():
    assert read_expense("kemarin beli gas 88rb", 88000).day == "yesterday"


# ── several things in one message ────────────────────────────────────────────


def test_each_change_has_its_own_figure():
    assert each_said([88000, 50000], "gas 88rb, telur 50rb") and each_said([88000, 5], "beli gas delapan puluh delapan ribu, gula jadi 5 kg")
    assert not each_said([88000, 50000, 138000], "gas 88rb, telur 50rb") and not each_said([88000, 88000], "beli gas 88rb")
    assert each_said([0, 88000], "gula aren abis, beli gas 88rb")


def test_a_figure_belongs_to_the_thing_it_stands_with():
    words = "stok gula aren jadi 5 kg, susu uht jadi 3 liter sama beli gas 1,5 juta"
    assert part_about(words, "Gula Aren", 5) == "stok gula aren jadi 5 kg"
    assert part_about(words, "Susu UHT", 3) == "susu uht jadi 3 liter"
    assert part_about(words, "Susu UHT", 5) == ""                  # the model swapped them
    assert part_about(words, "gas", 1500000) == "beli gas 1,5 juta"
    assert part_about(words, "listrik", 1500000) is None


# ── after the second review ──────────────────────────────────────────────────


def cost(words, amount, what, whole=""):
    return read_expense(words, amount, what=what, whole=whole, staff=STAFF)


@pytest.mark.parametrize(("words", "amount", "how"), [
    ("beli gas 2 tabung 88rb", 176000, ("x", [2, 88000])), ("beli sabun 2 x 12rb", 24000, ("x", [2, 12000])),
    ("beli sayur 15rb sama tempe 10rb", 25000, ("+", [15000, 10000])), ("beli gas 88rb, galon 20rb, es 5rb", 113000, ("+", [88000, 20000, 5000])),
])
def test_an_amount_that_was_worked_out_is_asked_with_the_sum(words, amount, how):
    read = read_expense(words, amount)
    assert read.verdict == "ask" and (read.sum[0], list(read.sum[1])) == how


@pytest.mark.parametrize(("words", "amount", "what"), [
    ("beli gas 88rb", 88000, "gas"), ("tadi pagi beli es batu 15rb", 15000, "es batu"), ("tolong catat bayar gaji Sari 1,5jt", 1500000, "gaji Sari"),
    ("keluar 25rb buat parkir", 25000, "parkir"), ("beli galon sama es batu 40rb", 40000, "galon, es batu"), ("beli sayur di pasar 65rb", 65000, "sayur"),
    ("bayar wifi bulan ini 385rb via transfer", 385000, "wifi"), ("catat beli gas 88rb ya", 88000, "gas"), ("we paid the plumber 250k", 250000, "plumber"),
])
def test_a_short_order_is_booked(words, amount, what):
    assert cost(words, amount, what).verdict == "sure"


@pytest.mark.parametrize(("words", "amount", "what"), [
    ("mama transfer 500rb buat belanja", 500000, "belanja"),
    ("sewa ruko 25jt setahun mahal bgt", 25000000, "sewa ruko"), ("gaji umr banjar 3,3jt", 3300000, "gaji umr banjar"),
    ("sari beli makan siang 25rb pake uang sendiri", 25000, "makan siang"), ("biasanya beli gas 88rb", 88000, "gas"), ("beli gas 88rb ya", 88000, "gas"),
    ("lupa bayar parkir 5rb", 5000, "parkir"), ("tiap bulan bayar wifi 385rb", 385000, "wifi"), ("beli gas 88rb per tabung", 88000, "gas"), ("beli sabun 3 @15rb", 15000, "sabun"),
    ("beli gas 88rb wkwk", 88000, "gas"), ("beli lambo 88rb 😂", 88000, "lambo"), ("beli gas 88rb", 88000, ""), ("beli gas 88rb", 88000, "listrik"), ("bayar kos 900rb", 900000, "kos"),
    ("beli telur 1.250", 1250000, "telur"), ("bayar gas 88", 88, "gas"),
])
def test_any_word_outside_the_short_order_leads_to_a_question(words, amount, what):
    assert cost(words, amount, what).verdict == "ask"


def test_a_part_without_its_own_verb_leans_on_the_part_before_it():
    def eggs(whole):
        return cost("telur 50rb", 50000, "telur", whole)
    assert eggs("beli gas 88rb, telur 50rb").verdict == "sure"
    assert eggs("mama beli gas 88rb, telur 50rb").verdict == "ask" and eggs("kalau beli gas 88rb, telur 50rb").verdict == "ask"
    assert eggs("kemarin beli gas 88rb, telur 50rb").day == "yesterday"


@pytest.mark.parametrize(("words", "number", "unit", "now", "amount"), [
    ("gula aren sisa 1.500 kg", 1500, "kg", "9.958", "1.5"), ("gula aren sisa 2,500 kg", 2500, "kg", "9.958", "2.5"), ("gula aren sisa 1.500", 1.5, "kg", "9.958", "1.5"),
    ("gula aren sisa 400", 400, "kg", "9.958", "400"), ("gula aren sisa 0,4", 0.4, "kg", "9.958", "0.4"), ("gula aren sisa 5", 5, "kg", "0", "5"),
    ("gula aren sisa 1.200", 1.2, "pcs", "1200", "1200"),
])
def test_a_figure_that_can_mean_something_else_is_asked(words, number, unit, now, amount):
    read = read_stock(words, "Gula Aren", unit, number, now=Decimal(now))
    assert (read.verdict, read.amount) == ("ask", Decimal(amount))          # half a cup does not exist: 1.200 pcs is 1200


@pytest.mark.parametrize(("words", "number", "unit", "now"), [
    ("gula aren sisa 5", 5, "kg", "9.958"), ("gula aren sisa 0,4 kg", 0.4, "kg", "9.958"), ("gula aren sisa 1.100", 1100, "pcs", "1200"),
])
def test_a_figure_with_one_meaning_is_booked(words, number, unit, now):
    assert read_stock(words, "Gula Aren", unit, number, now=Decimal(now)).verdict == "sure"


@pytest.mark.parametrize(("words", "number"), [
    ("gula aren di dapur sisa 1 kg", 1), ("stok gula aren di gudang jadi 10 kg", 10), ("gula aren di kulkas tinggal 2 kg", 2), ("gula aren di freezer abis", 0),
    ("gula aren sisa 3 kg ya", 3), ("gula aren abis ya", 0), ("gula aren sisa 3 kg ya kak", 3),
])
def test_a_part_of_the_stock_and_half_a_question_are_asked(words, number):
    assert read_stock(words, "Gula Aren", "kg", number).verdict == "ask"
