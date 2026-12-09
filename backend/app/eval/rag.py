"""M9-T7 - retrieval precision of `search_history` (the RAG path).

    cd backend && ./.venv/Scripts/python.exe -m app.eval.rag [--routing] [--no-append]

Inserts the ten receipts of `RAG_RECEIPTS` into the seeded cafe (clearing existing
seeded receipts inside the rolled-back transaction so the 10-receipt benchmark is
isolated), embeds them with the real embedding model, asks each question through the
same `search_receipts` the bot uses, and scores what came back with a 4-way split:

  right-first            answerable, top result is a relevant receipt
  real misses            answerable, missed even though the API/judge answered
  API unavailable        answerable, search/judge failed due to free API outage/quota
  false matches          unanswerable, any receipt returned at all

`--routing` adds one classifier call per question: does the model pick
`search_history`, or another tool (e.g. get_purchase_history)?
"""
from __future__ import annotations

import argparse
import asyncio
from datetime import datetime, timezone

from sqlalchemy import delete, select

from app.eval.questions import RAG_QUESTIONS, RAG_RECEIPTS, RagQuestion


def score(
    questions: list[RagQuestion],
    retrieved: list[list[str]],
    unavailable: list[bool] | None = None,
) -> dict:
    """`retrieved[i]` = receipt keys returned for question i, best first.
    `unavailable[i]` = True when the free API/judge failed on question i (honest
    "cannot check right now" reply, never scored as a silent wrong answer)."""
    unavail = unavailable if unavailable is not None else [False] * len(questions)
    answerable = [(q, r, u) for q, r, u in zip(questions, retrieved, unavail) if q.relevant]
    empty = [(q, r, u) for q, r, u in zip(questions, retrieved, unavail) if not q.relevant]

    prec, rec, mrr = [], [], []
    right_first = 0
    real_misses = 0
    api_unavail_ans = 0
    for q, r, u in answerable:
        good = [k for k in r if k in q.relevant]
        prec.append(len(good) / len(r) if r else 0.0)
        rec.append(len(set(good)) / len(q.relevant))
        mrr.append(next((1 / (i + 1) for i, k in enumerate(r) if k in q.relevant), 0.0))
        if u:
            api_unavail_ans += 1
        elif r and r[0] in q.relevant:
            right_first += 1
        else:
            real_misses += 1

    false_matches = 0
    api_unavail_empty = 0
    clean_rejections = 0
    for _q, r, u in empty:
        if u:
            api_unavail_empty += 1
        elif r:
            false_matches += 1
        else:
            clean_rejections += 1

    n = len(answerable)
    m = len(empty)
    answered_ans = n - api_unavail_ans
    answered_empty = m - api_unavail_empty
    return {
        "answerable": n,
        "unanswerable": m,
        "precision": sum(prec) / n if n else None,
        "recall": sum(rec) / n if n else None,
        "mrr": sum(mrr) / n if n else None,
        "hit@1": right_first / n if n else None,
        "false_match": false_matches / m if m else None,
        # 4-way split (plus explicit unanswerable outage count so outages never hide as clean rejections)
        "right_first": right_first,
        "real_misses": real_misses,
        "api_unavailable_answerable": api_unavail_ans,
        "false_matches": false_matches,
        "clean_rejections": clean_rejections,
        "api_unavailable_unanswerable": api_unavail_empty,
        "answered_answerable": answered_ans,
        "answered_unanswerable": answered_empty,
        "answered_hit@1": right_first / answered_ans if answered_ans else None,
        "answered_false_match": false_matches / answered_empty if answered_empty else None,
    }


def sweep(questions: list[RagQuestion], ranked: list[list[tuple[str, float, bool]]], cutoffs: list[float], lexical: bool) -> list[dict]:
    """Re-score the same retrieved (key, distance, lexical-ok) lists at each cut-off: no model calls."""
    rows = []
    for c in cutoffs:
        s = score(questions, [[k for k, d, ok in r if d <= c and (ok or not lexical)] for r in ranked])
        rows.append({"cutoff": c, **s})
    return rows


def sweep_table(alone: list[dict], guarded: list[dict]) -> str:
    pct = lambda v: "n/a" if v is None else f"{v:.0%}"  # noqa: E731
    out = ["| cut-off | alone: hit@1 | recall | false match | + word match only: hit@1 | recall | precision | false match |",
           "|---|---|---|---|---|---|---|---|"]
    for a, g in zip(alone, guarded):
        out.append(f"| {a['cutoff']:.2f} | {pct(a['hit@1'])} | {pct(a['recall'])} | {pct(a['false_match'])} | "
                   f"{pct(g['hit@1'])} | {pct(g['recall'])} | {pct(g['precision'])} | {pct(g['false_match'])} |")
    return "\n".join(out)


def _row_outcome(q: RagQuestion, keys: list[str], is_unavail: bool) -> str:
    if q.relevant:
        if is_unavail:
            return "api-unavailable"
        if keys and keys[0] in q.relevant:
            return "right-first"
        return "real-miss"
    if is_unavail:
        return "api-unavailable (unanswerable)"
    return "false-match" if keys else "correct-reject"


async def run(
    pace: float,
    routing: bool,
    do_sweep: bool = False,
    questions: list[RagQuestion] = RAG_QUESTIONS,
    label: str = "M9-T7 RAG run",
) -> str:
    from app.ai import tools as tools_module
    from app.ai.gemini import QuotaExhausted, force_tool_call
    from app.ai.router import CLARIFY, OUT_OF_SCOPE, _CLASSIFIER_SYSTEM
    from app.core.config import get_settings
    from app.core.db import SessionLocal, set_tenant
    from app.eval.harness import _paced
    from app.models import Business, Receipt
    from app.services import rag as rag_service
    from app.services.rag import MAX_DISTANCE, embed_receipt, key_words, mentions, search_receipts

    judge_calls = [0]
    failed: list[str] = []
    outcome_counts = {"direct": 0, "answered": 0, "transient-recovered": 0, "unavailable": 0}
    _orig_judge = rag_service.judge

    async def counted_judge(query, texts):
        judge_calls[0] += 1
        await asyncio.sleep(4.5)  # gentle pacing for free-tier 15 RPM limit
        return await _orig_judge(query, texts)

    rag_service.judge = counted_judge
    rag_service.JUDGE_STATS.reset()

    try:
        async with SessionLocal() as session:
            business = (await session.execute(select(Business).where(Business.owner_phone == "628120001111"))).scalar_one()
            await set_tenant(session, business.id)
            # Isolate the 10 benchmark receipts from any seeded demo receipts (rolled back below).
            await session.execute(delete(Receipt).where(Receipt.business_id == business.id))
            await session.flush()

            by_id: dict[str, str] = {}
            for r in RAG_RECEIPTS:
                rec = Receipt(
                    business_id=business.id, image_url=f"eval://{r.key}", supplier=r.supplier,
                    total_amount=sum(i[3] for i in r.items),
                    occurred_at=datetime.fromisoformat(r.day).replace(tzinfo=timezone.utc),
                    parsed_data={"document_type": "receipt", "items": [
                        {"name": n, "unit": u, "quantity": q, "line_total": t} for n, u, q, t in r.items]},
                )
                session.add(rec)
                await session.flush()
                by_id[str(rec.id)] = r.key
                await embed_receipt(session, rec)
                await asyncio.sleep(pace if do_sweep else 1.0)

            retrieved: list[list[str]] = []
            unavailable: list[bool] = []
            rows: list[tuple[RagQuestion, list[str], str, str, str]] = []
            ranked: list[list[tuple[str, float, bool]]] = []

            for q in questions:
                if do_sweep:
                    raw_docs = await search_receipts(
                        session, business.id, q.text, max_distance=2.0, lexical=False, tz_name=business.timezone
                    )
                    words = key_words(q.text)
                    ranked.append([
                        (by_id[d.metadata["receipt_id"]], d.metadata["distance"], mentions(d.page_content, words))
                        for d in raw_docs if d.metadata["receipt_id"] in by_id
                    ])

                before = judge_calls[0]
                rag_service.clear_last_judge_outcome()
                is_unavail = False
                try:
                    docs = await search_receipts(session, business.id, q.text, tz_name=business.timezone)
                    keys = [by_id[d.metadata["receipt_id"]] for d in docs if d.metadata["receipt_id"] in by_id]
                    j_outcome = rag_service.last_judge_outcome() or "direct"
                except (rag_service.ReceiptCheckFailed, QuotaExhausted):
                    is_unavail = True
                    keys = []
                    j_outcome = "unavailable"
                    failed.append(q.text)

                outcome_counts[j_outcome] = outcome_counts.get(j_outcome, 0) + 1
                retrieved.append(keys)
                unavailable.append(is_unavail)
                q_outcome = _row_outcome(q, keys, is_unavail)

                route = ""
                if routing:
                    system = _CLASSIFIER_SYSTEM.format(business_name=business.name, business_type=business.business_type)
                    declarations = [*tools_module.TOOL_DECLARATIONS, OUT_OF_SCOPE, CLARIFY]
                    call = await _paced(lambda: force_tool_call(system=system, message=q.text, tools=declarations), pace=pace)
                    route = call.name if call is not None else "clarify"
                rows.append((q, keys, q_outcome, route, j_outcome))
                if judge_calls[0] > before or do_sweep:
                    await asyncio.sleep(pace if do_sweep else 1.0)
            await session.rollback()
    finally:
        rag_service.judge = _orig_judge

    s = score(questions, retrieved, unavailable)

    def pct(v: float | None) -> str:
        return "n/a" if v is None else f"{v:.0%}"

    def frac(num: int, den: int) -> str:
        return f"{num} / {den}"

    def rate(num: int, den: int) -> str:
        return "n/a" if not den else f"{num / den:.0%}"

    settings = get_settings()
    a_tot = s["answerable"]
    u_tot = s["unanswerable"]
    out = [
        f"### {label} - {datetime.now(timezone.utc):%Y-%m-%d %H:%M} UTC",
        "",
        f"Embedding model: {settings.gemini_embedding_model}; classifier model: "
        f"{settings.gemini_flash_model if routing else 'not called (retrieval only)'}. "
        f"{len(RAG_RECEIPTS)} receipts, {a_tot} answerable + {u_tot} unanswerable "
        f"questions, top-5, distance cut-off {MAX_DISTANCE}, hybrid structured date/amount lookup + "
        f"word match + judge ({rag_service.JUDGE_MODEL} first): {judge_calls[0]} judge calls "
        f"({judge_calls[0] / len(questions):.2f}/question; direct={outcome_counts['direct']}, "
        f"answered={outcome_counts['answered']}, transient-recovered={outcome_counts['transient-recovered']}, "
        f"unavailable={outcome_counts['unavailable']})."
        + (f" API unavailable on: {'; '.join(failed)}." if failed else ""),
        "",
        "#### 4-way split",
        "",
        "| outcome | count | rate |",
        "|---|---|---|",
        f"| right-first (hit@1, answerable) | {frac(s['right_first'], a_tot)} | {rate(s['right_first'], a_tot)} |",
        f"| missed with judge answering (real misses, answerable) | {frac(s['real_misses'], a_tot)} | {rate(s['real_misses'], a_tot)} |",
        f"| missed because free API unavailable (answerable) | {frac(s['api_unavailable_answerable'], a_tot)} | {rate(s['api_unavailable_answerable'], a_tot)} |",
        f"| false matches (unanswerable) | {frac(s['false_matches'], u_tot)} | {rate(s['false_matches'], u_tot)} |",
        "",
        "| metric | value |",
        "|---|---|",
        f"| hit@1 (all answerable) | {pct(s['hit@1'])} ({frac(s['right_first'], a_tot)}) |",
        f"| hit@1 (when API answered) | {pct(s['answered_hit@1'])} ({frac(s['right_first'], s['answered_answerable'])}) |",
        f"| recall | {pct(s['recall'])} |",
        f"| precision of returned results | {pct(s['precision'])} |",
        f"| MRR | {'n/a' if s['mrr'] is None else format(s['mrr'], '.2f')} |",
        f"| false match on unanswerable (all) | {pct(s['false_match'])} ({frac(s['false_matches'], u_tot)}) |",
        f"| false match on unanswerable (when API answered) | {pct(s['answered_false_match'])} ({frac(s['false_matches'], s['answered_unanswerable'])}; {s['api_unavailable_unanswerable']} unavailable) |",
        "",
        "| question | relevant | returned (best first) | outcome | routed to | judge |",
        "|---|---|---|---|---|---|",
    ]
    for q, keys, q_outcome, route, j_outcome in rows:
        out.append(
            f"| {q.text} | {','.join(sorted(q.relevant)) or 'none'} | {','.join(keys) or 'none'} | "
            f"{q_outcome} | {route or '-'} | {j_outcome} |"
        )
    if do_sweep:
        cutoffs = [round(0.30 + 0.05 * i, 2) for i in range(8)]
        out += ["", f"Cut-off sweep over the same retrieved distances ({len(questions)} questions, "
                    f"{len(RAG_RECEIPTS)} receipts, {len(RAG_RECEIPTS) + len(questions)} embedding calls):", "",
                sweep_table(sweep(questions, ranked, cutoffs, False), sweep(questions, ranked, cutoffs, True)), "",
                "Distances (best first), A = answerable, U = unanswerable, (x) = key word missing from that receipt:", ""]
        for (q, _k, _o, _r, _j), r in zip(rows, ranked):
            out.append(f"- {'A' if q.relevant else 'U'} {q.text}: " + ", ".join(f"{k}={d:.2f}{'' if ok else '(x)'}" for k, d, ok in r))
    return "\n".join(out)


if __name__ == "__main__":
    ap = argparse.ArgumentParser()
    ap.add_argument("--routing", action="store_true")
    ap.add_argument("--sweep", action="store_true", help="also sweep the distance cut-off 0.30-0.65")
    ap.add_argument("--heldout", action="store_true", help="score the blind held-out set (app.eval.rag_heldout) instead")
    ap.add_argument("--questions", help="score another question module instead, e.g. app.eval.rag_heldout2 "
                                        "(its list of RagQuestion; the receipts stay RAG_RECEIPTS)")
    ap.add_argument("--no-append", action="store_true")
    a = ap.parse_args()
    qs, label = RAG_QUESTIONS, "M9-T7 RAG run"
    if a.heldout:
        from app.eval.rag_heldout import RAG_HELDOUT_QUESTIONS
        qs, label = list(RAG_HELDOUT_QUESTIONS), "M9-T7 RAG run, blind held-out set"
    if a.questions:
        import importlib

        mod = importlib.import_module(a.questions)
        lists = [v for v in vars(mod).values()
                 if isinstance(v, list) and v and all(isinstance(q, RagQuestion) for q in v)]
        assert len(lists) == 1, f"{a.questions}: expected one list of RagQuestion, found {len(lists)}"
        qs, label = lists[0], f"M9-T7 RAG run, {a.questions}"
    body = asyncio.run(run(7.0 if a.sweep else 13.0, a.routing, a.sweep, qs, label))
    print(body)
    if not a.no_append:
        import pathlib

        doc = pathlib.Path(__file__).resolve().parents[3] / "docs" / "evaluation.md"
        with doc.open("a", encoding="utf-8", newline="\n") as fh:
            fh.write("\n" + body + "\n")
