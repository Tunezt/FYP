"""General date & Rupiah amount parsing and hybrid structured receipt search tests.

All tests are offline (mocked embed_text / judge where needed) and test general
Indonesian, Malay, and English date/amount grammar against real Postgres rows.
"""
from __future__ import annotations

import uuid
from datetime import date, datetime, timedelta, timezone
from decimal import Decimal
from unittest.mock import AsyncMock, patch

import pytest

from app.core.db import set_tenant
from app.models import Business, Receipt
from app.services import rag
from app.services.rag_query import parse_receipt_query

# Fixed reference clock: 2026-12-10 10:00 WIB (03:00 UTC)
NOW_UTC = datetime(2026, 12, 10, 3, 0, tzinfo=timezone.utc)
TODAY = date(2026, 12, 10)


# ── Date parsing ─────────────────────────────────────────────────────────────


@pytest.mark.parametrize(
    "query,expected",
    [
        ("nota tanggal 9/10/2026", date(2026, 10, 9)),
        ("struk 09-10-2026 ada?", date(2026, 10, 9)),
        ("bon 9.10.2026", date(2026, 10, 9)),
        ("nota tgl 09/10/26", date(2026, 10, 9)),
        ("receipt 2026-10-09", date(2026, 10, 9)),
        ("receipt 10/26/2026", date(2026, 10, 26)),  # MM/DD fallback when 2nd > 12
        ("nota 9 Okt 2026", date(2026, 10, 9)),
        ("bon 9 Oktober 2026", date(2026, 10, 9)),
        ("receipt from October 20, 2026", date(2026, 10, 20)),
        ("find invoice 12th Nov 2026", date(2026, 11, 12)),
        ("nota 20 Agu 2026", date(2026, 8, 20)),
        ("nota 5 Des 2026", date(2026, 12, 5)),
        ("nota 15 Mac 2026", date(2026, 3, 15)),  # Malay March
        ("nota 10 Ogos 2026", date(2026, 8, 10)),  # Malay August
        ("nota tanggal sembilan oktober 2026", date(2026, 10, 9)),  # Indonesian spelled-out day
        ("nota tanggal dua puluh enam okt 2026", date(2026, 10, 26)),
        ("receipt from the ninth of October 2026", date(2026, 10, 9)),  # English ordinal day
        ("receipt from October ninth 2026", date(2026, 10, 9)),
        ("nota tgl 9 bulan 10 2026", date(2026, 10, 9)),  # numeric month word
        ("nota tgl 9 bulan oktober 2026", date(2026, 10, 9)),
    ],
)
def test_exact_date_formats(query: str, expected: date):
    pq = parse_receipt_query(query, now=NOW_UTC)
    assert len(pq.dates) == 1
    assert pq.dates[0].matches(expected)
    assert not pq.dates[0].matches(expected + timedelta(days=1))
    assert pq.dates[0].explicit is True


@pytest.mark.parametrize(
    "query,match_day,miss_day",
    [
        ("nota 9 Okt", date(2026, 10, 9), date(2026, 10, 10)),
        ("receipt Oct 9th", date(2026, 10, 9), date(2026, 11, 9)),
        ("bon tgl 16/10", date(2026, 10, 16), date(2026, 10, 15)),
        ("nota bulan Oktober 2026", date(2026, 10, 20), date(2026, 11, 1)),
        ("bon novembernya mana yah", date(2026, 11, 8), date(2026, 10, 8)),
        ("nota awal Oktober 2026", date(2026, 10, 5), date(2026, 10, 25)),
        ("nota akhir Oktober 2026", date(2026, 10, 28), date(2026, 10, 5)),
        ("nota 10-20 Oktober 2026", date(2026, 10, 16), date(2026, 10, 25)),
        ("nota tgl 9 bulan 10", date(2026, 10, 9), date(2026, 10, 10)),
        ("nota bulan 10 2026", date(2026, 10, 20), date(2026, 11, 1)),
        ("nota 10/2026", date(2026, 10, 20), date(2026, 11, 1)),
    ],
)
def test_yearless_month_and_range_dates(query: str, match_day: date, miss_day: date):
    pq = parse_receipt_query(query, now=NOW_UTC)
    assert len(pq.dates) == 1
    assert pq.dates[0].matches(match_day)
    assert not pq.dates[0].matches(miss_day)


def test_relative_dates_respect_business_timezone():
    # 2026-12-09 16:30 UTC is 2026-12-09 23:30 WIB (Asia/Jakarta) but 2026-12-10 00:30 WITA (Asia/Makassar).
    border_utc = datetime(2026, 12, 9, 16, 30, tzinfo=timezone.utc)
    pq_wib = parse_receipt_query("nota kemarin ada?", now=border_utc, tz_name="Asia/Jakarta")
    pq_wita = parse_receipt_query("nota kemarin ada?", now=border_utc, tz_name="Asia/Makassar")
    assert pq_wib.dates[0].matches(date(2026, 12, 8))
    assert pq_wita.dates[0].matches(date(2026, 12, 9))
    assert pq_wib.is_pure_structured and pq_wita.is_pure_structured

    # Other relative forms on 2026-12-10 (Thursday; this_monday = Dec 7, last week = Nov 30..Dec 6)
    pq_lw = parse_receipt_query("struk minggu lalu", now=NOW_UTC)
    assert pq_lw.dates[0].matches(date(2026, 12, 3))
    assert not pq_lw.dates[0].matches(date(2026, 12, 8))

    pq_lm = parse_receipt_query("nota bulan lalu", now=NOW_UTC)
    assert pq_lm.dates[0].matches(date(2026, 11, 12))
    assert not pq_lm.dates[0].matches(date(2026, 10, 12))

    pq_3d = parse_receipt_query("bon 3 hari lalu", now=NOW_UTC)
    assert pq_3d.dates[0].matches(date(2026, 12, 7))

    pq_2d_word = parse_receipt_query("receipt from two days ago", now=NOW_UTC)
    assert pq_2d_word.dates[0].matches(date(2026, 12, 8))

    # Malay and Indonesian se- relative idioms
    assert parse_receipt_query("resit kelmarin ada?", now=NOW_UTC).dates[0].matches(date(2026, 12, 9))
    assert parse_receipt_query("resit kelmarin ada?", now=NOW_UTC).is_pure_structured is True
    assert parse_receipt_query("nota sehari yang lalu", now=NOW_UTC).dates[0].matches(date(2026, 12, 9))
    assert parse_receipt_query("nota seminggu lalu", now=NOW_UTC).dates[0].matches(date(2026, 12, 3))
    assert parse_receipt_query("nota sebulan yang lalu", now=NOW_UTC).dates[0].matches(date(2026, 11, 12))


def test_english_modal_may_and_fractions_are_not_dates():
    assert parse_receipt_query("may I see the coffee receipt?", now=NOW_UTC).dates == ()
    assert parse_receipt_query("pernah beli 1/2 kg mentega?", now=NOW_UTC).dates == ()


# ── Amount parsing ───────────────────────────────────────────────────────────


@pytest.mark.parametrize(
    "query,expected",
    [
        ("nota Rp580.000", Decimal("580000")),
        ("nota Rp. 580.000", Decimal("580000")),
        ("receipt Rp 1,150,000.00", Decimal("1150000")),
        ("nota Rp 1.150.000,00", Decimal("1150000")),
        ("bon 580rb", Decimal("580000")),
        ("bon 580rbu", Decimal("580000")),
        ("bon 580 ribu", Decimal("580000")),
        ("nota 140 rebu", Decimal("140000")),
        ("receipt 470k", Decimal("470000")),
        ("nota 1,15 juta", Decimal("1150000")),
        ("bon 1.5jt", Decimal("1500000")),
        ("receipt 1.5m", Decimal("1500000")),
        ("nota 580,5rb", Decimal("580500")),
        ("bon 1 juta 150 ribu", Decimal("1150000")),
        ("bon 1jt 150rb", Decimal("1150000")),
        ("bon 1jt 150", Decimal("1150000")),
        ("nota yg total lima ratus delapan puluh ribu", Decimal("580000")),
        ("bon sejuta seratus lima puluh ribu", Decimal("1150000")),
        ("nota sejuta dua ratus", Decimal("1200000")),
        ("nota setengah juta", Decimal("500000")),
        ("nota satu juta setengah", Decimal("1500000")),
        ("nota satu setengah juta", Decimal("1500000")),
        ("nota satu koma lima belas juta", Decimal("1150000")),
        ("nota seratus 40 ribu", Decimal("140000")),
        ("nota tujuh ratus enam puluh lima ribu rupiah", Decimal("765000")),
        ("receipt for five hundred eighty thousand", Decimal("580000")),
        ("receipt for one million one hundred and fifty thousand", Decimal("1150000")),
        ("receipt worth half a million", Decimal("500000")),
        ("nota 580000", Decimal("580000")),
    ],
)
def test_amount_formats(query: str, expected: Decimal):
    pq = parse_receipt_query(query, now=NOW_UTC)
    assert len(pq.amounts) == 1
    assert pq.amounts[0].value == expected
    assert pq.amounts[0].approximate is False
    assert pq.amounts[0].op == "eq"


@pytest.mark.parametrize(
    "query",
    [
        "Need the receipt for 1,000 plastic cups and 2,000 drinking straws please",
        "need the bon for disposable cups + straws, seribu cup dua ribu straw",
        "Tolong cariin nota terigu 25kg bareng telor sepuluh kilo dong",
        "bon cheese 2 kilo barengan susu dari Dairy Fresh ada gak?",
        "Pasar Induk drinking straws 2000 biji ada receiptnya?",
        "nota 500ml susu segar",
        "receipt for 500 wooden stirrers and 2,000 kraft napkins",
        "bon beli seribu tusuk gigi sama dua ribu tisu",
        "need the invoice for 1,000 foam boxes",
    ],
)
def test_quantities_are_never_parsed_as_rupiah(query: str):
    pq = parse_receipt_query(query, now=NOW_UTC)
    assert pq.amounts == ()
    assert pq.has_unparsed_numbers is True


def test_small_explicit_rupiah_amounts_still_parse():
    assert parse_receipt_query("nota Rp 2.000", now=NOW_UTC).amounts[0].value == Decimal("2000")
    assert parse_receipt_query("nota total 5rb", now=NOW_UTC).amounts[0].value == Decimal("5000")
    assert parse_receipt_query("nota 5rb ada ga?", now=NOW_UTC).amounts[0].value == Decimal("5000")
    assert parse_receipt_query("nota 580rb buat dapur", now=NOW_UTC).amounts[0].value == Decimal("580000")


def test_rupiah_shorthand_before_item_and_unit_is_still_an_amount():
    assert parse_receipt_query("nota 120rb susu kaleng", now=NOW_UTC).amounts[0].value == Decimal("120000")
    assert parse_receipt_query("bon 1,5jt kopi karung", now=NOW_UTC).amounts[0].value == Decimal("1500000")
    assert parse_receipt_query("struk 8rb air botol", now=NOW_UTC).amounts[0].value == Decimal("8000")
    assert parse_receipt_query("bon dua ribu sedotan kertas", now=NOW_UTC).amounts == ()
    assert parse_receipt_query("bon dua rebu sedotan kertas", now=NOW_UTC).amounts == ()


def test_item_price_cue_can_match_a_line_item_but_total_cue_cannot():
    receipt = Receipt(total_amount=Decimal("300000"), parsed_data={"items": [{"line_total": "45000"}]})
    by_price = parse_receipt_query("nota kecap seharga 45rb", now=NOW_UTC)
    by_total = parse_receipt_query("nota kecap total 45rb", now=NOW_UTC)
    assert rag._matches_any_amount(receipt, by_price.amounts) is True
    assert rag._matches_any_amount(receipt, by_total.amounts) is False
    assert "- Amount:" in by_price.format_judge_hints()
    assert "- Receipt total:" in by_total.format_judge_hints()


def test_approximate_and_comparative_amounts_never_become_pure_structured():
    for q in [
        "nota yg sekitar 580rb",
        "bon 500rb-an",
        "bon 500rban",
        "nota 500 ribuan",
        "nota 1,5jtan",
        "receipt around 600k",
        "nota di atas 1 juta",
        "nota diatas 1 juta",
        "nota dibawah 500rb",
        "receipt under 500k",
    ]:
        pq = parse_receipt_query(q, now=NOW_UTC)
        assert len(pq.amounts) == 1
        assert pq.is_pure_structured is False


def test_pure_structured_boundary_safety():
    # Pure date and/or amount questions -> is_pure_structured = True
    for q in [
        "struk belanja 9/10/2026 yg total lima ratus delapan puluh ribu ada?",
        "nota tanggal 9 Oktober",
        "receipt from 20 October 2026",
        "tgl 9/10/2026 kita beli apa aja?",
        "nota yg totalnya Rp 470.000",
        "bon kemarin ada ga?",
        "struk minggu lalu yg total 580rb",
    ]:
        assert parse_receipt_query(q, now=NOW_UTC).is_pure_structured is True, q

    # Questions naming an item, supplier, tofu ("tahu"), negation, superlative, or quantity -> False
    for q in [
        "nota salmon tanggal 9/10/2026",
        "nota tahu tanggal 9/10/2026",
        "bon Toko Sinar Baru tanggal 2/10/2026",
        "nota gula pasir 10 kg tanggal 2/10/2026",
        "nota paling mahal bulan oktober",
        "nota terakhir bulan oktober",
        "nota sebelum 9/10/2026",
        "nota tanggal 9/10/2026 yang bukan 580rb",
    ]:
        assert parse_receipt_query(q, now=NOW_UTC).is_pure_structured is False, q


# ── Fast-accept safety regressions ───────────────────────────────────────────


@pytest.mark.asyncio
async def test_fast_accept_never_ignores_wrong_date_or_quantity():
    r5 = "Nota pembelian dari PT Dairy Fresh tanggal 2026-10-20.\n30 liter susu segar Rp 540000\nTotal Rp 740000"
    r4 = "Nota pembelian dari Toko Sinar Jaya tanggal 2026-10-16.\n5 kg gula aren Rp 125000\nTotal Rp 581000"
    judge = AsyncMock(return_value=[False])
    with patch("app.services.rag.judge", new=judge):
        # Previously: key_words dropped "15" and "10" (<3 chars), so mentions matched ["dairy", "fresh", "2026"]!
        assert await rag.verify("nota Dairy Fresh 15/10/2026", [r5]) == [False]
        assert judge.await_count == 1
        # Previously: key_words dropped "10" and "kg", so mentions matched ["gula", "aren"]!
        assert await rag.verify("nota gula aren 10 kg", [r4]) == [False]
        assert judge.await_count == 2
        # Short-word false-match guard: "gulai" must never fast-accept "gula", and "es kopi" must not drop "es"!
        r2 = "Nota pembelian dari CV Kopi Nusantara tanggal 2026-10-05.\n5 kg kopi arabica Rp 750000"
        assert await rag.verify("pernah beli gulai?", [r4]) == [False]
        assert judge.await_count == 3
        assert await rag.verify("pernah beli es kopi?", [r2]) == [False]
        assert judge.await_count == 4


# ── Real Postgres hybrid search integration ──────────────────────────────────


@pytest.mark.asyncio
async def test_judge_prompt_includes_parsed_date_amount_hints_and_receipt_annotations():
    r3 = "Nota pembelian dari UD Maju Makmur tanggal 2026-10-09.\n25 kg tepung terigu Rp 300000\n10 kg telur Rp 280000\nTotal Rp 580000"
    mock = AsyncMock(return_value={"answers": [True]})
    with patch("app.ai.gemini.generate_json", new=mock):
        assert await rag.judge("struk belanja 9/10/2026 yg total lima ratus delapan puluh ribu ada?", [r3]) == [True]
    msg = mock.await_args.kwargs["message"]
    assert "2026-10-09" in msg and "Friday, 9 October 2026" in msg
    assert "Rp 580,000" in msg
    assert "Today's date:" in msg
    assert "Receipt 1:" in msg


@pytest.mark.asyncio
async def test_hybrid_search_finds_date_and_amount_receipts_with_zero_false_matches():
    from app.core.db import SessionLocal

    async with SessionLocal() as db_session:
        biz = Business(name="Test Cafe RAG", owner_phone=f"62899{uuid.uuid4().hex[:8]}", timezone="Asia/Jakarta")
        db_session.add(biz)
        await db_session.flush()
        await set_tenant(db_session, biz.id)

        r_oct9 = Receipt(
            business_id=biz.id,
            image_url="test://r3",
            supplier="UD Maju Makmur",
            total_amount=Decimal("580000.00"),
            occurred_at=datetime(2026, 10, 9, 0, 0, tzinfo=timezone.utc),
            # Deliberately NO embedding to prove structured lookup works even if embedding failed!
            embedding=None,
            parsed_data={
                "document_type": "receipt",
                "items": [
                    {"name": "tepung terigu", "unit": "kg", "quantity": 25, "line_total": 300000},
                    {"name": "telur", "unit": "kg", "quantity": 10, "line_total": 280000},
                ],
            },
        )
        r_yest = Receipt(
            business_id=biz.id,
            image_url="test://yest",
            supplier="Toko Supply",
            total_amount=Decimal("684000.00"),
            occurred_at=datetime(2026, 12, 9, 5, 0, tzinfo=timezone.utc),
            embedding=[0.1] * 768,
            parsed_data={
                "document_type": "receipt",
                "items": [{"name": "Gula Aren", "unit": "kg", "quantity": 5, "line_total": 190000}],
            },
        )
        db_session.add_all([r_oct9, r_yest])
        await db_session.flush()

        judge_mock = AsyncMock(return_value=[False])
        embed_mock = AsyncMock(return_value=[0.1] * 768)
        with patch("app.services.rag.judge", new=judge_mock), patch("app.services.rag.embed_text", new=embed_mock):
            # 1. Pure date + Indonesian word total (no item, no supplier, no embedding) -> exact hit, 0 judge calls
            docs = await rag.search_receipts(
                db_session, biz.id, "struk belanja 9/10/2026 yg total lima ratus delapan puluh ribu ada?", now=NOW_UTC
            )
            assert [d.metadata["receipt_id"] for d in docs] == [str(r_oct9.id)]

            # 2. Pure yearless date -> exact hit
            docs = await rag.search_receipts(db_session, biz.id, "nota tanggal 9 Okt", now=NOW_UTC)
            assert [d.metadata["receipt_id"] for d in docs] == [str(r_oct9.id)]

            # 3. Pure shorthand total -> exact hit
            docs = await rag.search_receipts(db_session, biz.id, "bon yg totalnya 580k", now=NOW_UTC)
            assert [d.metadata["receipt_id"] for d in docs] == [str(r_oct9.id)]

            # 4. Relative date ("kemarin") -> finds Dec 9 receipt
            docs = await rag.search_receipts(db_session, biz.id, "nota kemarin ada?", now=NOW_UTC)
            assert [d.metadata["receipt_id"] for d in docs] == [str(r_yest.id)]

            # 5. Unanswerable: right date, wrong total -> 0 false matches
            assert await rag.search_receipts(
                db_session, biz.id, "struk belanja 9/10/2026 yg total 600rb", now=NOW_UTC
            ) == []

            # 6. Unanswerable: wrong date -> 0 false matches
            assert await rag.search_receipts(db_session, biz.id, "nota tanggal 15/10/2026", now=NOW_UTC) == []

            # 7. Unanswerable: wrong total -> 0 false matches
            assert await rag.search_receipts(db_session, biz.id, "nota total Rp 999.000", now=NOW_UTC) == []

            # 8. Unanswerable mixed: real supplier + wrong explicit date -> pruned before judge, 0 false matches
            assert await rag.search_receipts(
                db_session, biz.id, "nota Toko Supply tanggal 15/10/2026", now=NOW_UTC
            ) == []
            assert judge_mock.await_count == 0

            # 9. Mixed: wrong item on real date -> NOT fast-accepted, goes to judge, judge rejects -> 0 false matches
            assert await rag.search_receipts(
                db_session, biz.id, "nota ikan salmon tanggal 9/10/2026", now=NOW_UTC
            ) == []
            assert judge_mock.await_count == 1

            # 10. Mixed: real supplier + matching date + matching total -> hybrid finds unembedded r_oct9 and fast-accepts!
            docs = await rag.search_receipts(
                db_session, biz.id, "bon Maju Makmur tanggal 9 Oktober 2026 total 580rb", now=NOW_UTC
            )
            assert [d.metadata["receipt_id"] for d in docs] == [str(r_oct9.id)]
            assert judge_mock.await_count == 1  # no extra judge call needed

            # 11. Mixed: strict total mismatch -> pruned before judge, 0 false matches, 0 extra judge calls
            assert await rag.search_receipts(
                db_session, biz.id, "bon Toko Supply yg totalnya 900rb", now=NOW_UTC
            ) == []
            assert judge_mock.await_count == 1

            # 12. Mixed: line-item price without strict total cue ("seharga 190rb") -> NOT pruned, sent to judge!
            assert await rag.search_receipts(
                db_session, biz.id, "bon gula aren seharga 190rb", now=NOW_UTC
            ) == []  # judge_mock returns [False], proving it reached the judge rather than being wrongly pruned
            assert judge_mock.await_count == 2

        await db_session.rollback()
