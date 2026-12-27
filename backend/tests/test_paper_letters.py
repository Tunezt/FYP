"""What a guest types on a phone has to mean the same on paper.

The bridge at the café prints ASCII only and cannot be changed: it folds "½ es"
to "12 es" and any emoji to "?", so "tidak pedas 🙏" reads as a question at the
pass. The server therefore writes those out before a slip enters the queue.
Checked through the bridge's own letter folding.
"""
import pytest

from app.services.printing import paper_text
from tests.test_open_bills import (  # noqa: F401 (fixtures)
    _bill, _line, _order_jobs, _stations, cafe, client, engine, session_factory,
)
from tests.test_receipt_content import pb


@pytest.mark.parametrize("typed, printed", [
    ("½ es", "1/2 es"),
    ("gula ¼, es 1½ sendok", "gula 1/4, es 1 1/2 sendok"),
    ("tidak pedas 🙏", "tidak pedas"),
    ("gula dikit 😅😅 ya", "gula dikit ya"),
    ("makasih 👍🏽 ❤️", "makasih"),
    ("cafe\u0301", "cafe"),
    # These say something ("no onions", "hot"): nobody may guess, so the mark stays.
    ("❌ bawang", "? bawang"),
    ("🙅‍♀️ bawang", "?? bawang"),
    ("🔥 level 3", "? level 3"),
    ("Kopi 你好", "Kopi ??"),
    # An emoji typed without spaces never joins what stands beside it.
    ("gula 1👍2 es", "gula 1 2 es"),
    ("level 1👍🏽0", "level 1 0"),
    ("Meja 1❤️2", "Meja 1 2"),
    ("ga pedas🙏es dikit", "ga pedas es dikit"),
    ("tanpa gula🙏🙏tanpa es", "tanpa gula tanpa es"),
    ("🙏es dikit", "es dikit"),
    ("🙏", ""),
    ("👍🏽 ❤️", ""),
    # Nor does a small or circled number.
    ("½2", "1/2 2"),
    ("½½", "1/2 1/2"),
    ("10² es", "10 2 es"),
    ("①② pedas", "1 2 pedas"),
    ("level 2️⃣", "level 2"),
    ("1⁄2 porsi", "1/2 porsi"),
    # Marks nobody sees come along with a pasted number or note.
    ("\u202a+62\u00a0812\u20113456\u20117890\u202c", "+62 812-3456-7890"),
    ("\u200e0812 3456\u200b 7890\ufeff", "0812 3456 7890"),
    ("es\u202fsedikit\u2028tidak pedas", "es sedikit tidak pedas"),
    # The sign must not say the opposite.
    ("≤ 2 cabe, ≥1 es", "<= 2 cabe, >=1 es"),
    ("2≠3", "2!=3"),
    ("2=\u03383", "2!=3"),
    ("≮2 ≯3", "?2 ?3"),
    ("5−2", "5-2"),
    # "Onion, angry face" is no order for onion.
    ("bawang 😡", "bawang ?"),
    ("bawang💔", "bawang?"),
    # Untouched: what the bridge already prints well, and plain text.
    ("“Spesial” – Crème Brûlée №1, 25°", '"Spesial" - Creme Brulee No1, 25 '),
    ("  * es sedikit", "  * es sedikit"),
])
def test_a_note_keeps_its_meaning(typed, printed):
    assert pb.to_printer_text(paper_text(typed)) == printed
    assert paper_text(paper_text(typed)) == paper_text(typed)          # a reprint changes nothing more


async def test_the_slips_and_the_receipt_carry_the_readable_note(client, session_factory, cafe):
    c = cafe
    await _stations(client, c)
    bill = await _bill(client, c, {**_line(c, item="roti"), "notes": "½ porsi 🙏"}, {**_line(c, item="roti"), "notes": "😅"})
    for job in await _order_jobs(session_factory, c, bill["id"]):
        notes = [b["notes"] for b in job.document["blocks"] if b["t"].startswith("item")]
        assert notes == ["1/2 porsi", ""], job.kind
