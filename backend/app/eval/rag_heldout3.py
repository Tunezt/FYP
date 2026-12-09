"""Third blind receipt-search holdout: 15 answerable and 15 unanswerable.

Authored from the RAG_RECEIPTS fixtures and the RagQuestion contract only,
without reading the search implementation or running the evaluator. Keep this
set untouched until the final post-fix evaluation; never use it for tuning.
Relevant keys identify fixture receipts, and an empty set means no receipt.
"""

from dataclasses import dataclass

from app.eval.questions import RagQuestion


@dataclass(frozen=True)
class HeldoutQuestion(RagQuestion):
    note: str


RAG_HELDOUT3_QUESTIONS: list[HeldoutQuestion] = [
    # ── Answerable (15): each uniquely targets one fixture receipt ──────────
    HeldoutQuestion(
        "cek struk yg beli gula psir dong",
        "id", frozenset({"r1"}),
        "Item-only Indonesian slang with thumb typo (psir -> pasir) uniquely targeting r1.",
    ),
    HeldoutQuestion(
        "Do we have a receipt for robusta coffee beans?",
        "en", frozenset({"r2"}),
        "Item-only English lookup; robusta only appears on the first coffee receipt.",
    ),
    HeldoutQuestion(
        "kpn kita beli tepung terigu? kirim fotonya dong",
        "id", frozenset({"r3"}),
        "Item-only informal Indonesian shorthand (kpn) asking for the wheat flour receipt.",
    ),
    HeldoutQuestion(
        "ada receipt beli creamer 5kg gak?",
        "mixed", frozenset({"r5"}),
        "Item-only mixed Indonesian/English with quantity; creamer only appears on r5.",
    ),
    HeldoutQuestion(
        "ada nota beli mntega nggak? mau cek harganya",
        "id", frozenset({"r8"}),
        "Item-only Indonesian with typo (mntega -> mentega) uniquely targeting r8.",
    ),
    HeldoutQuestion(
        "bon belanja dr Pasar Induk tolong kirim dong",
        "id", frozenset({"r7"}),
        "Supplier-only Indonesian slang; Pasar Induk has a single fixture receipt (r7).",
    ),
    HeldoutQuestion(
        "Do we have the invoice from Toko Kemasan Prima?",
        "en", frozenset({"r9"}),
        "Supplier-only English lookup; Toko Kemasan Prima has a single fixture receipt (r9).",
    ),
    HeldoutQuestion(
        "minta struk Toko Sinar Jaya yg beli gula aren sama susu UHT dong",
        "id", frozenset({"r4"}),
        "Item + supplier in Indonesian; gula aren separates r4 from r1 at the same shop.",
    ),
    HeldoutQuestion(
        "nota Kopi Nusntara yg beli arabica doang akhir okt mana ya",
        "id", frozenset({"r6"}),
        "Item + supplier with typo (Nusntara) and late-October arabica-only constraint.",
    ),
    HeldoutQuestion(
        "minta receipt Dary Fresh yg ada kejunya dong",
        "mixed", frozenset({"r10"}),
        "Item + supplier in mixed Indonesian/English with supplier typo (Dary Fresh).",
    ),
    HeldoutQuestion(
        "ada nota yg totalnya Rp1.150.000 gak? lupa belinya di toko mana",
        "id", frozenset({"r2"}),
        "Total-only (Rp dotted format, no item or supplier); 1,150,000 uniquely matches r2.",
    ),
    HeldoutQuestion(
        "cek bon tgl 16/10/2026 yg 581rb dong",
        "id", frozenset({"r4"}),
        "Date + total only (DD/MM/YYYY and rb shorthand, no item or supplier) for r4.",
    ),
    HeldoutQuestion(
        "nota tgl 20 okt 2026 yg habis tujuh ratus empat puluh ribu mana ya",
        "id", frozenset({"r5"}),
        "Date + total only (abbreviated Indonesian date and amount in words) for r5.",
    ),
    HeldoutQuestion(
        "Send me the receipt from 26 Oct 2026 pls",
        "en", frozenset({"r6"}),
        "Date-only English lookup (no item, supplier, or total); 2026-10-26 is unique to r6.",
    ),
    HeldoutQuestion(
        "bon 3 nov 2026 yg total 540000 itu mana ya, need to check",
        "mixed", frozenset({"r8"}),
        "Date + total only (raw plain digits 540000, mixed language) uniquely matching r8.",
    ),
    # ── Unanswerable (15): near misses, wrong pairings, and missing dates ───
    HeldoutQuestion(
        "bon susu kental manis dari Toko Sinar Jaya ada ga?",
        "id", frozenset(),
        "Real supplier (Toko Sinar Jaya) paired with an unbought dairy product.",
    ),
    HeldoutQuestion(
        "ada receipt cocoa powder dari Kopi Nusantara gak?",
        "mixed", frozenset(),
        "Real beverage supplier paired with a plausible but unbought cafe powder.",
    ),
    HeldoutQuestion(
        "Did we buy cup lids from Toko Kemasan Prima?",
        "en", frozenset(),
        "Real packaging supplier paired with a near-miss item (lids vs plastic cups).",
    ),
    HeldoutQuestion(
        "pernah beli jeruk nipis di Pasar Induk? kirim struknya dong",
        "id", frozenset(),
        "Real produce supplier paired with a plausible unbought ingredient.",
    ),
    HeldoutQuestion(
        "nota beli mentega 5 kg di PT Dairy Fresh ada nggak?",
        "id", frozenset(),
        "Real item and quantity (from Maju Makmur) attributed to the wrong real supplier.",
    ),
    HeldoutQuestion(
        "cek bon krimer dari Sinar Jaya dong",
        "id", frozenset(),
        "Real item (from PT Dairy Fresh) paired with the wrong real supplier.",
    ),
    HeldoutQuestion(
        "receipt arabica coffee beans dari Maju Makmur ada ga?",
        "mixed", frozenset(),
        "Real coffee item (from Kopi Nusantara) attributed to the wrong real supplier.",
    ),
    HeldoutQuestion(
        "kirim struk beli susu UHT 24L di Dairy Fresh dong",
        "id", frozenset(),
        "Real UHT milk purchase (from Sinar Jaya) paired with the fresh-milk supplier.",
    ),
    HeldoutQuestion(
        "kemarin kita ada belanja bahan gak? coba cariin bonnya",
        "id", frozenset(),
        "Relative date (kemarin) with no fixture receipt (fixtures span 2026-10-02..2026-11-12).",
    ),
    HeldoutQuestion(
        "ada struk belanjaan minggu lalu nggak?",
        "id", frozenset(),
        "Relative date (minggu lalu) with no fixture receipt in that week.",
    ),
    HeldoutQuestion(
        "cariin nota tanggal 14 oktober 2026 yg total 350rb dong",
        "id", frozenset(),
        "Concrete missing date plus a total that only appears as a line item on another date.",
    ),
    HeldoutQuestion(
        "Got any receipt from Toko Sinar Jaya on 25 Nov 2026?",
        "en", frozenset(),
        "Real supplier queried on a concrete date with no receipt.",
    ),
    HeldoutQuestion(
        "nota telur 10 kg dari UD Maju Bersama ada ga ya",
        "id", frozenset(),
        "Look-alike absent supplier (UD Maju Bersama vs UD Maju Makmur) with a real item.",
    ),
    HeldoutQuestion(
        "Have we ever bought whipping cream? Looking for the receipt",
        "en", frozenset(),
        "Plausible unbought cafe dairy ingredient absent from all receipts.",
    ),
    HeldoutQuestion(
        "pernah beli caramel syrup buat es kopi ga? cek bonnya dong",
        "mixed", frozenset(),
        "Plausible unbought coffee syrup absent from all receipts.",
    ),
]
