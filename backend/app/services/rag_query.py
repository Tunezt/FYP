"""General date and Rupiah amount parser for natural-language receipt questions.

Supports Indonesian, Malay, and English owner messages (digits, shorthands,
spelled-out number words, Indonesian DD/MM dates, named months, and relative
periods resolved in the business's timezone). Pure Python — no DB, no LLM,
and no test-specific phrase lists.
"""
from __future__ import annotations

import calendar
import re
import unicodedata
from dataclasses import dataclass
from datetime import date, datetime, timedelta, timezone
from decimal import Decimal, InvalidOperation

from app.ai.periods import business_day

_EN_MONTH_NAMES = [
    "", "January", "February", "March", "April", "May", "June",
    "July", "August", "September", "October", "November", "December",
]
_EN_WEEKDAYS = [
    "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday", "Sunday",
]

# Indonesian/Malay & English day-of-month words (1..31) for spelled-out dates
# like "tanggal empat belas maret 2026" or "fourteenth of March".
_DAY_WORDS: dict[str, int] = {
    "satu": 1, "pertama": 1, "one": 1, "first": 1,
    "dua": 2, "two": 2, "second": 2,
    "tiga": 3, "three": 3, "third": 3,
    "empat": 4, "four": 4, "fourth": 4,
    "lima": 5, "five": 5, "fifth": 5,
    "enam": 6, "six": 6, "sixth": 6,
    "tujuh": 7, "seven": 7, "seventh": 7,
    "delapan": 8, "lapan": 8, "eight": 8, "eighth": 8,
    "sembilan": 9, "nine": 9, "ninth": 9,
    "sepuluh": 10, "ten": 10, "tenth": 10,
    "sebelas": 11, "eleven": 11, "eleventh": 11,
    "dua belas": 12, "twelve": 12, "twelfth": 12,
    "tiga belas": 13, "thirteen": 13, "thirteenth": 13,
    "empat belas": 14, "fourteen": 14, "fourteenth": 14,
    "lima belas": 15, "fifteen": 15, "fifteenth": 15,
    "enam belas": 16, "sixteen": 16, "sixteenth": 16,
    "tujuh belas": 17, "seventeen": 17, "seventeenth": 17,
    "delapan belas": 18, "lapan belas": 18, "eighteen": 18, "eighteenth": 18,
    "sembilan belas": 19, "nineteen": 19, "nineteenth": 19,
    "dua puluh": 20, "twenty": 20, "twentieth": 20,
    "dua puluh satu": 21, "twenty one": 21, "twenty-one": 21, "twenty first": 21, "twenty-first": 21,
    "dua puluh dua": 22, "twenty two": 22, "twenty-two": 22, "twenty second": 22, "twenty-second": 22,
    "dua puluh tiga": 23, "twenty three": 23, "twenty-three": 23, "twenty third": 23, "twenty-third": 23,
    "dua puluh empat": 24, "twenty four": 24, "twenty-four": 24, "twenty fourth": 24, "twenty-fourth": 24,
    "dua puluh lima": 25, "twenty five": 25, "twenty-five": 25, "twenty fifth": 25, "twenty-fifth": 25,
    "dua puluh enam": 26, "twenty six": 26, "twenty-six": 26, "twenty sixth": 26, "twenty-sixth": 26,
    "dua puluh tujuh": 27, "twenty seven": 27, "twenty-seven": 27, "twenty seventh": 27, "twenty-seventh": 27,
    "dua puluh delapan": 28, "dua puluh lapan": 28, "twenty eight": 28, "twenty-eight": 28, "twenty eighth": 28, "twenty-eighth": 28,
    "dua puluh sembilan": 29, "twenty nine": 29, "twenty-nine": 29, "twenty ninth": 29, "twenty-ninth": 29,
    "tiga puluh": 30, "thirty": 30, "thirtieth": 30,
    "tiga puluh satu": 31, "thirty one": 31, "thirty-one": 31, "thirty first": 31, "thirty-first": 31,
}
_DAY_WORD_ALT = "|".join(re.escape(k) for k in sorted(_DAY_WORDS.keys(), key=len, reverse=True))

# Indonesian, Malay, and English calendar month names & standard abbreviations.
_MONTH_MAP: dict[str, int] = {
    "jan": 1, "januari": 1, "january": 1,
    "feb": 2, "peb": 2, "februari": 2, "pebruari": 2, "february": 2,
    "mar": 3, "maret": 3, "march": 3, "mac": 3,
    "apr": 4, "april": 4,
    "mei": 5, "may": 5,
    "jun": 6, "juni": 6, "june": 6,
    "jul": 7, "juli": 7, "july": 7,
    "agu": 8, "agt": 8, "agst": 8, "agustus": 8, "aug": 8, "august": 8, "ogos": 8,
    "sep": 9, "sept": 9, "september": 9,
    "okt": 10, "oktober": 10, "oct": 10, "october": 10,
    "nov": 11, "nop": 11, "november": 11, "nopember": 11,
    "des": 12, "desember": 12, "dec": 12, "december": 12, "dis": 12, "disember": 12,
}
_MONTH_ALT = "|".join(sorted(_MONTH_MAP.keys(), key=len, reverse=True))

_MAY_VERB_FOLLOWERS = frozenset({
    "i", "we", "you", "they", "he", "she", "it", "have", "be", "not", "need", "want", "ask", "see", "get",
})

# Small cardinal words for relative counts ("2 hari lalu", "dua hari lalu", "three days ago").
_SMALL_COUNTS: dict[str, int] = {
    "se": 1, "a": 1, "an": 1, "satu": 1, "one": 1,
    "dua": 2, "two": 2, "tiga": 3, "three": 3, "empat": 4, "four": 4,
    "lima": 5, "five": 5, "enam": 6, "six": 6, "tujuh": 7, "seven": 7,
    "delapan": 8, "lapan": 8, "eight": 8, "sembilan": 9, "nine": 9,
    "sepuluh": 10, "ten": 10, "sebelas": 11, "eleven": 11,
    "dua belas": 12, "twelve": 12, "empat belas": 14, "fourteen": 14,
    "tiga puluh": 30, "thirty": 30,
}

# Number-word vocabulary (Indonesian, Malay, English).
_UNIT_WORDS: dict[str, int] = {
    "nol": 0, "kosong": 0, "zero": 0,
    "satu": 1, "one": 1,
    "dua": 2, "two": 2,
    "tiga": 3, "three": 3,
    "empat": 4, "four": 4,
    "lima": 5, "five": 5,
    "enam": 6, "six": 6,
    "tujuh": 7, "seven": 7,
    "delapan": 8, "lapan": 8, "eight": 8,
    "sembilan": 9, "nine": 9,
}
_TEEN_TEN_WORDS: dict[str, int] = {
    "sepuluh": 10, "ten": 10,
    "sebelas": 11, "eleven": 11,
    "twelve": 12, "thirteen": 13, "fourteen": 14, "fifteen": 15,
    "sixteen": 16, "seventeen": 17, "eighteen": 18, "nineteen": 19,
    "twenty": 20, "thirty": 30, "forty": 40, "fourty": 40,
    "fifty": 50, "sixty": 60, "seventy": 70, "eighty": 80, "ninety": 90,
}
_SCALES_THOUSAND = frozenset({"ribu", "rebu", "rb", "rbu", "k", "thousand", "ribuan", "rban"})
_SCALES_MILLION = frozenset({"juta", "jt", "million", "jutaan", "jtan"})
_SCALES_BILLION = frozenset({"miliar", "milyar", "billion"})
_APPROX_SCALES = frozenset({"ribuan", "jutaan", "rban", "jtan"})
_SE_SCALES: dict[str, int] = {
    "seratus": 100,
    "seribu": 1_000,
    "serebu": 1_000,
    "sejuta": 1_000_000,
    "semiliar": 1_000_000_000,
    "semilyar": 1_000_000_000,
}
_CURRENCY_WORDS = frozenset({"rp", "idr", "rupiah"})
_MONEY_SHORTHANDS = frozenset({"rb", "rbu", "rban", "jt", "jtan"})
_TOTAL_CUE_WORDS = frozenset({
    "total", "totalnya", "jumlah", "jumlahnya", "nominal", "nominalnya",
    "bayar", "dibayar", "pembayaran", "senilai", "seharga", "sebesar",
    "subtotal", "abis", "habis", "amount", "worth", "cost", "paid", "spent",
})
# Strict receipt-total cues that unambiguously refer to the whole receipt's Total line
# (never a single line item price like "kecap seharga 45rb").
_STRICT_TOTAL_CUES = frozenset({
    "total", "totalnya", "subtotal", "nominal", "nominalnya", "jumlah", "jumlahnya",
})
_APPROX_WORDS = frozenset({
    "sekitar", "sekitaran", "kisaran", "hampir", "kira", "kira2",
    "about", "around", "roughly", "approx", "approximately", "~", "-an",
})
# Pure measurement, packaging, count, and time units (never product names or material adjectives).
_QUANTITY_UNITS = frozenset({
    "kg", "kilo", "kilogram", "kilograms", "g", "gr", "gram", "grams", "mg",
    "l", "lt", "ltr", "liter", "liters", "litre", "litres", "ml", "cc",
    "pcs", "pc", "piece", "pieces", "buah", "biji", "butir",
    "cup", "cups", "gelas",
    "dus", "box", "boxes", "pack", "packs", "pak",
    "botol", "bottle", "bottles", "kaleng", "can", "cans",
    "karung", "sack", "ikat", "lembar", "sheet", "sheets",
    "bungkus", "sachet", "porsi", "portion", "portions",
    "ekor", "potong", "slice", "slices", "tray", "krat", "crate",
    "galon", "tabung", "roll", "rol", "meter", "cm", "mm", "km",
    "jenis", "macam", "tipe", "varian", "variant", "item", "items", "barang",
    "orang", "pax", "meja", "table",
    "hari", "day", "days", "minggu", "pekan", "week", "weeks",
    "bulan", "month", "months", "tahun", "year", "years",
    "jam", "hour", "hours", "menit", "minute", "minutes", "kali", "times", "x",
})

# Words that signal negation, exclusion, comparison, approximation, or ranking —
# queries with any of these must never bypass the judge via pure-structured or fast-accept.
_MODIFIER_WORDS = frozenset({
    "bukan", "selain", "tanpa", "kecuali", "without", "except", "never",
    "sebelum", "setelah", "sesudah", "before", "after", "sejak", "since",
    "terakhir", "terbaru", "pertama", "termahal", "termurah", "paling",
    "mahal", "murah", "latest", "newest", "oldest", "cheapest", "expensive",
    "highest", "lowest", "biggest", "largest", "smallest", "first", "last",
    "lebih", "kurang", "atas", "bawah", "diatas", "dibawah",
    "over", "under", "above", "below", "more", "less",
    "sekitar", "sekitaran", "kisaran", "kira", "kira2", "hampir",
    "around", "about", "roughly", "approx", "approximately",
})

NEGATIONS = frozenset({"bukan", "selain", "tanpa", "kecuali", "without", "except"})

# Words that ask for the newest one ("terakhir kali", "paling baru", "most recently"). They say
# how to order the notas, not which nota it is, so they never make a name match uncertain.
_NEWEST_RE = re.compile(
    r"\b(?:(?:yang|yg)\s+)?(?:"
    r"(?:(?:paling|plg)\s+)?(?:terakhir|terakir|terahir|trakhir|trakir|trahir|terkhir|trkhir|trkhr|terbaru|terkini)|"
    r"(?:paling|plg)\s+(?:akhir|baru)|"
    r"(?:the\s+)?(?:latest|newest|last|most\s+recent(?:ly)?|recently)"
    r")(?:\s+(?:kali|time))?\b"
)
_WHEN_RE = re.compile(r"\b(?:kapan|kpn|kapn|kpan|bila|bilakah|when)\b")
# With one of these the owner wants another order than newest first.
_OTHER_ORDER = frozenset({
    "pertama", "first", "oldest", "terlama", "paling", "termahal", "termurah", "mahal", "murah", "cheapest",
    "expensive", "highest", "lowest", "biggest", "largest", "smallest",
})

# Strictly non-item, non-supplier grammar / receipt-noun / politeness words.
# Deliberately excludes any food/drink/supplier/modifier word (e.g. "tahu" = tofu,
# "toko", "pasar", "terakhir", "mahal", "bukan") so pure-structured mode never
# falsely accepts a query that constrains an item, supplier, or ranking.
_PURE_STRUCTURED_FILLER = frozenset({
    "nota", "notanya", "struk", "struknya", "bon", "bonnya", "kwitansi", "kuitansi", "faktur",
    "resit", "resitnya",
    "receipt", "receipts", "invoice", "invoices", "bill", "bills", "slip",
    "bukti", "catatan", "riwayat", "history", "record", "records",
    "belanja", "belanjaan", "beli", "membeli", "dibeli", "ngebeli", "pembelian", "transaksi",
    "purchase", "purchased", "purchases", "buy", "bought", "buying", "spend", "spent", "spending",
    "order", "ordered", "pesan", "pesanan", "isi", "isinya", "detail", "details", "rincian",
    "daftar", "list", "item", "items", "barang", "barangnya",
    "tanggal", "tgl", "date", "dated", "waktu", "pas", "saat", "pada", "bulan", "bln",
    "total", "totalnya", "jumlah", "jumlahnya", "nominal", "nominalnya",
    "bayar", "dibayar", "pembayaran", "senilai", "seharga", "sebesar", "harga", "harganya",
    "abis", "habis", "amount", "worth", "cost", "paid", "price", "rp", "idr", "rupiah",
    "apa", "apakah", "aja", "saja", "mana", "dimana", "kapan", "berapa", "brp", "gimana", "bagaimana",
    "ada", "punya", "masih", "pernah", "sudah", "udah", "sdh", "blm", "belum",
    "ga", "gak", "ngga", "nggak", "enggak", "tidak", "tak", "tdk", "kah", "kan",
    "yang", "yg", "itu", "ini", "tu", "ni", "nya", "dan", "atau", "sama", "sm", "dengan", "dgn",
    "di", "ke", "dari", "dr", "buat", "untuk", "utk",
    "ya", "yah", "dong", "dongs", "sih", "nih", "deh", "lah", "lho", "lo",
    "tolong", "tlg", "minta", "coba", "bisa", "boleh", "mau", "ingin", "perlu", "butuh",
    "cari", "cariin", "carikan", "cek", "cekin", "lihat", "liat", "liatin",
    "tampilkan", "tunjukin", "kirim", "kirimin", "kirimkan", "kasih", "lagi", "lg",
    "aku", "saya", "sy", "gue", "gw", "kita", "kami", "kamu", "km",
    "the", "a", "an", "of", "for", "from", "to", "in", "on", "at", "by", "with", "and", "or",
    "is", "are", "was", "were", "be", "been", "do", "does", "did", "have", "has", "had",
    "can", "could", "would", "will", "please", "pls", "plz",
    "what", "which", "where", "when", "how", "much", "any", "there", "that", "this", "it",
    "i", "me", "my", "we", "our", "you", "your",
    "show", "find", "get", "check", "see", "send", "give", "need", "look", "looking",
})


def _fold(text: str) -> str:
    return unicodedata.normalize("NFKD", text or "").encode("ascii", "ignore").decode().lower()


def _last_day(year: int, month: int) -> int:
    return calendar.monthrange(year, month)[1]


def _safe_date(year: int, month: int, day: int) -> date | None:
    try:
        return date(year, month, day)
    except ValueError:
        return None


def _norm_year(raw: str) -> int | None:
    y = int(raw.lstrip("'"))
    if y < 100:
        y += 2000
    return y if 2000 <= y <= 2099 else None


@dataclass(frozen=True)
class DateFilter:
    """A parsed date, month-day, or date range from a receipt question."""

    kind: str  # "exact" | "month_day" | "range"
    start: date | None = None
    end: date | None = None
    month: int | None = None
    day: int | None = None
    day_min: int | None = None
    day_max: int | None = None
    explicit: bool = True
    approximate: bool = False
    raw: str = ""

    def matches(self, d: date) -> bool:
        if self.kind == "exact":
            return self.start is not None and d == self.start
        if self.kind == "range":
            if self.start is not None and d < self.start:
                return False
            if self.end is not None and d > self.end:
                return False
            return True
        if self.kind == "month_day":
            if self.month is not None and d.month != self.month:
                return False
            if self.day is not None:
                return d.day == self.day
            lo = self.day_min or 1
            hi = self.day_max or 31
            return lo <= d.day <= hi
        return False

    def describe(self) -> str:
        prefix = "around " if self.approximate else ""
        if self.kind == "exact" and self.start is not None:
            wd = _EN_WEEKDAYS[self.start.weekday()]
            return f"{prefix}{self.start.isoformat()} ({wd}, {self.start.day} {_EN_MONTH_NAMES[self.start.month]} {self.start.year})"
        if self.kind == "range":
            if self.start and self.end:
                if self.start == self.end:
                    wd = _EN_WEEKDAYS[self.start.weekday()]
                    return f"{prefix}{self.start.isoformat()} ({wd}, {self.start.day} {_EN_MONTH_NAMES[self.start.month]} {self.start.year})"
                return f"{prefix}{self.start.isoformat()} to {self.end.isoformat()}"
            if self.start:
                return f"on or after {self.start.isoformat()}"
            if self.end:
                return f"on or before {self.end.isoformat()}"
        if self.kind == "month_day" and self.month is not None:
            mname = _EN_MONTH_NAMES[self.month]
            if self.day is not None:
                return f"{prefix}{self.day} {mname} (any year)"
            if self.day_min and self.day_max and (self.day_min > 1 or self.day_max < 31):
                return f"{prefix}{mname} days {self.day_min}-{self.day_max}"
            return f"{prefix}{mname}"
        return self.raw


@dataclass(frozen=True)
class AmountFilter:
    """A parsed Rupiah amount constraint."""

    value: Decimal
    approximate: bool = False
    op: str = "eq"  # "eq" | "gte" | "lte"
    total_cue: bool = False
    strict_total: bool = False
    raw: str = ""

    def matches(self, amount: Decimal, *, approx_pct: Decimal = Decimal("0.15")) -> bool:
        if self.op == "gte":
            return amount >= self.value
        if self.op == "lte":
            return amount <= self.value
        if self.approximate:
            band = max(self.value * approx_pct, Decimal("10000"))
            return abs(amount - self.value) <= band
        return abs(amount - self.value) <= Decimal("1")

    def describe(self) -> str:
        formatted = f"Rp {self.value:,.0f} ({int(self.value)})"
        if self.op == "gte":
            return f">= {formatted}"
        if self.op == "lte":
            return f"<= {formatted}"
        if self.approximate:
            return f"approximately {formatted}"
        return formatted


@dataclass(frozen=True)
class ParsedReceiptQuery:
    raw: str
    dates: tuple[DateFilter, ...]
    amounts: tuple[AmountFilter, ...]
    residual_words: tuple[str, ...]
    has_unparsed_numbers: bool
    has_negation_or_modifier: bool
    today: date
    # "kapan" or "terakhir": the answer is the newest nota that matches.
    newest_first: bool = False
    # The same question without the words that ask for the newest one; None when it has none.
    unordered: "ParsedReceiptQuery | None" = None

    @property
    def has_date_or_amount(self) -> bool:
        return bool(self.dates or self.amounts)

    @property
    def is_pure_structured(self) -> bool:
        """True only when the question asks strictly by exact date(s) and/or exact
        total amount(s), with no remaining item/supplier/modifier/quantity words."""
        if not self.has_date_or_amount:
            return False
        if self.residual_words or self.has_unparsed_numbers or self.has_negation_or_modifier:
            return False
        if any(d.approximate or (d.kind == "range" and (d.start is None or d.end is None)) for d in self.dates):
            return False
        if any(a.approximate or a.op != "eq" for a in self.amounts):
            return False
        return True

    def format_judge_hints(self) -> str:
        """Compact, normalized date/amount hints for the LLM judge prompt."""
        wd = _EN_WEEKDAYS[self.today.weekday()]
        lines = [f"Today's date: {self.today.isoformat()} ({wd}, {self.today.day} {_EN_MONTH_NAMES[self.today.month]} {self.today.year})"]
        if self.dates or self.amounts:
            lines.append("Parsed details from question (Indonesian DD/MM date convention):")
            for df in self.dates:
                tag = "relative" if not df.explicit else "date"
                lines.append(f"- {tag.capitalize()}: {df.describe()}")
            for af in self.amounts:
                label = "Receipt total" if (af.strict_total or not self.residual_words) else "Amount"
                lines.append(f"- {label}: {af.describe()}")
        return "\n".join(lines)


# ── Stage 1: Date parsing ────────────────────────────────────────────────────

_DATE_PREFIX_RE = re.compile(
    r"(?:(?:sekitar(?:an)?|kira-?kira|kira2|kurang\s+lebih|around|about|approx(?:imately)?|~)\s+)?"
    r"(?:(?:sebelum|before|prior\s+to|sampai|hingga|until|s\.?d\.?|setelah|sesudah|after|sejak|since|mulai)\s+)?"
    r"(?:(?:pada|di|on|in|for|from|dari)\s+)?"
    r"(?:(?:tanggal|tgl\.?|date|dated|bulan|bln\.?)\s+)?$"
)

_RE_MONTH_DAY_RANGE = re.compile(
    rf"\b(?:(?:antara|between)\s+)?(0?[1-9]|[12]\d|3[01])\s*(?:-|–|—|sampai|hingga|s\.?d\.?|to|until|and)\s*"
    rf"(0?[1-9]|[12]\d|3[01])\s+({_MONTH_ALT})(?:,?\s+(20\d{{2}}|'\d{{2}}))?\b"
)
_RE_MONTH_FIRST_RANGE = re.compile(
    rf"\b({_MONTH_ALT})\s+(0?[1-9]|[12]\d|3[01])\s*(?:-|–|—|to|until|sampai|hingga)\s*"
    rf"(0?[1-9]|[12]\d|3[01])(?:,?\s+(20\d{{2}}|'\d{{2}}))?\b"
)
_RE_ISO_DATE = re.compile(r"\b(20\d{2})[-/](0?[1-9]|1[0-2])[-/](0?[1-9]|[12]\d|3[01])\b")
_RE_NUM_DATE_SLASH = re.compile(r"\b(0?[1-9]|[12]\d|3[01])[/-](0?[1-9]|[12]\d|3[01])[/-](20\d{2}|\d{2})\b")
_RE_NUM_DATE_DOT = re.compile(r"\b(0?[1-9]|[12]\d|3[01])\.(0?[1-9]|[12]\d|3[01])\.(20\d{2})\b")
_RE_DAY_MONTH = re.compile(
    rf"\b(0?[1-9]|[12]\d|3[01])(?:st|nd|rd|th)?\s+(?:(?:of|bulan|bln\.?)\s+)?({_MONTH_ALT})(?:,?\s+(?:(?:tahun|thn\.?)\s+)?(20\d{{2}}|'\d{{2}}))?\b"
)
_RE_WORD_DAY_MONTH = re.compile(
    rf"\b({_DAY_WORD_ALT})\s+(?:(?:of|bulan|bln\.?)\s+)?({_MONTH_ALT})(?:,?\s+(?:(?:tahun|thn\.?)\s+)?(20\d{{2}}|'\d{{2}}))?\b"
)
_RE_MONTH_DAY = re.compile(
    rf"\b({_MONTH_ALT})\s+(0?[1-9]|[12]\d|3[01])(?:st|nd|rd|th)?(?:,?\s+(20\d{{2}}|'\d{{2}}))?\b"
)
_RE_MONTH_WORD_DAY = re.compile(
    rf"\b({_MONTH_ALT})\s+({_DAY_WORD_ALT})(?:,?\s+(20\d{{2}}|'\d{{2}}))?\b"
)
_RE_DAY_BULAN_NUM = re.compile(
    r"\b(0?[1-9]|[12]\d|3[01])\s+(?:bulan|bln\.?)\s+(0?[1-9]|1[0-2])(?:\s+(?:(?:tahun|thn\.?)\s+)?(20\d{2}))?\b"
)
_RE_BULAN_NUM = re.compile(
    r"\b(?:bulan|bln\.?)\s+(0?[1-9]|1[0-2])(?:\s+(?:(?:tahun|thn\.?)\s+)?(20\d{2}))?\b"
)
_RE_MONTH_YEAR_SLASH = re.compile(r"\b(0?[1-9]|1[0-2])/(20\d{2})\b")
_RE_SHORT_NUM_DATE = re.compile(r"\b(0?[1-9]|[12]\d|3[01])/(0?[1-9]|1[0-2])\b")
_RE_SHORT_DASH_DATE = re.compile(r"\b(?:tanggal|tgl\.?|date|on)\s+(0?[1-9]|[12]\d|3[01])-(0?[1-9]|1[0-2])\b")
_RE_PART_MONTH = re.compile(
    rf"\b(awal|early|pertengahan|tengah|mid|middle\s+of|akhir|late|end\s+of)\s+(?:bulan\s+)?({_MONTH_ALT})(?:nya)?(?:\s+(20\d{{2}}))?\b"
)
_RE_WHOLE_MONTH = re.compile(
    rf"\b(?:(?:bulan|bln\.?|month)\s+)?({_MONTH_ALT})(?:nya)?(?:\s+(20\d{{2}}))?\b"
)

_SMALL_NUM_ALT = "|".join(sorted(_SMALL_COUNTS.keys(), key=len, reverse=True))
_RE_REL_DAYS_AGO = re.compile(
    rf"\b(\d{{1,2}}|{_SMALL_NUM_ALT})\s+(?:hari\s+(?:(?:yang|yg)\s+)?(?:lalu|silam|kemarin|kemaren)|days?\s+ago)\b"
)
_RE_REL_LAST_N_DAYS = re.compile(
    rf"\b(?:(?:last|past)\s+(\d{{1,2}}|{_SMALL_NUM_ALT})\s+days?|(\d{{1,2}}|{_SMALL_NUM_ALT})\s+hari\s+terakhir)\b"
)
_RE_REL_WEEKS_AGO = re.compile(
    rf"\b(\d{{1,2}}|{_SMALL_NUM_ALT})\s+(?:(?:minggu|pekan)\s+(?:(?:yang|yg)\s+)?lalu|weeks?\s+ago)\b"
)
_RE_REL_FIXED = re.compile(
    r"\b("
    r"kemarin\s+lusa|kemaren\s+lusa|kelmarin\s+dulu|day\s+before\s+yesterday|"
    r"hari\s+ini|harini|hr\s+ini|today|"
    r"sehari\s+(?:(?:yang|yg)\s+)?lalu|kemarin|kemaren|kmrn|kelmarin|semalam|yesterday|"
    r"(?:minggu|pekan)\s+ini|this\s+week|"
    r"seminggu\s+(?:(?:yang|yg)\s+)?lalu|(?:minggu|pekan)\s+(?:lalu|kemarin|kemaren|kmrn)|last\s+week|"
    r"awal\s+bulan\s+ini|akhir\s+bulan\s+ini|awal\s+bulan\s+lalu|akhir\s+bulan\s+lalu|"
    r"bulan\s+ini|this\s+month|"
    r"sebulan\s+(?:(?:yang|yg)\s+)?lalu|bulan\s+(?:lalu|kemarin|kemaren|kmrn)|last\s+month"
    r")\b"
)


def _overlaps(span: tuple[int, int], used: list[tuple[int, int]]) -> bool:
    return any(not (span[1] <= a or span[0] >= b) for a, b in used)


def _date_qualifier(text: str, start: int) -> tuple[str | None, bool, int]:
    """Inspect text immediately before `start` for comparative/approximate/date-cue words.
    Returns (comparative: 'before'|'until'|'after'|'since'|None, approximate, expanded_start)."""
    window = text[max(0, start - 35):start]
    m = _DATE_PREFIX_RE.search(window)
    if not m or not m.group(0):
        return None, False, start
    prefix = m.group(0)
    exp_start = start - len(prefix)
    approx = bool(re.search(r"sekitar|kira|kurang\s+lebih|around|about|approx|~", prefix))
    comp = None
    if re.search(r"\b(sebelum|before|prior\s+to)\b", prefix):
        comp = "before"
    elif re.search(r"\b(sampai|hingga|until|s\.?d\.?)\b", prefix):
        comp = "until"
    elif re.search(r"\b(setelah|sesudah|after)\b", prefix):
        comp = "after"
    elif re.search(r"\b(sejak|since|mulai)\b", prefix):
        comp = "since"
    return comp, approx, exp_start


def _apply_date_qualifier(df: DateFilter, comp: str | None, approx: bool) -> DateFilter:
    if comp is None:
        return DateFilter(
            kind=df.kind, start=df.start, end=df.end, month=df.month, day=df.day,
            day_min=df.day_min, day_max=df.day_max, explicit=df.explicit,
            approximate=df.approximate or approx, raw=df.raw,
        )
    if df.kind == "exact" and df.start is not None:
        d = df.start
        if comp == "before":
            return DateFilter(kind="range", start=None, end=d - timedelta(days=1), explicit=df.explicit, raw=df.raw)
        if comp == "until":
            return DateFilter(kind="range", start=None, end=d, explicit=df.explicit, raw=df.raw)
        if comp == "after":
            return DateFilter(kind="range", start=d + timedelta(days=1), end=None, explicit=df.explicit, raw=df.raw)
        if comp == "since":
            return DateFilter(kind="range", start=d, end=None, explicit=df.explicit, raw=df.raw)
    return df


def _small_int(raw: str) -> int | None:
    raw = raw.strip()
    if raw.isdigit():
        n = int(raw)
        return n if 1 <= n <= 90 else None
    return _SMALL_COUNTS.get(raw)


def _extract_dates(text: str, today: date) -> tuple[list[DateFilter], list[tuple[int, int]]]:
    found: list[tuple[int, DateFilter]] = []
    used: list[tuple[int, int]] = []

    def add(span: tuple[int, int], df: DateFilter) -> None:
        comp, approx, exp_start = _date_qualifier(text, span[0])
        df2 = _apply_date_qualifier(df, comp, approx)
        found.append((exp_start, df2))
        used.append((exp_start, span[1]))

    # D1a: 10-20 Oktober [2026]
    for m in _RE_MONTH_DAY_RANGE.finditer(text):
        if _overlaps(m.span(), used):
            continue
        d1, d2, month = int(m.group(1)), int(m.group(2)), _MONTH_MAP[m.group(3)]
        if d1 > d2:
            d1, d2 = d2, d1
        yr = _norm_year(m.group(4)) if m.group(4) else None
        if yr:
            s = _safe_date(yr, month, d1)
            e = _safe_date(yr, month, min(d2, _last_day(yr, month)))
            if s and e:
                add(m.span(), DateFilter(kind="range", start=s, end=e, explicit=True, raw=m.group(0)))
        else:
            add(m.span(), DateFilter(kind="month_day", month=month, day_min=d1, day_max=d2, explicit=True, raw=m.group(0)))

    # D1b: October 5-15, [2026]
    for m in _RE_MONTH_FIRST_RANGE.finditer(text):
        if _overlaps(m.span(), used):
            continue
        month, d1, d2 = _MONTH_MAP[m.group(1)], int(m.group(2)), int(m.group(3))
        if d1 > d2:
            d1, d2 = d2, d1
        yr = _norm_year(m.group(4)) if m.group(4) else None
        if yr:
            s = _safe_date(yr, month, d1)
            e = _safe_date(yr, month, min(d2, _last_day(yr, month)))
            if s and e:
                add(m.span(), DateFilter(kind="range", start=s, end=e, explicit=True, raw=m.group(0)))
        else:
            add(m.span(), DateFilter(kind="month_day", month=month, day_min=d1, day_max=d2, explicit=True, raw=m.group(0)))

    # D2: ISO YYYY-MM-DD / YYYY/MM/DD
    for m in _RE_ISO_DATE.finditer(text):
        if _overlaps(m.span(), used):
            continue
        d = _safe_date(int(m.group(1)), int(m.group(2)), int(m.group(3)))
        if d:
            add(m.span(), DateFilter(kind="exact", start=d, end=d, explicit=True, raw=m.group(0)))

    # D3: Numeric DD/MM/YYYY, DD-MM-YYYY, DD.MM.YYYY, DD/MM/YY
    for pat in (_RE_NUM_DATE_SLASH, _RE_NUM_DATE_DOT):
        for m in pat.finditer(text):
            if _overlaps(m.span(), used):
                continue
            a, b = int(m.group(1)), int(m.group(2))
            yr = _norm_year(m.group(3))
            if not yr:
                continue
            # Indonesian / Commonwealth day-first; fall back to MM/DD only when 2nd > 12.
            if b <= 12:
                d = _safe_date(yr, b, a)
            elif a <= 12:
                d = _safe_date(yr, a, b)
            else:
                d = None
            if d:
                add(m.span(), DateFilter(kind="exact", start=d, end=d, explicit=True, raw=m.group(0)))

    # D4a: D Month [YYYY]
    for m in _RE_DAY_MONTH.finditer(text):
        if _overlaps(m.span(), used):
            continue
        day, month = int(m.group(1)), _MONTH_MAP[m.group(2)]
        yr = _norm_year(m.group(3)) if m.group(3) else None
        if yr:
            d = _safe_date(yr, month, day)
            if d:
                add(m.span(), DateFilter(kind="exact", start=d, end=d, explicit=True, raw=m.group(0)))
        elif 1 <= day <= 31:
            add(m.span(), DateFilter(kind="month_day", month=month, day=day, explicit=True, raw=m.group(0)))

    # D4b: Month D[,] [YYYY]
    for m in _RE_MONTH_DAY.finditer(text):
        if _overlaps(m.span(), used):
            continue
        month, day = _MONTH_MAP[m.group(1)], int(m.group(2))
        yr = _norm_year(m.group(3)) if m.group(3) else None
        if yr:
            d = _safe_date(yr, month, day)
            if d:
                add(m.span(), DateFilter(kind="exact", start=d, end=d, explicit=True, raw=m.group(0)))
        elif 1 <= day <= 31:
            add(m.span(), DateFilter(kind="month_day", month=month, day=day, explicit=True, raw=m.group(0)))

    # D4c: Spelled-out day + Month ("tanggal sembilan oktober 2026", "ninth of October")
    for m in _RE_WORD_DAY_MONTH.finditer(text):
        if _overlaps(m.span(), used):
            continue
        day = _DAY_WORDS.get(m.group(1))
        month = _MONTH_MAP[m.group(2)]
        yr = _norm_year(m.group(3)) if m.group(3) else None
        if day is None:
            continue
        if yr:
            d = _safe_date(yr, month, day)
            if d:
                add(m.span(), DateFilter(kind="exact", start=d, end=d, explicit=True, raw=m.group(0)))
        else:
            add(m.span(), DateFilter(kind="month_day", month=month, day=day, explicit=True, raw=m.group(0)))

    # D4d: Month + spelled-out day ("October ninth", "Oktober sembilan")
    for m in _RE_MONTH_WORD_DAY.finditer(text):
        if _overlaps(m.span(), used):
            continue
        month = _MONTH_MAP[m.group(1)]
        day = _DAY_WORDS.get(m.group(2))
        yr = _norm_year(m.group(3)) if m.group(3) else None
        if day is None:
            continue
        if yr:
            d = _safe_date(yr, month, day)
            if d:
                add(m.span(), DateFilter(kind="exact", start=d, end=d, explicit=True, raw=m.group(0)))
        else:
            add(m.span(), DateFilter(kind="month_day", month=month, day=day, explicit=True, raw=m.group(0)))

    # D4e: Indonesian "9 bulan 10 [2026]"
    for m in _RE_DAY_BULAN_NUM.finditer(text):
        if _overlaps(m.span(), used):
            continue
        day, month = int(m.group(1)), int(m.group(2))
        yr = _norm_year(m.group(3)) if m.group(3) else None
        if yr:
            d = _safe_date(yr, month, day)
            if d:
                add(m.span(), DateFilter(kind="exact", start=d, end=d, explicit=True, raw=m.group(0)))
        elif 1 <= day <= 31:
            add(m.span(), DateFilter(kind="month_day", month=month, day=day, explicit=True, raw=m.group(0)))

    # D5: Short numeric DD/MM (or "tgl DD-MM") without year
    for pat, has_cue in ((_RE_SHORT_DASH_DATE, True), (_RE_SHORT_NUM_DATE, False)):
        for m in pat.finditer(text):
            if _overlaps(m.span(), used):
                continue
            day, month = int(m.group(1)), int(m.group(2))
            after = text[m.end():].lstrip()
            next_word = re.match(r"([a-z]+)", after)
            if next_word and next_word.group(1) in _QUANTITY_UNITS:
                continue
            # Avoid common fractions like 1/2, 1/4, 3/4 unless explicitly prefixed by tgl/tanggal/date.
            if not has_cue and (day, month) in {(1, 2), (1, 4), (3, 4), (1, 3), (2, 3)}:
                before_cue = re.search(r"\b(tanggal|tgl\.?|date|on)\s*$", text[:m.start()])
                if not before_cue:
                    continue
            if 1 <= day <= 31 and 1 <= month <= 12:
                add(m.span(), DateFilter(kind="month_day", month=month, day=day, explicit=True, raw=m.group(0)))

    # D6: Part-of-month ("awal Oktober 2026", "early Nov", "akhir Oktober")
    for m in _RE_PART_MONTH.finditer(text):
        if _overlaps(m.span(), used):
            continue
        part = m.group(1).split()[0]
        month = _MONTH_MAP[m.group(2)]
        yr = _norm_year(m.group(3)) if m.group(3) else None
        if part in ("awal", "early"):
            d1, d2 = 1, 12
        elif part in ("pertengahan", "tengah", "mid", "middle"):
            d1, d2 = 10, 22
        else:
            d1, d2 = 20, 31
        if yr:
            s = date(yr, month, d1)
            e = date(yr, month, min(d2, _last_day(yr, month)))
            add(m.span(), DateFilter(kind="range", start=s, end=e, explicit=True, raw=m.group(0)))
        else:
            add(m.span(), DateFilter(kind="month_day", month=month, day_min=d1, day_max=d2, explicit=True, raw=m.group(0)))

    # D7: Whole month ("bulan Oktober 2026", "bon novembernya", "in October")
    for m in _RE_WHOLE_MONTH.finditer(text):
        if _overlaps(m.span(), used):
            continue
        raw_month = m.group(1)
        yr = _norm_year(m.group(2)) if m.group(2) else None
        if raw_month == "may" and not yr and not re.match(r"^(?:bulan|bln|month)\b", m.group(0)):
            after = text[m.end():].lstrip()
            nw = re.match(r"([a-z]+)", after)
            before_cue = re.search(r"\b(in|of|for|from|pada|di|bulan|bln\.?|month)\s*$", text[:m.start()])
            if not before_cue or (nw and nw.group(1) in _MAY_VERB_FOLLOWERS):
                continue
        month = _MONTH_MAP[raw_month]
        if yr:
            s = date(yr, month, 1)
            e = date(yr, month, _last_day(yr, month))
            add(m.span(), DateFilter(kind="range", start=s, end=e, explicit=True, raw=m.group(0)))
        else:
            add(m.span(), DateFilter(kind="month_day", month=month, day_min=1, day_max=31, explicit=True, raw=m.group(0)))

    # D7b: Numeric month ("bulan 10 2026", "10/2026")
    for pat in (_RE_BULAN_NUM, _RE_MONTH_YEAR_SLASH):
        for m in pat.finditer(text):
            if _overlaps(m.span(), used):
                continue
            month = int(m.group(1))
            yr = _norm_year(m.group(2)) if m.group(2) else None
            if yr:
                s = date(yr, month, 1)
                e = date(yr, month, _last_day(yr, month))
                add(m.span(), DateFilter(kind="range", start=s, end=e, explicit=True, raw=m.group(0)))
            else:
                add(m.span(), DateFilter(kind="month_day", month=month, day_min=1, day_max=31, explicit=True, raw=m.group(0)))

    # D8: Relative expressions
    for m in _RE_REL_DAYS_AGO.finditer(text):
        if _overlaps(m.span(), used):
            continue
        n = _small_int(m.group(1))
        if n is not None:
            d = today - timedelta(days=n)
            add(m.span(), DateFilter(kind="range", start=d, end=d, explicit=False, raw=m.group(0)))

    for m in _RE_REL_LAST_N_DAYS.finditer(text):
        if _overlaps(m.span(), used):
            continue
        n = _small_int(m.group(1) or m.group(2) or "")
        if n is not None:
            add(m.span(), DateFilter(kind="range", start=today - timedelta(days=n - 1), end=today, explicit=False, raw=m.group(0)))

    for m in _RE_REL_WEEKS_AGO.finditer(text):
        if _overlaps(m.span(), used):
            continue
        n = _small_int(m.group(1))
        if n is not None:
            this_mon = today - timedelta(days=today.weekday())
            s = this_mon - timedelta(days=7 * n)
            add(m.span(), DateFilter(kind="range", start=s, end=s + timedelta(days=6), explicit=False, raw=m.group(0)))

    for m in _RE_REL_FIXED.finditer(text):
        if _overlaps(m.span(), used):
            continue
        phrase = " ".join(m.group(1).split())
        this_mon = today - timedelta(days=today.weekday())
        this_first = today.replace(day=1)
        prev_last = this_first - timedelta(days=1)
        prev_first = prev_last.replace(day=1)
        if phrase in ("hari ini", "harini", "hr ini", "today"):
            s, e = today, today
        elif phrase in ("kemarin lusa", "kemaren lusa", "kelmarin dulu", "day before yesterday"):
            s = e = today - timedelta(days=2)
        elif phrase in ("kemarin", "kemaren", "kmrn", "kelmarin", "semalam", "yesterday") or phrase.startswith("sehari "):
            s = e = today - timedelta(days=1)
        elif phrase in ("minggu ini", "pekan ini", "this week"):
            s, e = this_mon, this_mon + timedelta(days=6)
        elif (
            phrase in ("minggu lalu", "pekan lalu", "minggu kemarin", "minggu kemaren", "minggu kmrn", "pekan kemarin", "pekan kemaren", "pekan kmrn", "last week")
            or phrase.startswith("seminggu ")
        ):
            s, e = this_mon - timedelta(days=7), this_mon - timedelta(days=1)
        elif phrase == "awal bulan ini":
            s, e = this_first, this_first.replace(day=12)
        elif phrase == "akhir bulan ini":
            s, e = this_first.replace(day=20), this_first.replace(day=_last_day(today.year, today.month))
        elif phrase == "awal bulan lalu":
            s, e = prev_first, prev_first.replace(day=12)
        elif phrase == "akhir bulan lalu":
            s, e = prev_first.replace(day=20), prev_last
        elif phrase in ("bulan ini", "this month"):
            s, e = this_first, this_first.replace(day=_last_day(today.year, today.month))
        else:  # bulan lalu / last month
            s, e = prev_first, prev_last
        add(m.span(), DateFilter(kind="range", start=s, end=e, explicit=False, raw=m.group(0)))

    found.sort(key=lambda pair: pair[0])
    return [df for _pos, df in found], used


# ── Stage 2: Rupiah amount parsing ───────────────────────────────────────────

_TOKEN_RE = re.compile(
    r"~|"
    r"(?:rp|idr)(?=\s*\.?\s*\d)|"
    r"\d+(?:[.,]\d+)*|"
    r"(?<=[a-z0-9])-an\b|"
    r"[a-z]+"
)


def _tokenize_for_amounts(text: str) -> list[tuple[str, int, int]]:
    return [(m.group(0), m.start(), m.end()) for m in _TOKEN_RE.finditer(text)]


def _parse_digit_token(tok: str, *, followed_by_scale: int) -> Decimal | None:
    """Parse a numeric token like '580.000', '1,150,000', '1,15', '580.5', '580.000,00'."""
    if tok.isdigit():
        return Decimal(tok)
    if followed_by_scale >= 1_000:
        # Before a multiplier (e.g. "1,15 juta", "1.5jt", "580,5rb", "1.250 juta"):
        # a single separator is normally decimal, except 3 digits before 'ribu'/'rb' (e.g. "1.150rb").
        if tok.count(".") + tok.count(",") == 1:
            sep = "." if "." in tok else ","
            whole, frac = tok.split(sep)
            if followed_by_scale == 1_000 and len(frac) == 3 and whole.isdigit() and int(whole) >= 1:
                return Decimal(whole + frac)
            return Decimal(f"{whole}.{frac}")
        return None
    # Standalone amount (no following scale word).
    # Strip trailing 2-digit cents: "580.000,00" or "580,000.00" or "580000.00"
    cleaned = tok
    if re.fullmatch(r"\d{1,3}(?:\.\d{3})+,\d{2}", cleaned):
        cleaned = cleaned.split(",")[0].replace(".", "")
    elif re.fullmatch(r"\d{1,3}(?:,\d{3})+\.\d{2}", cleaned):
        cleaned = cleaned.split(".")[0].replace(",", "")
    elif re.fullmatch(r"\d{4,}[.,]00", cleaned):
        cleaned = cleaned[:-3]
    elif re.fullmatch(r"\d{1,3}(?:\.\d{3})+", cleaned):
        cleaned = cleaned.replace(".", "")
    elif re.fullmatch(r"\d{1,3}(?:,\d{3})+", cleaned):
        cleaned = cleaned.replace(",", "")
    elif re.fullmatch(r"\d+\.\d{1,2}", cleaned):
        pass  # decimal like 580000.50
    else:
        return None
    try:
        return Decimal(cleaned)
    except InvalidOperation:
        return None


def _scale_of(tok: str, prev_tok: str | None = None, prev_was_attached_digit: bool = False) -> int:
    if tok in _SCALES_THOUSAND:
        return 1_000
    if tok in _SCALES_MILLION:
        return 1_000_000
    if tok in _SCALES_BILLION:
        return 1_000_000_000
    if tok == "m" and prev_was_attached_digit:
        return 1_000_000
    return 0


def _is_number_starter(tokens: list[tuple[str, int, int]], i: int) -> bool:
    t = tokens[i][0]
    if t[0].isdigit() or t in _UNIT_WORDS or t in _TEEN_TEN_WORDS or t in _SE_SCALES or t in ("setengah", "half"):
        return True
    if t == "a" and i + 1 < len(tokens) and tokens[i + 1][0] in ("hundred", "thousand", "million", "billion"):
        return True
    return False


def _extract_amounts(text: str) -> tuple[list[AmountFilter], list[tuple[int, int]]]:
    """Scan non-date text for Rupiah amounts (digits, shorthands, and ID/MS/EN number words)."""
    tokens = _tokenize_for_amounts(text)
    n = len(tokens)
    amounts: list[AmountFilter] = []
    spans: list[tuple[int, int]] = []
    i = 0

    while i < n:
        tok, tok_start, _tok_end = tokens[i]
        has_currency = False
        start_idx = i

        # Allow currency prefix ("Rp", "IDR") directly before a number phrase.
        if tok in _CURRENCY_WORDS and i + 1 < n and _is_number_starter(tokens, i + 1):
            has_currency = True
            i += 1
        elif not _is_number_starter(tokens, i):
            i += 1
            continue

        # State machine over a single compositional number expression.
        total = Decimal(0)
        hundreds = Decimal(0)
        pending = Decimal(0)
        last_scale = 0
        has_scale = False
        has_digit = False
        approx_from_scale = False
        num_start = i
        j = i

        while j < n:
            w, w_start, w_end = tokens[j]
            prev_end = tokens[j - 1][2] if j > num_start else -1
            attached_digit = j > num_start and tokens[j - 1][0][0].isdigit() and w_start == prev_end

            if w[0].isdigit():
                # Two bare digit tokens in a row without a scale between them terminate the first number;
                # allow a <100 digit right after a hundred-word ("seratus 40 ribu").
                if j > num_start and pending != 0:
                    break
                nxt_scale = 0
                if j + 1 < n:
                    nxt_attached = tokens[j + 1][1] == w_end
                    nxt_scale = _scale_of(tokens[j + 1][0], w, nxt_attached)
                val = _parse_digit_token(w, followed_by_scale=nxt_scale)
                if val is None or (hundreds != 0 and val >= Decimal(100)):
                    break
                pending = val
                has_digit = True
                j += 1
            elif w in _UNIT_WORDS:
                val = Decimal(_UNIT_WORDS[w])
                if pending >= 20 and pending % 10 == 0 and pending < 100:
                    pending += val  # eighty-five / delapan puluh lima
                elif pending == 0:
                    pending = val
                else:
                    break
                j += 1
            elif w in _TEEN_TEN_WORDS:
                if pending != 0:
                    break
                pending = Decimal(_TEEN_TEN_WORDS[w])
                j += 1
            elif w == "belas":
                if Decimal(1) <= pending <= Decimal(9):
                    pending += Decimal(10)
                    j += 1
                else:
                    break
            elif w == "puluh":
                if Decimal(1) <= pending <= Decimal(9):
                    pending *= Decimal(10)
                    j += 1
                else:
                    break
            elif w in ("ratus", "hundred"):
                if hundreds != 0:
                    break
                mult = pending if pending > 0 else Decimal(1)
                hundreds = mult * Decimal(100)
                pending = Decimal(0)
                j += 1
            elif w in _SE_SCALES:
                sc = _SE_SCALES[w]
                if sc == 100:
                    if hundreds != 0 or pending != 0:
                        break
                    hundreds = Decimal(100)
                else:
                    if hundreds != 0 or pending != 0:
                        break
                    total += Decimal(sc)
                    last_scale = sc
                    has_scale = True
                j += 1
            elif w in ("setengah", "half"):
                if hundreds == 0 and pending == 0 and last_scale >= 1_000:
                    # "satu juta setengah" -> 1,500,000
                    total += Decimal("0.5") * Decimal(last_scale)
                    last_scale = 0
                    j += 1
                elif pending > 0 and pending < 100:
                    # "satu setengah juta" -> 1.5 * 1,000,000
                    pending += Decimal("0.5")
                    j += 1
                elif hundreds == 0 and pending == 0:
                    # "setengah juta" / "half a million"
                    pending = Decimal("0.5")
                    j += 1
                    if j < n and tokens[j][0] == "a":
                        j += 1
                else:
                    break
            elif w in ("koma", "point") and (pending > 0 or hundreds > 0):
                # Decimal words like "satu koma lima juta" or "satu koma satu lima juta"
                k = j + 1
                frac_digits: list[str] = []
                while k < n:
                    fw = tokens[k][0]
                    if fw in _UNIT_WORDS:
                        if not frac_digits and k + 1 < n and tokens[k + 1][0] == "belas":
                            frac_digits.append(str(10 + _UNIT_WORDS[fw]))
                            k += 2
                            break
                        if not frac_digits and k + 1 < n and tokens[k + 1][0] == "puluh":
                            tens = _UNIT_WORDS[fw] * 10
                            k += 2
                            if k < n and tokens[k][0] in _UNIT_WORDS:
                                tens += _UNIT_WORDS[tokens[k][0]]
                                k += 1
                            frac_digits.append(str(tens))
                            break
                        frac_digits.append(str(_UNIT_WORDS[fw]))
                        k += 1
                    elif fw in _TEEN_TEN_WORDS and not frac_digits:
                        val_t = _TEEN_TEN_WORDS[fw]
                        k += 1
                        if val_t >= 20 and val_t % 10 == 0 and k < n and tokens[k][0] in _UNIT_WORDS:
                            val_t += _UNIT_WORDS[tokens[k][0]]
                            k += 1
                        frac_digits.append(str(val_t))
                        break
                    elif fw.isdigit() and not frac_digits:
                        frac_digits.append(fw)
                        k += 1
                        break
                    else:
                        break
                if frac_digits:
                    frac_str = "".join(frac_digits)
                    pending += Decimal(f"0.{frac_str}")
                    j = k
                else:
                    break
            elif (sc := _scale_of(w, tokens[j - 1][0] if j > num_start else None, attached_digit)) > 0:
                if w in _APPROX_SCALES:
                    approx_from_scale = True
                group = hundreds + pending
                if group == 0:
                    if j == num_start:
                        break
                    group = Decimal(1)
                total += group * Decimal(sc)
                hundreds = Decimal(0)
                pending = Decimal(0)
                last_scale = sc
                has_scale = True
                j += 1
            elif w in ("and", "a") and j + 1 < n:
                nxt = tokens[j + 1][0]
                if w == "a" and nxt in ("hundred", "thousand", "million", "billion", "half"):
                    j += 1
                elif w == "and" and (nxt in _UNIT_WORDS or nxt in _TEEN_TEN_WORDS or nxt in ("half", "a")):
                    j += 1
                else:
                    break
            else:
                break

        if j == num_start:
            i += 1
            continue

        tail = hundreds + pending
        if last_scale == 1_000_000 and Decimal(10) <= tail < Decimal(1000):
            # Colloquial Rupiah: "sejuta dua ratus" / "1jt 200" means 1,200,000.
            tail *= Decimal(1000)
        value = total + tail
        end_idx = j  # exclusive

        # Optional trailing currency ("325 ribu rupiah") or "-an" ("500rb-an")
        trailing_approx = False
        if end_idx < n and tokens[end_idx][0] == "rupiah":
            has_currency = True
            end_idx += 1
        if end_idx < n and tokens[end_idx][0] == "-an":
            trailing_approx = True
            end_idx += 1

        # General 1-2 token unit lookahead ("25kg", "500 wooden boxes", "1,000 foam cups"):
        # reject when followed directly by a measurement/packaging unit, or by one non-filler
        # modifier word before such a unit.
        next_tok = tokens[end_idx][0] if end_idx < n else ""
        next2_tok = tokens[end_idx + 1][0] if end_idx + 1 < n else ""
        # Rupiah-only shorthands ("120rb", "1,5jt") mark money as clearly as "Rp" does,
        # so "nota 120rb susu kaleng" keeps its amount; word scales ("seribu", "2 ribu") stay ambiguous.
        if any(tokens[t][0] in _MONEY_SHORTHANDS for t in range(num_start, j)):
            has_currency = True
        if next_tok in _QUANTITY_UNITS or (
            not has_currency
            and next_tok
            and not next_tok[0].isdigit()
            and next_tok not in _PURE_STRUCTURED_FILLER
            and next_tok not in _MODIFIER_WORDS
            and next2_tok in _QUANTITY_UNITS
        ):
            i = end_idx
            continue

        # Inspect preceding context (up to 4 tokens before start_idx) for currency, total cue, approx, comparative.
        ctx_start = max(0, start_idx - 4)
        ctx = [tokens[t][0] for t in range(ctx_start, start_idx)]
        ctx_str = " ".join(ctx)
        if not has_currency and any(c in _CURRENCY_WORDS for c in ctx[-2:]):
            has_currency = True
        total_cue = any(c in _TOTAL_CUE_WORDS for c in ctx)
        strict_total = any(c in _STRICT_TOTAL_CUES for c in ctx)
        approx = approx_from_scale or trailing_approx or any(c in _APPROX_WORDS for c in ctx) or "kurang lebih" in ctx_str

        # General low-value count guard: without an explicit currency prefix or total cue,
        # a small number (< Rp 10,000, e.g. "seribu tisu", "2,000 napkins") placed directly
        # before a content noun is an item count rather than a Rupiah receipt total.
        if (
            not has_currency
            and not total_cue
            and value < Decimal("10000")
            and next_tok
            and not next_tok[0].isdigit()
            and next_tok not in _PURE_STRUCTURED_FILLER
            and next_tok not in _MODIFIER_WORDS
        ):
            i = end_idx
            continue

        op = "eq"
        if re.search(r"\b(di ?atas|lebih dari|minimal|min|over|above|more than|at least)\b", ctx_str):
            op = "gte"
        elif re.search(r"\b(di ?bawah|kurang dari|maksimal|max|under|below|less than|at most)\b", ctx_str):
            op = "lte"

        # Decide whether this number is genuinely a Rupiah amount (not a stray quantity or year).
        is_money = False
        if has_currency and value >= Decimal("100"):
            is_money = True
        elif has_scale and value >= Decimal("1000"):
            is_money = True
        elif total_cue and value >= Decimal("1000"):
            is_money = True
        elif has_digit and value >= Decimal("10000"):
            is_money = True

        if is_money:
            # Expand span backward over currency / "~" so residual_words stays clean.
            span_start_idx = start_idx
            while span_start_idx > 0 and tokens[span_start_idx - 1][0] in _CURRENCY_WORDS | {"~"}:
                span_start_idx -= 1
            span = (tokens[span_start_idx][1], tokens[end_idx - 1][2])
            candidate_af = AmountFilter(
                value=value.quantize(Decimal("1")),
                approximate=approx,
                op=op,
                total_cue=total_cue,
                strict_total=strict_total,
                raw=text[span[0]:span[1]].strip(),
            )
            # Deduplicate identical amount values (e.g. "Rp 325.000 (tiga ratus dua puluh lima ribu)")
            dup_idx = next(
                (idx for idx, existing in enumerate(amounts)
                 if existing.value == candidate_af.value and existing.op == candidate_af.op and existing.approximate == candidate_af.approximate),
                None,
            )
            if dup_idx is None:
                amounts.append(candidate_af)
            elif (candidate_af.strict_total and not amounts[dup_idx].strict_total) or (candidate_af.total_cue and not amounts[dup_idx].total_cue):
                amounts[dup_idx] = candidate_af
            spans.append(span)

        i = end_idx

    return amounts, spans


# ── Public entrypoint ────────────────────────────────────────────────────────


def _mask_spans(text: str, spans: list[tuple[int, int]]) -> str:
    chars = list(text)
    for a, b in spans:
        for idx in range(max(0, a), min(len(chars), b)):
            chars[idx] = " "
    return "".join(chars)


def parse_receipt_query(
    query: str,
    *,
    now: datetime | None = None,
    tz_name: str = "Asia/Jakarta",
) -> ParsedReceiptQuery:
    """Parse dates, Rupiah amounts, and remaining content words from a receipt question."""
    moment = now or datetime.now(timezone.utc)
    today = business_day(moment, tz_name)
    folded = _fold(query)

    dates, date_spans = _extract_dates(folded, today)
    after_dates = _mask_spans(folded, date_spans)
    amounts, amount_spans = _extract_amounts(after_dates)
    remainder = _mask_spans(after_dates, amount_spans)

    # Check whether any digits or standalone number words remain unparsed (e.g. "2 kilo", "10 kg", "1,000 cups").
    rem_tokens = re.findall(r"[a-z0-9]+", remainder)
    num_words = set(_UNIT_WORDS) | set(_TEEN_TEN_WORDS) | set(_SE_SCALES) | {"belas", "puluh", "ratus", "hundred"}
    has_unparsed_numbers = any(any(ch.isdigit() for ch in t) or t in num_words for t in rem_tokens)

    # Check for negations, exclusions, approximations, or superlative/ranking words.
    all_words = set(re.findall(r"[a-z]+", folded))
    has_modifier = bool(set(rem_tokens) & _MODIFIER_WORDS) or (
        "not" in set(rem_tokens) and not remainder.rstrip(" ?!.").endswith("not")
    ) or (
        # Even if a comparative was absorbed into a date/amount span, keep pure-structured off.
        bool(all_words & {"sebelum", "setelah", "sesudah", "before", "after", "bukan", "selain", "tanpa", "without", "except"})
    )

    residual: list[str] = []
    for t in rem_tokens:
        if any(ch.isdigit() for ch in t):
            continue
        if len(t) < 2:
            continue
        if t in _PURE_STRUCTURED_FILLER or t in num_words:
            continue
        if t not in residual:
            residual.append(t)

    newest = [m.span() for m in _NEWEST_RE.finditer(remainder)]
    # Spans keep their place through _mask_spans, so they can be cut out of the question itself.
    unordered = parse_receipt_query(_mask_spans(folded, newest), now=moment, tz_name=tz_name) if newest else None
    other_words = set(re.findall(r"[a-z]+", unordered.raw if unordered else folded))

    return ParsedReceiptQuery(
        raw=query,
        dates=tuple(dates),
        amounts=tuple(amounts),
        residual_words=tuple(residual),
        has_unparsed_numbers=has_unparsed_numbers,
        has_negation_or_modifier=has_modifier,
        today=today,
        newest_first=bool(newest or _WHEN_RE.search(folded)) and not other_words & _OTHER_ORDER,
        unordered=unordered,
    )
