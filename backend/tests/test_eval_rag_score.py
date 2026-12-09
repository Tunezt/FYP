"""M9-T7: the retrieval scorer, on hand-made results (no model)."""
import pytest

from app.eval.questions import RAG_QUESTIONS, RAG_RECEIPTS, RagQuestion
from app.eval.rag import score


def test_the_set_is_consistent():
    keys = {r.key for r in RAG_RECEIPTS}
    assert all(q.relevant <= keys for q in RAG_QUESTIONS)
    assert sum(1 for q in RAG_QUESTIONS if not q.relevant) >= 10


def test_scores():
    qs = [RagQuestion("a", "id", frozenset({"r1", "r2"})), RagQuestion("b", "id", frozenset({"r3"})), RagQuestion("c", "id", frozenset())]
    s = score(qs, [["r1", "r9", "r2", "r8"], ["r5", "r3"], ["r7"]])
    assert s["precision"] == (2 / 4 + 1 / 2) / 2
    assert s["hit@1"] == 0.5 and s["recall"] == 1.0 and s["mrr"] == (1 + 0.5) / 2
    assert s["false_match"] == 1.0
    assert s["right_first"] == 1
    assert s["real_misses"] == 1
    assert s["api_unavailable_answerable"] == 0
    assert s["false_matches"] == 1


def test_four_way_split_separates_real_misses_from_api_outages():
    qs = [
        RagQuestion("hit", "id", frozenset({"r1"})),
        RagQuestion("real_miss_empty", "id", frozenset({"r2"})),
        RagQuestion("real_miss_rank2", "id", frozenset({"r3"})),
        RagQuestion("outage_ans", "id", frozenset({"r4"})),
        RagQuestion("clean_reject", "id", frozenset()),
        RagQuestion("false_hit", "id", frozenset()),
        RagQuestion("outage_unans", "id", frozenset()),
    ]
    retrieved = [["r1"], [], ["r9", "r3"], [], [], ["r2"], []]
    unavailable = [False, False, False, True, False, False, True]
    s = score(qs, retrieved, unavailable)

    # Exact 4-way split identities
    assert s["right_first"] == 1
    assert s["real_misses"] == 2
    assert s["api_unavailable_answerable"] == 1
    assert s["right_first"] + s["real_misses"] + s["api_unavailable_answerable"] == s["answerable"] == 4

    assert s["false_matches"] == 1
    assert s["clean_rejections"] == 1
    assert s["api_unavailable_unanswerable"] == 1
    assert s["false_matches"] + s["clean_rejections"] + s["api_unavailable_unanswerable"] == s["unanswerable"] == 3

    # Overall vs when-API-answered rates
    assert s["hit@1"] == 1 / 4
    assert s["answered_hit@1"] == 1 / 3
    assert s["false_match"] == 1 / 3
    assert s["answered_false_match"] == 1 / 2


@pytest.mark.asyncio
async def test_eval_rag_run_isolates_receipts_and_renders_four_way_split():
    from unittest.mock import AsyncMock, patch

    from sqlalchemy import select

    from app.core.db import SessionLocal, set_tenant
    from app.eval.rag import run
    from app.models import Business, Receipt
    from app.services.rag import ReceiptCheckFailed

    # Record existing receipt count on Poernama before eval (must stay unchanged after rollback).
    async with SessionLocal() as s:
        biz = (await s.execute(select(Business).where(Business.owner_phone == "628120001111"))).scalar_one()
        await set_tenant(s, biz.id)
        before_count = len((await s.execute(select(Receipt))).scalars().all())

    sample_qs = [
        RagQuestion("struk belanja 9/10/2026 yg total lima ratus delapan puluh ribu ada?", "id", frozenset({"r3"})),
        RagQuestion("bon arabika yg totalnya Rp765.000", "id", frozenset({"r6"})),
        RagQuestion("yg beli palm sugar 5 kilo di Sinar Jaya?", "id", frozenset({"r4"})),
        RagQuestion("nota tanggal 15/10/2026", "id", frozenset()),
    ]

    async def fake_judge(_q, _texts):
        raise ReceiptCheckFailed("simulated 503")

    with (
        patch("app.services.rag.embed_text", new=AsyncMock(return_value=[0.1] * 768)),
        patch("app.services.rag.judge", new=fake_judge),
        patch("app.eval.rag.asyncio.sleep", new=AsyncMock()),
    ):
        md = await run(pace=0.0, routing=False, do_sweep=False, questions=sample_qs, label="Test 4-way")

    assert "#### 4-way split" in md
    assert "right-first (hit@1, answerable) | 2 / 3 | 67%" in md
    assert "missed with judge answering (real misses, answerable) | 0 / 3 | 0%" in md
    assert "missed because free API unavailable (answerable) | 1 / 3 | 33%" in md
    assert "false matches (unanswerable) | 0 / 1 | 0%" in md
    assert "hit@1 (when API answered) | 100% (2 / 2)" in md

    async with SessionLocal() as s:
        biz = (await s.execute(select(Business).where(Business.owner_phone == "628120001111"))).scalar_one()
        await set_tenant(s, biz.id)
        after_count = len((await s.execute(select(Receipt))).scalars().all())
    assert after_count == before_count
