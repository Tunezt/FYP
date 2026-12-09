"""Fourth blind receipt-search holdout: 15 answerable and 15 unanswerable.

Authored from receipt fixtures and the RagQuestion type only. Keep this set
untouched for one final blind evaluation; do not use for tuning.
Relevant keys identify fixture receipts, and an empty set means no receipt.
"""

from dataclasses import dataclass

from app.eval.questions import RagQuestion


@dataclass(frozen=True)
class HeldoutQuestion(RagQuestion):
    note: str


RAG_HELDOUT4_QUESTIONS: list[HeldoutQuestion] = [
    # --- Answerable (15): each uniquely targets one fixture receipt ---
    HeldoutQuestion(
        "struk krimr?",
        "id", frozenset({"r5"}),
        "Item only: very short owner ping with a dropped-vowel typo for krimer.",
    ),
    HeldoutQuestion(
        "where's the wheat flour invoice",
        "en", frozenset({"r3"}),
        "Item only: short English query translating tepung terigu as wheat flour.",
    ),
    HeldoutQuestion(
        "bon pasar induk",
        "id", frozenset({"r7"}),
        "Supplier only: terse three-word lookup for a single-receipt supplier.",
    ),
    HeldoutQuestion(
        "any receipt from Kemasan Prima?",
        "en", frozenset({"r9"}),
        "Supplier only: short English lookup dropping Toko from the single-receipt supplier.",
    ),
    HeldoutQuestion(
        "nota robusta dr kopi nusantra ada ga",
        "id", frozenset({"r2"}),
        "Item+supplier: Indonesian slang and supplier typo disambiguating r2 from r6.",
    ),
    HeldoutQuestion(
        "minta struk mntega dri maju makmur dong",
        "id", frozenset({"r8"}),
        "Item+supplier: Indonesian chat phrasing and item typo disambiguating r8 from r3.",
    ),
    HeldoutQuestion(
        "palm sugar dr sinr jaya bonnya mana",
        "mixed", frozenset({"r4"}),
        "Item+supplier: English cafe term for gula aren with supplier typo disambiguating r4 from r1.",
    ),
    HeldoutQuestion(
        "bon susu uht yg total 596k",
        "id", frozenset({"r1"}),
        "Item+total: short Indonesian query using k shorthand to separate r1 from r4.",
    ),
    HeldoutQuestion(
        "fresh milk invoice IDR 720,000",
        "en", frozenset({"r10"}),
        "Item+total: very short English query with IDR amount separating r10 from r5.",
    ),
    HeldoutQuestion(
        "cariin bon eggs yg total Rp540.000 dong",
        "mixed", frozenset({"r8"}),
        "Item+total: mixed-language query with Rp540.000 separating r8 from r3.",
    ),
    HeldoutQuestion(
        "nota 1,15jt?",
        "id", frozenset({"r2"}),
        "Total only: ultra-short Indonesian jt shorthand with comma decimal.",
    ),
    HeldoutQuestion(
        "bon hari Rabu 28 Okt yg seratus empat puluh ribu ada?",
        "id", frozenset({"r7"}),
        "Date+total only: Indonesian weekday name (2026-10-28 is Wednesday) and total in words; r1 has a 140k line on another date.",
    ),
    HeldoutQuestion(
        "yg bayar 581rb tgl 16/10/2026 bonnya mana",
        "id", frozenset({"r4"}),
        "Date+total only: rb shorthand (near r3's 580k) and DD/MM/YYYY date.",
    ),
    HeldoutQuestion(
        "receipt from Sunday 8 Nov 2026",
        "en", frozenset({"r9"}),
        "Date only: short English query with verified weekday name (2026-11-08 is Sunday).",
    ),
    HeldoutQuestion(
        "ada bon yg total 740000 ga? pls cek",
        "mixed", frozenset({"r5"}),
        "Total only: plain unformatted digits with mixed Indonesian/English shorthand.",
    ),
    # --- Unanswerable (15): realistic near misses with no matching receipt ---
    HeldoutQuestion(
        "bon susu kental manis dr Sinar Jaya ada?",
        "id", frozenset(),
        "Real supplier (sold UHT milk and sugars) paired with unbought condensed milk.",
    ),
    HeldoutQuestion(
        "Dairy Fresh whipping cream receipt?",
        "en", frozenset(),
        "Very short English near-miss: real dairy supplier paired with unbought whipping cream.",
    ),
    HeldoutQuestion(
        "struk tutup gelas dr Kemasan Prima mana ya",
        "id", frozenset(),
        "Real packaging supplier (sold plastic cups) paired with unbought cup lids sharing 'gelas'.",
    ),
    HeldoutQuestion(
        "nota bwang bombay dr pasar induk",
        "id", frozenset(),
        "Short query with typo: real produce supplier paired with unbought onions.",
    ),
    HeldoutQuestion(
        "Dairy Fresh pernah jual butter 5kg ke kita? cek notanya",
        "mixed", frozenset(),
        "Real item and quantity (r8 at Maju Makmur) attributed to wrong real dairy supplier.",
    ),
    HeldoutQuestion(
        "Sinar Jaya pernah kirim kopi robusta? minta bonnya",
        "id", frozenset(),
        "Real coffee item (r2 at Kopi Nusantara) attributed to wrong real supplier.",
    ),
    HeldoutQuestion(
        "any invoice for plastic cups from Maju Makmur?",
        "en", frozenset(),
        "Real item in English (r9 at Kemasan Prima) attributed to wrong real supplier.",
    ),
    HeldoutQuestion(
        "bon krimer dari Kopi Nusantara mana ya",
        "id", frozenset(),
        "Real item (r5 at Dairy Fresh) attributed to plausible wrong real supplier.",
    ),
    HeldoutQuestion(
        "nota belanja kemarin ada?",
        "id", frozenset(),
        "Relative date with no receipt: fixtures end 2026-11-12 so yesterday has no receipt.",
    ),
    HeldoutQuestion(
        "cek bon minggu lalu dong",
        "id", frozenset(),
        "Relative date with no receipt: fixtures end 2026-11-12 so last week has no receipt.",
    ),
    HeldoutQuestion(
        "struk hari Rabu 14 Okt 2026 mana ya",
        "id", frozenset(),
        "Empty fixed date with verified Indonesian weekday (2026-10-14 is Wednesday, between r3 and r4).",
    ),
    HeldoutQuestion(
        "Kopi Nusantara invoice Thursday 12 Nov 2026",
        "en", frozenset(),
        "Real supplier paired with a real receipt date (Thursday 2026-11-12) belonging to Dairy Fresh.",
    ),
    HeldoutQuestion(
        "bon 1,5jt?",
        "id", frozenset(),
        "Ultra-short unbought total in jt shorthand near r2's 1,15jt.",
    ),
    HeldoutQuestion(
        "struk Toko Kemasan Jaya sedotan IDR 120.000 ada ga",
        "mixed", frozenset(),
        "Look-alike absent supplier (Kemasan Jaya vs Kemasan Prima) with real item and line total.",
    ),
    HeldoutQuestion(
        "struk caramel syrup Rp 350.000 ada?",
        "mixed", frozenset(),
        "Plausible unbought cafe item paired with an amount matching an unrelated line item (r9 cups).",
    ),
]
