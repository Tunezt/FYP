"""rag-fix-4: misspelt item / supplier names still find the receipt, and words close to
nothing real find nothing. Typos are generated (app.eval.typo_synth) or written over
names made up here; none comes from a scored question set. The API is mocked."""
import random
import uuid
from types import SimpleNamespace
from unittest.mock import AsyncMock, patch

import pytest

from app.eval import typo_synth as ts
from app.services import rag
from app.services import receipt_typos as rt


# -- the matcher on generated typos over the seeded + benchmark receipts --------------------

@pytest.mark.parametrize("seed", [11, 23, 42])
def test_generated_typos_find_their_receipt_and_near_misses_find_nothing(seed):
    typos, near, vocabs = ts.build_cases(seed=seed)
    m = ts.measure(typos, near, vocabs)
    # a first-letter slip on a short word often lands on another real word: kept exact on purpose
    found = [v for k, v in m["found"].items() if k != "wrong first letter"]
    assert sum(f for f, _ in found) / sum(t for _, t in found) >= 0.97
    for kind in ("other real word", "random letters"):
        assert m["false"][kind][0] == 0, (kind, m["false"][kind][2])
    assert m["false"]["chat word"][0] / m["false"]["chat word"][1] <= 0.03
    assert m["false"]["seeded word, 3 edits"][0] / m["false"]["seeded word, 3 edits"][1] <= 0.05


# -- matcher behaviour ----------------------------------------------------------------------

V = {
    "a": rt.NameVocab.from_names(["Karya Bahari", "Buah Markisa", "Daun Pandan"], rag.NAME_SKIP_WORDS),
    "b": rt.NameVocab.from_names(["Toko Cengkeh Raya", "Serai Wangi"], rag.NAME_SKIP_WORDS),
}


@pytest.mark.parametrize("op", sorted(set(ts.OPS) - {"wrong first letter", "two slips (8+ letters)"}))
def test_each_typo_kind_on_new_names(op):
    rnd = random.Random(5)
    for word in ("markisa", "pandan", "bahari", "cengkeh", "wangi"):
        t = ts.OPS[op](word, rnd)
        if not t or t == word:
            continue
        assert rt.typo_score(t, word) > 0, (op, t, word)


def test_names_typed_without_a_space_match():
    assert rt.best_matches(rt.match_receipts(["daunpandan"], V)) == ["a"]
    assert rt.best_matches(rt.match_receipts(["serai", "wngi"], V)) == ["b"]


def test_a_word_that_is_in_a_receipt_is_taken_as_typed():
    vocabs = {
        "x": rt.NameVocab.from_names(["Buah Markisa"]),
        "y": rt.NameVocab.from_names(["Buah Markisah"]),  # a real, different spelling elsewhere
    }
    assert rt.best_matches(rt.match_receipts(["markisa"], vocabs)) == ["x"]


def test_short_words_are_exact_only():
    assert rt.typo_score("ts", "teh") == 0
    assert rt.typo_score("tea", "teh") == 0  # 3-letter names never fuzzy


def test_four_letter_names_accept_only_thumb_slips():
    assert rt.typo_score("bauh", "buah") > 0   # swap
    assert rt.typo_score("buahh", "buah") > 0  # doubled
    assert rt.typo_score("bah", "buah") > 0    # vowel dropped
    assert rt.typo_score("buaj", "buah") > 0   # neighbouring key
    assert rt.typo_score("bua", "buah") == 0   # consonant dropped: often another word
    assert rt.typo_score("buak", "buah") == 0  # far key
    assert rt.typo_score("buahn", "buah") == 0  # letter added at the end: a suffix or another word


def test_generic_shop_words_never_match():
    assert rt.match_receipts(["toko"], V) == {}


def test_two_names_matched_beat_one():
    vocabs = {
        "one": rt.NameVocab.from_names(["Karya Bahari", "Daun Pandan"]),
        "two": rt.NameVocab.from_names(["Karya Bahari", "Buah Markisa"]),
    }
    assert rt.best_matches(rt.match_receipts(["mrkisa", "bahri"], vocabs)) == ["two"]


# -- search_receipts on the real code path, API mocked ----------------------------------------

def _receipt(supplier, *items):
    return SimpleNamespace(
        id=uuid.uuid4(), supplier=supplier, occurred_at=None, total_amount=None,
        parsed_data={"items": [{"name": n, "quantity": 1, "unit": "kg"} for n in items]},
    )


PANDAN = _receipt("Karya Bahari", "Daun Pandan", "Buah Markisa")
CENGKEH = _receipt("Toko Cengkeh Raya", "Serai Wangi")


async def _search(query, verdicts, distance=0.60):
    """Both receipts sit past the 0.45 meaning cut-off: only the name match can find them."""
    rows = [(PANDAN, distance), (CENGKEH, distance + 0.02)]
    session = SimpleNamespace(execute=AsyncMock(return_value=SimpleNamespace(all=lambda: rows)))
    judge = AsyncMock(side_effect=lambda q, texts: verdicts[: len(texts)])
    with patch("app.services.rag.embed_text", new=AsyncMock(return_value=[0.0] * 768)), \
            patch("app.services.rag.judge", new=judge):
        docs = await rag.search_receipts(session, uuid.uuid4(), query)
    return [d.metadata["supplier"] for d in docs], judge


@pytest.mark.asyncio
@pytest.mark.parametrize("query,supplier", [
    ("struk mrkisa?", "Karya Bahari"),        # bare item, vowels dropped
    ("nota bhari", "Karya Bahari"),           # bare supplier, vowels dropped
    ("ada nota daun pandna ga kak", "Karya Bahari"),  # swapped letters in a sentence
    ("struk cengkehh raya?", "Toko Cengkeh Raya"),    # doubled letter
    ("bon seraiwangi", "Toko Cengkeh Raya"),  # no space
])
async def test_a_misspelt_name_past_the_cutoff_reaches_the_judge_and_is_returned(query, supplier):
    found, judge = await _search(query, [True])
    assert found == [supplier]
    # a one-letter slip on a 6+ letter word is accepted by the older word check without the
    # judge (rag._close); anything looser goes to the judge, alone
    assert judge.await_count <= 1
    if judge.await_count:
        assert len(judge.await_args.args[1]) == 1


@pytest.mark.asyncio
@pytest.mark.parametrize("query", ["struk mrksa?", "nota bhari"])
async def test_the_judge_still_decides_a_name_match(query):
    found, judge = await _search(query, [False])
    assert found == []
    assert judge.await_count == 1


@pytest.mark.asyncio
@pytest.mark.parametrize("query", ["struk zqxwv?", "nota kelapa muda", "ada bon bayam ga"])
async def test_a_word_close_to_nothing_real_returns_nothing_without_a_judge_call(query):
    found, judge = await _search(query, [True, True])
    assert found == []
    assert judge.await_count == 0
