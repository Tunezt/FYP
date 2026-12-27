"""The question "kapan terakhir beli susu uht" names the newest nota (siap-wa2, review findings 7 and 14).

The question set is app/eval/rag_newest.py: 226 notas, no real AI. Needs the local Postgres.
"""
import asyncio
import uuid
from datetime import date, datetime, timedelta, timezone
from types import SimpleNamespace

import pytest

from app.ai import tools
from app.ai.reply_format import build_reply_spec
from app.core.db import engine, tenant_session
from app.eval import rag_newest as newest
from app.models import Business, Receipt
from app.services import rag
from app.services.rag_query import parse_receipt_query

SUSU = {"supplier": "Toko Supply", "items": [{"name": "Susu UHT", "quantity": 10, "unit": "liter", "unit_price": 17000, "line_total": 170000}]}


@pytest.fixture
async def cafe(monkeypatch):
    """A cafe of its own, by business id; the connection pool is closed afterwards (one event loop per test)."""
    async def embed(text, **_):
        return newest.fake_embed(text)

    monkeypatch.setattr(rag, "embed_text", embed)
    biz = Business(id=uuid.uuid4(), name="Kopi Nota", owner_phone=f"628{uuid.uuid4().int % 10**10:010d}", timezone="Asia/Makassar")
    async with tenant_session(biz.id) as s:
        s.add(biz)
    yield biz
    await engine.dispose()


async def _keep(biz, rows):
    async with tenant_session(biz.id) as s:
        s.add_all(Receipt(business_id=biz.id, image_url="x", **row) for row in rows)


async def test_the_question_set(cafe, monkeypatch):
    last = date(2026, 12, 27)
    await _keep(cafe, [{**{k: v for k, v in n.items() if k != "day"}, "embedding": newest.nota_vector(n, last)} for n in newest.notas()])

    async def search(question):
        async with tenant_session(cafe.id) as s:
            return await rag.search_receipts(s, cafe.id, question, now=datetime(2026, 12, 27, 3, tzinfo=timezone.utc))

    answers = await newest.score(search, lambda j: monkeypatch.setattr(rag, "judge", j))
    wrong = {judge: {q: a for q, a in said.items() if q not in newest.right(said)} for judge, said in answers.items()}
    kinds = {q: k for q, k, _n, _a in newest.QUESTIONS}
    # The search has no order by price: the cheapest or dearest nota is found only when it is near anyway.
    by_price = {"gula aren paling murah kapan", "telur ayam termahal"}
    assert set(wrong["perfect"]) == by_price, wrong["perfect"]
    # Without any help from the AI the rest is right too, except what only it can tell: a misspelt
    # name, a negation, and "harganya", which is no name.
    needs_ai = {q for q in kinds if kinds[q] in ("typo", "not") and "arabika" not in q} | {"beli biji kopi robusta terakhir harganya brp"}
    assert set(wrong["refusing"]) == by_price | needs_ai, wrong["refusing"]


@pytest.mark.parametrize("many", [30, 300])
@pytest.mark.parametrize("model_wrote", ["kapan terakhir beli susu uht", "susu uht"])
async def test_the_newest_of_many_is_the_answer(cafe, monkeypatch, many, model_wrote):
    """Also when the model's own wording of the search dropped "terakhir"."""
    async def no(query, texts):
        return [False] * len(texts)

    monkeypatch.setattr(rag, "judge", no)
    top = datetime(2026, 12, 26, 2, tzinfo=timezone.utc)
    vector = newest.fake_embed("Susu UHT Toko Supply")
    await _keep(cafe, [
        {"supplier": "Toko Supply", "total_amount": 170000, "parsed_data": SUSU, "occurred_at": top - timedelta(days=i),
         "embedding": [x + i * 1e-5 * (-1) ** j for j, x in enumerate(vector)] if i else newest.fake_embed("Susu UHT Toko Supply", 0.3)}
        for i in range(many)
    ])
    async with tenant_session(cafe.id) as s:
        facts = await tools.search_history(s, cafe, {"query": model_wrote, "asked": "kapan terakhir beli susu uht"})
    assert facts["matches"][0]["date"][:10] == "2026-12-26"
    dates = [m["date"] for m in facts["matches"]]
    assert dates == sorted(dates, reverse=True)
    reply = build_reply_spec("search_history", facts, "kapan terakhir beli susu uht", "id", tz_name="Asia/Makassar").render("")
    assert reply.replace("\u00a0", " ").startswith("Terakhir beli *26 Des 2026*: *10 liter Susu UHT* dari Toko Supply (Rp 170.000).")


async def test_a_half_matched_name_leaves_room_for_the_meaning_search(cafe, monkeypatch):
    """Thirty "Susu UHT" share one word with "susu segar"; the nota that is meant says "Fresh Milk"."""
    async def fresh(query, texts):
        return ["Fresh Milk" in t for t in texts]

    monkeypatch.setattr(rag, "judge", fresh)
    milk = {"supplier": "Dairy", "items": [{"name": "Fresh Milk", "quantity": 5, "unit": "liter", "line_total": 90000}]}
    top = datetime(2026, 12, 26, 2, tzinfo=timezone.utc)
    await _keep(cafe, [
        {"supplier": "Toko Supply", "parsed_data": SUSU, "occurred_at": top - timedelta(days=i), "embedding": newest.fake_embed("Susu UHT")} for i in range(30)
    ] + [{"supplier": "Dairy", "parsed_data": milk, "occurred_at": top - timedelta(days=40), "embedding": newest.fake_embed("susu segar")}])
    async with tenant_session(cafe.id) as s:
        docs = await rag.search_receipts(s, cafe.id, "kapan terakhir beli susu segar")
    assert [d.metadata["supplier"] for d in docs] == ["Dairy"]


async def test_no_connection_is_held_while_the_ai_judges(cafe, monkeypatch):
    held = []

    async def slow(query, texts):
        await asyncio.sleep(0.05)
        held.append(engine.pool.checkedout())
        return [True] * len(texts)

    async def embed(text):
        held.append(engine.pool.checkedout())
        return newest.fake_embed(text)

    monkeypatch.setattr(rag, "judge", slow)
    await _keep(cafe, [{"supplier": "Toko Supply", "total_amount": 170000, "parsed_data": SUSU,
                        "occurred_at": datetime(2026, 12, 26, tzinfo=timezone.utc), "embedding": newest.fake_embed("Susu UHT")}])
    async with tenant_session(cafe.id) as s:
        from app.core.db import release

        await release(s, cafe.id)            # as the router does before the model picks a tool
        monkeypatch.setattr(rag, "embed_text", embed)
        facts = await tools.search_history(s, cafe, {"query": "beli krimer nggak"})
        assert held == [0, 0] and len(facts["matches"]) == 1
        assert await s.scalar(rag.select(Receipt.id)) is not None   # and the session still reads this cafe's notas


@pytest.mark.parametrize(("question", "wants_newest", "blocks"), [
    ("kapan terakhir beli susu", True, False),
    ("terakhir kali beli susu", True, False),
    ("susu paling baru", True, False),
    ("when did i last buy milk", True, False),
    ("kapan beli susu", True, False),
    ("pernah beli susu", False, False),
    ("kapan pertama kali beli susu", False, True),
    ("kapan beli susu pertama?", False, True),
    ("susu termurah", False, True),
    ("kapan terakhir beli susu selain dari toko supply", True, True),
    ("beli susu minggu lalu", False, False),
    ("belanja last week", False, False),
])
def test_order_words(question, wants_newest, blocks):
    parsed = parse_receipt_query(question)
    assert parsed.newest_first is wants_newest
    assert (parsed.unordered or parsed).has_negation_or_modifier is blocks


def test_the_lead_names_the_latest_not_the_sum():
    match = lambda day, content: {"content": content, "supplier": "Toko Supply", "date": f"2026-12-{day}T03:00:00+00:00", "total_amount": 170000.0}  # noqa: E731
    facts = {"matches": [match(20, "10 liter Susu UHT Rp 170000"), match(26, "5 liter Susu UHT Rp 85000")]}
    say = lambda q, lang="id", f=facts: build_reply_spec("search_history", f, q, lang).render("").replace("\u00a0", " ")  # noqa: E731
    assert say("kapan terakhir beli susu uht").startswith("Terakhir beli *26 Des 2026*: *5 liter Susu UHT* dari Toko Supply (Rp 85.000).")
    assert say("pernah beli susu uht?").startswith("Pernah — *15 liter Susu UHT*")
    assert say("when did i last buy milk", "en").startswith("Last on *26 Dec 2026* from Toko Supply (Rp 170,000).")
    undated = {"matches": [{**facts["matches"][0], "date": None}]}
    assert say("kapan terakhir beli susu uht", f=undated).startswith("Pernah — *10 liter Susu UHT*")


async def test_the_router_hands_the_owners_words_to_the_search(monkeypatch):
    from unittest.mock import AsyncMock

    from app.ai import router

    seen = {}

    async def search(_session, _business, args):
        seen.update(args)
        return {"matches": []}

    monkeypatch.setitem(tools.TOOL_EXECUTORS, "search_history", search)
    monkeypatch.setattr(router, "compose_reply", AsyncMock(return_value="ok"))
    call = SimpleNamespace(name="search_history", args={"query": "susu uht"})
    await router._answer(None, SimpleNamespace(id="x", language_preference="id"), "kapan terakhir beli susu uht", call)
    assert seen == {"query": "susu uht", "asked": "kapan terakhir beli susu uht"}


@pytest.mark.parametrize(("asked", "model_wrote"), [
    ("nota terakhir", "nota terakhir"), ("nota terakhir apa ya", "nota"), ("belanja terakhir kapan", "belanja terakhir"), ("show me the last receipt", "last receipt"),
])
async def test_without_a_name_the_newest_notas_come_straight_from_the_database(cafe, monkeypatch, asked, model_wrote):
    """No model has a say in it: a judge that refuses everything, or a nota without a vector, changes nothing."""
    async def no(*_, **__):
        raise AssertionError("nobody needs to judge a date")

    monkeypatch.setattr(rag, "judge", no)
    monkeypatch.setattr(rag, "embed_text", no)
    top = datetime(2026, 12, 26, 2, tzinfo=timezone.utc)
    await _keep(cafe, [{"supplier": f"Toko {i}", "total_amount": 1000 + i, "parsed_data": SUSU, "occurred_at": top - timedelta(days=i)} for i in range(12)]
                + [{"supplier": "Tanpa tanggal", "total_amount": 5, "parsed_data": SUSU, "occurred_at": None}])
    async with tenant_session(cafe.id) as s:
        docs = await rag.search_receipts(s, cafe.id, model_wrote, asked=asked)
    assert [d.metadata["supplier"] for d in docs][:3] == ["Toko 0", "Toko 1", "Toko 2"]


async def test_a_name_the_model_dropped_is_still_a_name(cafe, monkeypatch):
    async def right(query, texts):
        return ["Susu" in t for t in texts]

    monkeypatch.setattr(rag, "judge", right)
    top = datetime(2026, 12, 26, 2, tzinfo=timezone.utc)
    gas = {"supplier": "Agen Gas", "items": [{"name": "Gas 12 kg", "quantity": 1, "unit": "tabung", "line_total": 200000}]}
    await _keep(cafe, [{"supplier": "Agen Gas", "parsed_data": gas, "occurred_at": top, "embedding": newest.fake_embed("Gas")},
                       {"supplier": "Toko Supply", "parsed_data": SUSU, "occurred_at": top - timedelta(days=3), "embedding": newest.fake_embed("Susu UHT")}])
    async with tenant_session(cafe.id) as s:
        docs = await rag.search_receipts(s, cafe.id, "nota terakhir", asked="nota terakhir susu uht")
    assert docs[0].metadata["supplier"] == "Toko Supply"
