"""Fifth blind receipt-search holdout: 15 answerable and 15 unanswerable, typo-heavy.

Written 2026-12-10 from the RAG_RECEIPTS fixtures and the RagQuestion type only,
without reading the search code's typo handling or held-out sets 3 and 4. Keep it
untouched and score it once, on frozen code, after the typo-tolerance change.
Relevant keys identify fixture receipts; an empty set means no receipt answers it.
Relative dates ("kemarin") appear only in unanswerable questions, so the answer
does not change with the day the eval runs (all fixture receipts are 2026-10/11).
"""

from dataclasses import dataclass

from app.eval.questions import RagQuestion


@dataclass(frozen=True)
class HeldoutQuestion(RagQuestion):
    note: str


RAG_HELDOUT5_QUESTIONS: list[HeldoutQuestion] = [
    # Answerable: exactly one fixture receipt satisfies every constraint.
    HeldoutQuestion(
        "robsuta",
        "id", frozenset({"r2"}),
        "Bare one-word message; robusta with two letters swapped. Only r2 has robusta.",
    ),
    HeldoutQuestion(
        "nota mentga",
        "id", frozenset({"r8"}),
        "Bare two words; mentega with a dropped vowel. Only r8 has butter.",
    ),
    HeldoutQuestion(
        "bon krimmer dong",
        "id", frozenset({"r5"}),
        "Bare three words; krimer with a doubled letter. Only r5 has creamer.",
    ),
    HeldoutQuestion(
        "kemsan prima",
        "id", frozenset({"r9"}),
        "Bare supplier-only message; Kemasan with a dropped vowel. One receipt from that shop.",
    ),
    HeldoutQuestion(
        "tolong cariin nota tepung trigu yg 25 kilo",
        "id", frozenset({"r3"}),
        "terigu with a dropped vowel plus quantity; only r3 has flour.",
    ),
    HeldoutQuestion(
        "ada bon gula arren ga? yg di sinar jaya",
        "id", frozenset({"r4"}),
        "aren with a doubled letter; supplier lower-case, sold palm sugar only on r4.",
    ),
    HeldoutQuestion(
        "nota seladah sm tomat ada?",
        "id", frozenset({"r7"}),
        "Colloquial spelling seladah (extra h) for selada; vegetables only on r7.",
    ),
    HeldoutQuestion(
        "Diary Fresh yg ada kejunya, struknya mana",
        "mixed", frozenset({"r10"}),
        "Supplier typo Diary for Dairy (swapped letters); keju with -nya suffix picks r10 over r5.",
    ),
    HeldoutQuestion(
        "gulapasir 10kg bonnya mana ya",
        "id", frozenset({"r1"}),
        "Joined words gulapasir and joined quantity; only r1 has white sugar.",
    ),
    HeldoutQuestion(
        "Kopi Nusanatra tgl 26 okt, ada notanya?",
        "id", frozenset({"r6"}),
        "Supplier with two letters swapped (Nusanatra); short date without year picks r6 over r2.",
    ),
    HeldoutQuestion(
        "pls find the palm suger receipt",
        "en", frozenset({"r4"}),
        "English item name with one wrong letter (suger); palm sugar is gula aren, only r4.",
    ),
    HeldoutQuestion(
        "struk yg 580 rebu",
        "id", frozenset({"r3"}),
        "Bare total-only message with slang rebu for ribu; r3 totals 580000, r4 is a near total 581000.",
    ),
    HeldoutQuestion(
        "whats the receipt that came to Rp740.000?",
        "en", frozenset({"r5"}),
        "English total-only lookup in Rp dotted format; r5 totals 740000.",
    ),
    HeldoutQuestion(
        "bon tanggal 2 oktober ada?",
        "id", frozenset({"r1"}),
        "Date-only lookup without year or item; only r1 is on 2026-10-02.",
    ),
    HeldoutQuestion(
        "Nusantara yg 1150rb itu, kirim lagi bonnya",
        "id", frozenset({"r2"}),
        "Short supplier name plus total written as 1150rb (1150000) picks r2 over r6.",
    ),
    # Unanswerable: no fixture receipt satisfies the question.
    HeldoutQuestion(
        "ada nota beli kue sus ga",
        "id", frozenset(),
        "Near-miss: sus (choux pastry) is one letter from susu; never bought.",
    ),
    HeldoutQuestion(
        "nota gulali buat topping ada?",
        "id", frozenset(),
        "Near-miss: gulali (cotton candy) is gula plus two letters; never bought.",
    ),
    HeldoutQuestion(
        "selasih",
        "id", frozenset(),
        "Bare near-miss: selasih (basil seed drink topping) shares sela- with selada; never bought.",
    ),
    HeldoutQuestion(
        "bon kacang mente 1 kilo dong",
        "id", frozenset(),
        "Near-miss: mente (cashew) is the first letters of mentega; never bought.",
    ),
    HeldoutQuestion(
        "nota gula dari Toko Sinar Raya, toko yg baru itu",
        "id", frozenset(),
        "Near-miss supplier: Raya is one letter from Jaya, but the owner says it is a new shop.",
    ),
    HeldoutQuestion(
        "gelatin powder buat puding, ada bonnya?",
        "mixed", frozenset(),
        "Near-miss: gelatin starts like gelas (plastic cups); never bought.",
    ),
    HeldoutQuestion(
        "cari nota whipping krim",
        "mixed", frozenset(),
        "Near-miss: krim (whipped cream) is krimer minus two letters; creamer is a different product.",
    ),
    HeldoutQuestion(
        "nota Daily Fresh yg kirim roti tawar",
        "mixed", frozenset(),
        "Near-miss supplier: Daily is one letter from Dairy, and bread was never bought from anyone.",
    ),
    HeldoutQuestion(
        "coklat bubk",
        "id", frozenset(),
        "Bare misspelled absent item (bubuk with a dropped vowel); cocoa powder never bought.",
    ),
    HeldoutQuestion(
        "nota sirop karamel yg buat latte",
        "id", frozenset(),
        "Slang spelling sirop for sirup; caramel syrup never bought.",
    ),
    HeldoutQuestion(
        "bon kopi kemarin ada?",
        "id", frozenset(),
        "Real item but relative date; yesterday is after every fixture receipt on any run date.",
    ),
    HeldoutQuestion(
        "Kemasan Prima sendok plastik 5 pak, notanya ada?",
        "id", frozenset(),
        "Real supplier, absent item (plastic spoons, beside the bought plastic cups); only cups and straws were bought there.",
    ),
    HeldoutQuestion(
        "nota telor dr pasar induk",
        "id", frozenset(),
        "Real item at the wrong real supplier: eggs came from Maju Makmur only.",
    ),
    HeldoutQuestion(
        "nota gula aren bulan november",
        "id", frozenset(),
        "Real item in the wrong month: palm sugar was bought only on 2026-10-16.",
    ),
    HeldoutQuestion(
        "got any receipt for frozen fries?",
        "en", frozenset(),
        "Plausible cafe snack stock in English; never bought.",
    ),
]

assert len(RAG_HELDOUT5_QUESTIONS) == 30
assert sum(1 for q in RAG_HELDOUT5_QUESTIONS if q.relevant) == 15
assert all(len(q.relevant) <= 1 for q in RAG_HELDOUT5_QUESTIONS)
