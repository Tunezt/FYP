"""Before a chat message changes stock or the books: did the owner really ask for exactly that?

A model picks the function and its numbers. For an answer a wrong pick is a wrong answer;
for `correct_stock` and `record_expense` it is a wrong row in the books. So the owner's own
words decide, and there are three outcomes:

  sure     the words say it in full: it is booked
  ask      they may mean it (a change instead of a total, a typo, a word we do not know):
           the owner gets a question with the old and the new figure, and a YA books it
  nothing  a question, a no, a plan, or a figure that is not in the message

Only `sure` writes, and `sure` is a closed form: every word of the message must be known. For
stock it must state a total. For an expense it must be a short order, "[tadi] beli <what> <amount>
[transfer]", with nothing left over but the thing the model wrote down. A word nobody thought of
therefore leads to a question, never to a booking."""
import re
from dataclasses import dataclass
from decimal import Decimal
from itertools import combinations, product

# ── figures ──────────────────────────────────────────────────────────────────

_TIMES = {"rb": 1000, "rbu": 1000, "ribu": 1000, "k": 1000, "thousand": 1000, "jt": 1_000_000, "juta": 1_000_000,
          "million": 1_000_000, "lusin": 12, "dozen": 12, "kodi": 20}
_WORD_VALUES = {
    "nol": 0, "zero": 0, "satu": 1, "one": 1, "dua": 2, "two": 2, "tiga": 3, "three": 3, "empat": 4, "four": 4,
    "lima": 5, "five": 5, "enam": 6, "six": 6, "tujuh": 7, "seven": 7, "delapan": 8, "lapan": 8, "eight": 8,
    "sembilan": 9, "nine": 9, "sepuluh": 10, "ten": 10, "sebelas": 11, "eleven": 11, "twelve": 12, "fifteen": 15,
    "twenty": 20, "thirty": 30, "forty": 40, "fifty": 50, "seratus": 100, "seribu": 1000, "sejuta": 1_000_000,
    "selusin": 12, "setengah": Decimal("0.5"), "half": Decimal("0.5"), "seperempat": Decimal("0.25"),
}
_WORD_TIMES = {"belas": None, "puluh": 10, "ratus": 100, "hundred": 100}

# unit -> (kind, how many of the smallest)
_UNITS = {**dict.fromkeys(("kg", "kgs", "kilo", "kilos", "kilogram"), ("weight", 1000)), "ons": ("weight", 100),
          **dict.fromkeys(("g", "gr", "gram", "grams", "gm"), ("weight", 1)),
          **dict.fromkeys(("l", "lt", "ltr", "liter", "liters", "litre", "litres"), ("volume", 1000)),
          **dict.fromkeys(("ml", "mili", "cc"), ("volume", 1)),
          **dict.fromkeys(("pcs", "pc", "buah", "bh", "biji", "bj", "piece", "pieces"), ("piece", 1))}
_PACKS = {"bungkus", "bks", "botol", "btl", "kaleng", "klg", "karton", "krtn", "dus", "dos", "box", "kotak", "karung", "sak",
          "tabung", "galon", "pack", "packs", "pak", "lembar", "lbr", "butir", "btr", "sachet", "saset", "ikat", "roll", "ekor",
          "porsi", "cup", "cups", "gelas", "slice", "peti", "krat", "bag", "bags", "bottle", "bottles", "can", "cans", "jerigen", "papan"}


@dataclass
class Figure:
    values: set          # every sensible reading: 12.500 is 12500 on a nota, 12,5 may be typed 12.5
    unit: str            # as written, "" when none
    at: int              # first word of it, and the last one
    end: int
    big: bool = False    # written with ribu / juta / Rp: money, not a count


def _readings(raw: str) -> set:
    out = set()
    if re.fullmatch(r"\d{1,3}(?:[.,]\d{3})+", raw):
        out.add(Decimal(re.sub(r"[.,]", "", raw)))
    if raw.count(".") + raw.count(",") <= 1:
        out.add(Decimal(raw.replace(",", ".")))
    return out


_TOKEN = re.compile(r"\d+(?:[.,]\d+)*|[^\W\d_]+(?:'[a-z]+)?|[+\-=?]")


def words_of(text: str) -> list[str]:
    text = (text or "").lower().replace("½", " setengah ").replace("¼", " seperempat ")
    text = re.sub(r"\b1/2\b", " setengah ", text)
    text = re.sub(r"\b1/4\b", " seperempat ", text)
    text = re.sub(r"\brp\.?\s*(?=\d)", "rp ", text)
    return [w.replace("'", "") for w in _TOKEN.findall(text)]


def figures(words: list[str]) -> list[Figure]:
    out, i = [], 0
    while i < len(words):
        if not (words[i][0].isdigit() or words[i] in _WORD_VALUES):
            i += 1
            continue
        start, parts, big = i, [], i > 0 and words[i - 1] == "rp"
        while i < len(words) and _goes_on(parts, words, i):
            parts.append(words[i])
            i += 1
        big = big or any(_TIMES.get(p, 0) in (1000, 1_000_000) or p in ("seribu", "sejuta") for p in parts)
        values = set()
        for digits in product(*[_readings(p) for p in parts if p[0].isdigit()]):
            values.add(_run_value(parts, list(digits)))
        unit = words[i] if i < len(words) and (words[i] in _UNITS or words[i] in _PACKS) else ""
        out.append(Figure(values, unit, start, i - 1 + bool(unit), big))
        i += bool(unit)
    return out


def _goes_on(parts: list[str], words: list[str], i: int) -> bool:
    """Still the same figure? "dua puluh lima ribu" and "1 juta 500 ribu" are one, "88rb 50rb" are two."""
    w = words[i]
    if w in _WORD_TIMES or w in _TIMES:
        return bool(parts)
    if not (w[0].isdigit() or w in _WORD_VALUES):
        return False
    if not parts:
        return True
    if parts[-1] in _TIMES:
        after = next((_TIMES.get(x, 0) for x in words[i + 1:] if x not in _WORD_TIMES and x not in _WORD_VALUES), 0)
        return 0 < after < _TIMES[parts[-1]]
    return not w[0].isdigit()


def _run_value(parts: list[str], digits: list) -> Decimal:
    total = held = last = Decimal(0)
    for p in parts:
        if p[0].isdigit():
            held, last = held + last, digits.pop(0)
        elif p in _WORD_VALUES:
            v = Decimal(_WORD_VALUES[p])
            held, last = (held, last + v) if v < 1 else (held + last, v)
        elif p == "belas":
            last += 10
        elif p in _WORD_TIMES:
            last *= _WORD_TIMES[p]
        else:
            total, held, last = total + ((held + last) or 1) * _TIMES[p], Decimal(0), Decimal(0)
    return total + held + last


def same_unit(a: str, b: str) -> bool:
    a, b = a.strip().lower(), b.strip().lower()
    return a == b or (a in _UNITS and _UNITS[a] == _UNITS.get(b))


def in_unit(value: Decimal, written: str, unit: str) -> Decimal | None:
    """`value` as written ("500 gr") in the item's own unit (0.5 kg); None when nobody can tell."""
    if not written or same_unit(written, unit):
        return value
    a, b = _UNITS.get(written), _UNITS.get(unit.strip().lower())
    if a is None or b is None or a[0] != b[0]:
        return None
    return value * a[1] / b[1]


# ── words ────────────────────────────────────────────────────────────────────


def _set(text: str) -> frozenset:
    return frozenset(text.split())


_COMES_IN = _set("""nambah tambah tambahan tambahin tambahkan tambain nambahin ditambah ditambahin ditambahkan bertambah
    ketambahan masuk masukin masukkan dimasukin dateng datang dtg tiba beli bli beliin belikan belanja dibeli kebeli dapat dapet
    dpt terima nerima diterima kirim dikirim kiriman restock restok ngestok isi ngisi diisi plus add adds added adding bought buy
    received receive receiving arrived came delivered delivery got more extra +""")
_GOES_OUT = _set("""kepake kepakai kpake terpakai kepakenya dipake dipakai pake pakai makai make keluar kluar kurang kurangi
    kurangin dikurangi dikurangin berkurang ngurang ngurangin buang dibuang kebuang terbuang buangin tumpah ketumpahan rusak basi
    busuk kadaluarsa kadaluwarsa expired hilang ilang pecah ambil diambil keambil guna diguna digunakan terguna susut bocor dimakan
    minus used use using spilled spilt threw thrown wasted waste broke broken lost took taken consumed less -""")
_SOLD = _set("jual kejual terjual dijual laku sold sell selling")
_TOTAL = _set("""jadi jd jdi menjadi sisa sisanya tersisa sisain tinggal tggl ternyata sebenarnya sebenernya sebetulnya aslinya
    harusnya seharusnya mestinya semestinya total totalnya semuanya cuma cuman hanya baki bakinya ke to is are now left remaining
    remains remain actually only equals =""")
_TOTAL_WEAK = _set("sekarang skrg skrang skarang skg skr masih currently still")
_GONE = _set("habis abis kosong ludes gone empty nol zero")
_FROM = _set("dari from")
_FILLER = _set("""stok stock stoknya stocknya stk ya yah yaa dong deh nih nah kak min bos tolong tlg coba please pls catat catet catatkan
    di yang yg itu ini tuh the of our my we have has ada udah sudah dah hari today barang item bahan level
    nya dicek cek ngecek dihitung hitung itung ngitung setelah opname hitungan itungan count counted after koreksi ubah update ganti set
    betulkan betulin benerin benarkan perbaiki atur correct corrected should be make fix""")
# "Sisa 3 kg ya" may ask whether that is so; "update jadi 12 kg ya" can only be an order.
_YA = _set("ya yah yaa")
_ORDER = _set("""tolong tlg please pls catat catet catatkan catetin catatin input ubah update koreksi ganti set betulkan betulin benerin
    benarkan perbaiki atur correct make fix record""")
_NOT_YET = _set("hampir mau mulai dikit sedikit menipis bentar almost nearly running low soon")

_NO = _set("""jangan jgn jngn jgan jangn janganlah batal batalin batalkan dibatalkan dibatalin batalkanlah cancel cancelled canceled hapus
    hapusin hapuskan dihapus delete remove undo gajadi gakjadi gausah gakusah ngga_usah dont nevermind""")
_NO_PAIRS = re.compile(
    r"\b(?:ga|gak|gk|g|ngga|nggak|enggak|engga|tidak|tdk|tak|x)\s*(?:jadi|usah|perlu|payah)\b|\b(?:do not|never mind|not to)\b", re.I)
_REMIND = re.compile(r"\b(?:jangan|jgn|jngn|jgan)\s+(?:sampe\s+|sampai\s+)?lupa\b|\bdo(?:n'?t| not) forget(?: to)?\b", re.I)
_QUESTION = _set("""? berapa brp brapa brpa kapan kpn kenapa knp knapa mana dimana apakah siapa gimana gmn gmana bagaimana kok kah how when
    why which who""")
_QUESTION_START = _set("apa what is are do does did was were can could should have has")
_QUESTION_END = _set("ga gak gk nggak ngga enggak engga belum blm blom kan kah tidak tdk right")
_PLAN = _set("""mau mo akan bakal bakalan besok bsk besoknya lusa nanti ntar rencana rencananya harus perlu butuh pengen pengin pingin
    ingin kalau kalo klo seandainya misal misalnya will would tomorrow need want going if plan later""")
_RECORD = _set("catat catet nyatat nyatet catatkan catetin catatin input inputin masukin masukkan lapor laporan update ubah koreksi record log note")
# About a cost that is already written down. A second one would not repair it.
_REPAIR = _set("ubah koreksi salah keliru harusnya seharusnya mestinya dobel kedobelan kecatat tercatat wrong twice duplicate duplicated")
# Money of somebody else, money coming in, money still owed, a price, a comparison: a "beli" or "bayar" next
# to these need not be a cost of the café.
_DOUBTFUL = _set("""hutang utang ngutang bon kasbon pinjam pinjaman pinjem cicil belum blm balikin kembali kembalian balik refund retur pelanggan
    customer customers tamu konsumen meja table omzet omset untung laba modal harga lebih kurang naik turun bilang katanya kata pribadi rumah
    kos cair bukan tapi diskon potongan dapat dapet dpt terima nerima diterima setor ambil diambil tarik kas ganti double debt owe owes borrowed price
    but not said personal home""")
# The short order that is booked without a question: lead, a word for paying, the thing, the amount, tail.
_WHEN = _set("tadi td tdi barusan brusan baru pagi siang sore hari ini today just now this morning bulan month")
_LEAD = _WHEN | _set("udah sudah udh sdh dah tolong tlg please pls bos boss kak min halo hai hi ok oke aku saya gw gue kita kami i we mau")
_VERB = _set("""beli bli beliin belikan dibeli kebeli belanja blanja belanjain bayar byr bayarin bayarkan dibayarin pengeluaran keluar kluar
    ngeluarin keluarin habis abis ngabisin ongkir jajan isi topup gajian servis service catat catet catatkan catetin catatin input inputin
    bought paid spent record log""")
_NAMES_ITSELF = _set("belanja blanja ongkir jajan gajian topup")      # "belanja 300rb" needs no thing
_COST_NOUN = _set("gaji gajian sewa servis service biaya ongkos ongkir belanja jajan tagihan token")
_GLUE = _set("seharga sebesar senilai total totalnya habis abis sama dan and the a an some")
_AT = _set("pasar toko warung supermarket indomaret alfamart")
_FOR = _set("buat untuk utk for on")
_TAIL = _WHEN | _set("pake pakai via lewat by in with cash tunai transfer tf qris debit kartu card kak bos boss min please pls dong makasih thanks thx")
_ODD_SIGN = re.compile(r"[^\w\s,.;:!?'\"()&½¼]")          # "3 @15rb", "2 x", "~88rb", a laughing face
_SHOULD = _set("harusnya seharusnya mestinya semestinya should")
_YESTERDAY = _set("kemarin kmrn kmren kemaren kemarennya yesterday semalam")
_OTHER_DAY = _set("""lalu tanggal tgl senin selasa rabu kamis jumat jum'at sabtu minggu monday tuesday wednesday thursday friday saturday
    sunday last ago""")
_ALREADY = re.compile(
    r"\b(?:udah|sudah|udh|sdh|dah|already)\s+(?:\w+\s+)?(?:(?:di|ke|ku|ter)?(?:catat|catet|input|masuk)\w*|recorded|logged)\b", re.I)
_NOT_RECORDED = re.compile(r"\b(?:belum|blm|blom|ga|gak|nggak|tidak)\s+(?:di|ke|ku|ter)?(?:catat|catet|input|masuk)\w*\b", re.I)


def _plain(text: str) -> str:
    """"Jangan lupa catat" is an order to write, not a no."""
    return _REMIND.sub(" ", text or "")


def says_no(text: str) -> bool:
    text = _plain(text)
    return bool(set(words_of(text)) & _NO or _NO_PAIRS.search(text))


def asks(text: str) -> bool:
    words = words_of(text)
    return bool(set(words) & _QUESTION) or bool(words) and (words[0] in _QUESTION_START or words[-1] in _QUESTION_END)


def _plans(words: list[str]) -> bool:
    """"Mau beli gas 88rb" is not a purchase yet; "mau catat gas 88rb" is one."""
    return any(w in _PLAN and not (i + 1 < len(words) and words[i + 1] in _RECORD) for i, w in enumerate(words))


def segments(text: str) -> list[str]:
    """"Beli gas 88rb sama telur 50rb, stok gula jadi 5 kg?" in its separate things."""
    cut = re.split(r"(?<=\?)|[;\n]|[,.](?!\d)|\b(?:sama|dan|and|terus|trus|lalu|plus|eh)\b|[&]", text or "")
    return [s.strip() for s in cut if s.strip()]


def part_about(text: str, name: str, number) -> str | None:
    """The part of a message with several things that holds this figure, when it also names
    this thing. "" when the thing stands in another part than its figure; None when the
    message does not name it at all."""
    want = _dec(number)
    mine = {w for w in words_of(name) if len(w) > 2 and not w[0].isdigit()}
    parts = [(s, set(words_of(s))) for s in segments(text)]
    if not any(mine & w for _, w in parts):
        return None
    for s, w in parts:
        if mine & w and (any(want in f.values for f in figures(words_of(s))) or (want == 0 and w & _GONE)):
            return s
    return ""


def part_with(text: str, number) -> str | None:
    """The first part that holds this figure."""
    want = _dec(number)
    return next((s for s in segments(text) if any(want in f.values for f in figures(words_of(s)))), None)


def _dec(number) -> Decimal | None:
    try:
        return Decimal(str(number))
    except ArithmeticError:
        return None


# ── stock ────────────────────────────────────────────────────────────────────


@dataclass
class Read:
    """What a message says about one change. `why` when nothing may be written:
    no | asks | plan | repair | sold | unit | figure."""
    verdict: str                     # sure | ask | nothing
    why: str = ""
    mode: str = "total"              # stock: total | added | used
    amount: Decimal | None = None    # in the item's own unit; rupiah for an expense
    unclear: bool = False            # stock: the words did not say whether it is a total or a change
    day: str = ""                    # expense: "yesterday" | "other"
    sum: tuple = ()                  # expense: ("x" | "+", the figures) when the amount was worked out


def _tag_question(words: list[str]) -> bool:
    return bool(set(words) & _YA) and not set(words) & _ORDER


def _signal(words: list[str], figs: list[Figure], fig: Figure) -> str:
    """What the words nearest to this figure make of it: total, added, used, from, sold or ""."""
    def kind(w):
        for name, group in (("from", _FROM), ("sold", _SOLD), ("added", _COMES_IN), ("used", _GOES_OUT), ("total", _TOTAL)):
            if w in group:
                return name
        return "used" if w in _GONE else ""

    lo = max([f.end + 1 for f in figs if f.end < fig.at], default=0)
    hi = min([f.at for f in figs if f.at > fig.end], default=len(words))
    for i in range(fig.at - 1, lo - 1, -1):
        if kind(words[i]):
            return kind(words[i])
    for i in range(fig.end + 1, hi):
        # "5 kg masuk", but in "nambah 5 kg jadi 8 kg" the "jadi" belongs to the 8.
        if kind(words[i]) and not (hi < len(words) and kind(words[i]) == "total"):
            return kind(words[i])
    return "total" if any(w in _TOTAL_WEAK for w in words[lo:hi]) else ""


def _odd_beside(amount: Decimal, now: Decimal | None) -> bool:
    """"Sisa 400" with 9 kg on the shelf: grams, or a slip. Only for a figure written without a unit."""
    return now is not None and (now <= 0 or not now / 10 <= amount <= now * 5)


def read_stock(text: str, item_name: str, unit: str, number, said_kind: str = "", now: Decimal | None = None) -> Read:
    """`said_kind`: what the model made of it, or what the assistant had just asked for;
    used only for the question when the words themselves do not tell. `now`: the present stock."""
    want = _dec(number)
    if says_no(text):
        return Read("nothing", "no")
    if asks(text):
        return Read("nothing", "asks")
    bare = re.sub(re.escape(item_name), " \x00 ", _plain(text), flags=re.I) if item_name else _plain(text)
    named = "\x00" in bare
    mine = {w for w in words_of(item_name) if len(w) > 1}
    words = [w[:-3] if w.endswith("nya") and w[:-3] in mine else w for w in words_of(bare.replace("\x00", " "))]
    if {"belum", "blm", "blom"} & set(words) or _plans(words):
        return Read("nothing", "plan")
    figs = figures(words)
    if set(words) & _SOLD and not set(words) & _TOTAL:
        return Read("nothing", "sold")
    named = named or bool(mine & set(words))
    known = (_FILLER | _TOTAL | _TOTAL_WEAK | mine) - _SHOULD
    if want == 0 and set(words) & _GONE and not figs:
        if set(words) & (_NOT_YET | _set("ga gak nggak tidak bukan not")):
            return Read("nothing", "figure")
        sure = named and set(words) <= known | _GONE and not _tag_question(words)
        return Read("sure" if sure else "ask", amount=Decimal(0))

    def value(f: Figure):
        """This figure in the item's unit, when it is the one the model meant."""
        for v in sorted(f.values):
            own = in_unit(v, written(f), unit)
            if want in (v, own):
                return v, own
        return None

    def written(f: Figure) -> str:
        return "" if f.unit in mine else f.unit      # "1000 cup" of Cup Plastik, kept in pcs

    hits = [(f, value(f), _signal(words, figs, f)) for f in figs if value(f)]
    hits = [h for h in hits if h[2] != "from"]
    if not hits:
        return Read("nothing", "figure")
    # "nambah 5 kg jadi 8 kg": the total says it all, whichever of the two the model took.
    stated = [(f, s) for f in figs for s in (_signal(words, figs, f),) if s == "total" and f.unit and len(f.values) == 1]
    if hits[0][2] in ("added", "used") and len(stated) == 1:
        f = stated[0][0]
        v = next(iter(f.values))
        hits = [(f, (v, in_unit(v, written(f), unit)), "total")]
    fig, (_, amount), signal = hits[0]
    if amount is None:
        return Read("nothing", "unit")
    if signal == "sold":
        return Read("nothing", "sold")
    if fig.big and signal != "total":
        return Read("nothing", "figure")     # that is a price
    # 1.500 kg is one and a half or fifteen hundred; 1.200 cups can only be twelve hundred.
    counted = _UNITS.get(unit.strip().lower(), ("piece",))[0] == "piece"
    fitting = [in_unit(v, written(fig), unit) for v in fig.values if not counted or v == v.to_integral_value()] or [amount]
    plain = fitting == [amount]
    if not plain:
        amount = min(fitting, key=lambda v: max(v / now, now / v) if now and v else v)
    mode = signal or (said_kind if said_kind in ("total", "added", "used") else "total")
    rest = [w for i, w in enumerate(words) if not fig.at <= i <= fig.end]
    sure = (
        signal == "total" and named and not fig.big and len(figs) == 1 and set(rest) <= known
        and not _tag_question(words) and plain and (fig.unit or not _odd_beside(amount, now))
        and (not written(fig) or same_unit(fig.unit, unit)) and said_kind in ("", "total")
    )
    return Read("sure" if sure else "ask", mode=mode, amount=amount, unclear=not signal)


# ── expenses ─────────────────────────────────────────────────────────────────

_LEAST_RUPIAH = 500


def may_change(text: str) -> bool:
    """Could this message be about something to write down? For when no model can tell."""
    return any(not asks(s) and bool(figures(w) or set(w) & _GONE) for s in segments(text) for w in (words_of(s),))


def small_talk(text: str, others: str = "") -> bool:
    """Of a message with several things: is every part without a figure a greeting, a question of its
    own, or about `others`, what the model made of the rest?"""
    chat = _LEAD | _TAIL | _FILLER | set(words_of(others))
    return all(figures(w) or set(w) & _GONE or asks(s) or set(w) <= chat for s in segments(text) for w in (words_of(s),))


def _short_order(words: list[str], what: str | None, verb: bool = True) -> bool:
    """Every word has its place in "[tadi] beli <what> <amount> [transfer]" or "keluar <amount> buat <what>".
    `what`: the model's description, the only words that may be unknown. None: nobody wrote one down."""
    if set(words) & (_DOUBTFUL | _YESTERDAY | _OTHER_DAY | _SOLD) or _tag_question(words):
        return False
    figs = figures(words)
    amounts = [f for f in figs if (not f.unit or f.big) and (f.big or max(f.values) >= _LEAST_RUPIAH)]
    if len(amounts) != 1:
        return False
    marks = ["" if any(f.at <= i <= f.end for f in figs) else w for i, w in enumerate(words)]
    marks[amounts[0].at] = "="
    marks = [w for w in marks if w and w != "rp"]
    i, last = 0, ""
    while i < len(marks) and (marks[i] in _LEAD or marks[i] in _VERB):
        last = marks[i] if marks[i] in _VERB else last
        i += 1
    if verb and not last:
        return False
    at = marks.index("=")
    before, after = marks[i:at], marks[at + 1:]
    if after and after[0] in _FOR and not before:
        after = after[1:]
        while after and after[0] in _VERB:
            after = after[1:]
        n = next((k for k, w in enumerate(after) if w in _TAIL), len(after))
        before, after = after[:n], after[n:]
    if not set(after) <= _TAIL | (_YA if set(words) & _ORDER else set()):
        return False
    thing = [w for k, w in enumerate(before) if w not in _GLUE | _WHEN and not (w == "di" and before[k + 1:k + 2] and before[k + 1] in _AT)
             and not (w in _AT and k and before[k - 1] == "di")]
    if not thing:
        return last in _NAMES_ITSELF
    if what is None:
        strange = len(thing) > 4
    else:
        strange = not set(thing) <= set(words_of(what)) | _COST_NOUN
    return not strange and not set(thing) & ((_COMES_IN | _GOES_OUT | _FROM) - _COST_NOUN)


def _worked_out(want: Decimal, figs: list[Figure], money: list[Figure]) -> tuple:
    """"2 tabung 88rb" is 176rb, "sayur 15rb sama tempe 10rb" is 25rb: which figures make this amount."""
    for a, b in combinations([f.values for f in figs], 2):
        for x, y in product(a, b):
            if want == x * y:
                return "x", (x, y)
            if want == x + y:
                return "+", (x, y)
    most = tuple(max(f.values) for f in money)
    return ("+", most) if len(most) > 1 and want == sum(most) else ()


def read_expense(text: str, number, *, whole: str = "", what: str | None = None) -> Read:
    """`whole`: the full message when `text` is one part of it: in "beli gas 88rb sama telur
    50rb" the "beli" counts for the eggs too. `what`: the description the model wrote."""
    want = _dec(number)
    plain = _plain(text)
    words = words_of(plain)
    known = set(words)
    if says_no(text):
        return Read("nothing", "no", amount=want)
    if _ALREADY.search(plain):
        return Read("nothing", "asks", amount=want)
    if asks(plain) and not _NOT_RECORDED.search(plain) or "kok" in known:
        return Read("nothing", "asks", amount=want)
    if known & _REPAIR:
        return Read("nothing", "repair", amount=want)
    if _plans(words):
        return Read("nothing", "plan", amount=want)
    figs = figures(words)
    money = [f for f in figs if not f.unit or f.big]
    values = [f.values for f in money]
    if want is not None and 0 < want < _LEAST_RUPIAH and any(want in v for v in values):
        want *= 1000                                                          # "bayar gas 88": 88 ribu?
    if want is None or want < _LEAST_RUPIAH or not money:
        return Read("nothing", "figure", amount=want)
    single = any(want in v for v in values)
    how = () if single or whole else _worked_out(want, figs, money)
    # "gas 88": 88 ribu? "telur 1.250": 1,25 juta?
    short = any(want in (x * 1000, x * 1_000_000) for v in values for x in v if x < 10_000)
    if not (single or how or short):
        return Read("nothing", "figure", amount=want)
    # "Beli gas 88rb sama telur 50rb": for the eggs the part with the "beli" has to be in order too, and its day is theirs.
    parts = segments(_plain(whole)) if whole else []
    before = parts[:parts.index(plain.strip())] if plain.strip() in parts else []
    chain = [words]
    while whole and before and not known & _VERB and not set(chain[-1]) & _VERB:
        chain.append(words_of(before.pop()))
    said = set().union(*chain)
    sure = (
        single and not _ODD_SIGN.search(whole or text) and bool(said & _VERB) and _short_order(words, what, verb=len(chain) == 1)
        and not any(_plans(c) for c in chain) and all(_short_order(c, None, verb=c is chain[-1]) for c in chain[1:])
    )
    day = "yesterday" if said & _YESTERDAY else "other" if said & _OTHER_DAY else ""
    return Read("sure" if sure else "ask", amount=want, day=day, sum=how)


def each_said(numbers: list, text: str) -> bool:
    """Several changes in one message: every one has a figure of its own. No adding up here,
    or "gas 88rb, telur 50rb" could be booked a third time as 138rb."""
    words = words_of(text)
    left = [f.values | {v * k for v in f.values for k in (Decimal("0.001"), Decimal(1000)) if f.unit in _UNITS} for f in figures(words)]
    left += [{Decimal(0)} for w in words if w in _GONE and w not in _WORD_VALUES]
    for number in numbers:
        want = _dec(number)
        mine = next((r for r in left if want in r), None)
        if mine is None:
            return False
        left.remove(mine)
    return True
