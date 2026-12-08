"""English mode regression suite: every backend surface honours
`businesses.language_preference == 'en'` with English copy and comma-thousands
Rupiah ('Rp 25,000'), while keeping Indonesian ('id') unchanged as the default.
"""
from __future__ import annotations

import os
import uuid
from datetime import datetime, timedelta, timezone
from decimal import Decimal
from types import SimpleNamespace
from unittest.mock import AsyncMock, patch
from zoneinfo import ZoneInfo

import httpx
import pytest
from sqlalchemy import select, text
from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker, create_async_engine

from app.ai.composer import _language_rule
from app.ai.gemini import QuotaExhausted
from app.ai.periods import period_range, previous_range
from app.core.security import create_token, hash_pin
from app.jobs.delivery import deliver_unsent
from app.jobs.rules import (
    rule_margin_drop,
    rule_stockout_risk,
    rule_supplier_price,
    rule_takings_anomaly,
    rule_void_rate,
    run_rules,
)
from app.jobs.summary import build_summary, rp as summary_rp
from app.main import app
from app.models import Business, Item, ItemVariant, Order, PrintJob, Receipt, Staff
from app.services.business_profile import apply_tax_placeholder, tax_line_label
from app.services.catalog import ensure_default_variant
from app.services.invoice_draft import draft_summary
from app.services.menu_draft import menu_draft_summary
from app.services.orders import OrderLineSpec, PaymentSpec, create_order, void_order
from app.services.pricing import ensure_pricing_settings
from app.services.printing import device_document, render_nota, render_receipt, render_ticket, reprint
from app.services.receipt_delivery import choose_receipt
from app.services.receipts import duplicate_warning, summarize_parse
from app.services.receiving import GrLineSpec, receive_goods
from app.services.stock import open_item_stock
from app.services.suppliers import create_supplier
from app.whatsapp.client import _alert_text
from app.whatsapp.markup import to_whatsapp
from app.whatsapp.processor import _confirmation_prompt, _draft_prompt, quota_reply, stock_import_reply
from app.whatsapp.receipts import receipt_code_in, receipt_text
from tests.conftest import on_day, seed_books

DB_URL = os.getenv("INTEGRATION_DATABASE_URL")
D = Decimal
WIB = ZoneInfo("Asia/Jakarta")

_INDO_LEAKS = (
    "hari ini", "kemarin", "minggu lalu", "bulan ini", "terlaris", "penjualan",
    "pengeluaran", "peringatan", "pembatalan", "pesanan", "tambahan", "terima kasih",
    "diterima", "kembali", "makan di sini", "bawa pulang", "balas *ya*", "nota belanja",
    "belum dibayar", "cetak ulang", "terlambat", "margin kotor", "stok habis",
)


def _assert_no_indonesian(text_: str) -> None:
    low = text_.lower()
    found = [w for w in _INDO_LEAKS if w in low]
    assert not found, f"Indonesian leak(s) {found} in:\n{text_}"


# ── Pure unit tests (no DB) ──────────────────────────────────────────────────


def test_whatsapp_markup_rupiah_by_language():
    assert to_whatsapp("**Total:** Rp 1.250.000", lang="en") == "*Total:* Rp 1,250,000"
    assert to_whatsapp("Rp 25000", lang="en") == "Rp 25,000"
    assert to_whatsapp("Rp 12.500,50", lang="en") == "Rp 12,500.50"
    assert to_whatsapp("Rp 25,000", lang="en") == "Rp 25,000"
    # Indonesian default stays dot thousands
    assert to_whatsapp("Rp 25,000") == "Rp 25.000"
    assert to_whatsapp("Rp 1250000") == "Rp 1.250.000"


def test_composer_language_rule_en_default():
    rule = _language_rule("ok", "en")
    assert "ENGLISH" in rule and "Rp 1,250,000" in rule
    assert "Default language: id" in _language_rule("ok", "id")


def test_period_labels_en_and_id():
    _, _, label_en = period_range("this_month", "Asia/Jakarta", lang="en")
    _, _, prev_en = previous_range("this_month", "Asia/Jakarta", lang="en")
    assert label_en == "this month" and prev_en == "same period last month"
    _, _, label_id = period_range("this_month", "Asia/Jakarta", lang="id")
    _, _, prev_id = previous_range("this_month", "Asia/Jakarta", lang="id")
    assert label_id == "bulan ini" and prev_id == "periode sama bulan lalu"


def test_tax_line_label_en_and_id():
    assert tax_line_label("PB1", D("0.10"), True, lang="en") == "PB1 10% (incl.)"
    assert tax_line_label("Pajak", D("0.10"), False, lang="en") == "Tax 10%"
    assert tax_line_label("PB1", D("0.10"), True, lang="id") == "PB1 10% (termasuk)"


def test_whatsapp_receipt_code_accepts_struk_and_receipt():
    assert receipt_code_in("RECEIPT 8b6a1a66-g8wb8u8nuw") == "8b6a1a66-g8wb8u8nuw"
    assert receipt_code_in("STRUK 8b6a1a66-g8wb8u8nuw") == "8b6a1a66-g8wb8u8nuw"


def test_receipt_readback_and_drafts_in_english():
    draft = {
        "kind": "goods_receipt_draft",
        "supplier_text": "Roast Supply Co",
        "supplier_id": None,
        "supplier_name": "Roast Supply Co",
        "date": "2026-11-20",
        "total_amount": "684000",
        "matched": [
            {"name_read": "Palm Sugar", "item_name": "Palm Sugar", "quantity": "5", "unit_read": "kg", "item_unit": "kg", "line_total": "190000"},
            {"name_read": "Arabica Beans", "item_name": "Arabica Beans", "quantity": "2", "unit_read": "kg", "item_unit": "kg", "line_total": "290000"},
        ],
        "questions": [],
        "confidence": "high",
        "ambiguities": [],
    }
    en_prompt = _draft_prompt(draft, lang="en")
    assert "Rp 684,000" in en_prompt and "Reply *YES*" in en_prompt and "Roast Supply Co" in en_prompt
    _assert_no_indonesian(en_prompt)

    id_prompt = _draft_prompt(draft, lang="id")
    assert "Rp 684.000" in id_prompt and "Balas *YA*" in id_prompt

    parsed = {
        "document_type": "stock_ledger",
        "items": [{"name": "Palm Sugar", "quantity": 5, "unit": "kg", "line_total": 190000}],
        "supplier": "Roast Supply Co",
        "total_amount": 190000,
    }
    assert "Rp 190,000" in summarize_parse(parsed, lang="en")
    conf_en = _confirmation_prompt(parsed, new_items=["Oat Milk"], lang="en")
    assert "YES ALL" in conf_en and "Not in your item list yet" in conf_en
    _assert_no_indonesian(conf_en)

    dup = SimpleNamespace(
        supplier="Roast Supply Co",
        occurred_at=datetime(2026, 11, 20, 4, 0, tzinfo=timezone.utc),
        total_amount=D("684000"),
    )
    warn_en = duplicate_warning(dup, lang="en")
    assert "Rp 684,000" in warn_en and "Reply *YES*" in warn_en
    _assert_no_indonesian(warn_en)

    menu_draft = {
        "new_products": [{"name": "Cold Brew", "variants": [{"name": "Regular", "price": "26000", "price_written": True}]}],
        "existing": [{"name": "Americano"}],
        "questions": [],
        "unit": "serving",
        "ambiguities": [],
    }
    ms_en = menu_draft_summary(menu_draft, lang="en")
    assert "Rp 26,000" in ms_en and "Reply *YES*" in ms_en
    _assert_no_indonesian(ms_en)

    q_en = quota_reply(QuotaExhausted(daily=True, resets_at=datetime(2026, 11, 20, 8, 0, tzinfo=timezone.utc)), lang="en")
    _assert_no_indonesian(q_en)
    imp_en = stock_import_reply({"items_created": ["A"], "items_updated": ["B", "C"]}, [], lang="en")
    assert "2 items updated" in imp_en
    _assert_no_indonesian(imp_en)


def test_english_alert_list_formatting():
    text_en = _alert_text(
        "en",
        "sales anomaly & stockout risk",
        "Sunbrew Cafe",
        "Sales on Monday 7 Dec Rp 1,413,000 — well above normal (30-day avg Rp 420,000)\n"
        "Butter Croissant: runs out in ~2.5 days, next delivery is usually in 7 days (8 pcs @ 3.2/day). Reorder now.\n"
        "(+2 more alerts)",
    )
    assert text_en.startswith("⚠️ *4 alerts for Sunbrew Cafe*")
    assert "*Rp 1,413,000*" in text_en and "*~2.5 days*" in text_en
    assert "Reply to this message for details." in text_en
    _assert_no_indonesian(text_en)


def test_summary_rp_en_and_id():
    assert summary_rp(D("1447000"), lang="en") == "Rp 1,447,000"
    assert summary_rp(D("1447000"), lang="id") == "Rp 1.447.000"


# ── DB-integrated tests (English business end-to-end) ────────────────────────


@pytest.fixture
async def engine():
    if not DB_URL:
        pytest.fail("INTEGRATION_DATABASE_URL unset — local Postgres is not configured")
    eng = create_async_engine(DB_URL, connect_args={"statement_cache_size": 0})
    yield eng
    await eng.dispose()


@pytest.fixture
def session_factory(engine):
    return async_sessionmaker(engine, class_=AsyncSession, expire_on_commit=False)


@pytest.fixture
async def client():
    from app.core.db import engine as app_engine

    async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url="http://test") as c:
        yield c
    await app_engine.dispose()


async def _set_tenant(session, bid):
    await session.execute(text("select set_config('app.current_business_id', :b, true)"), {"b": str(bid)})


@pytest.fixture
async def en_cafe(session_factory):
    async with session_factory() as s:
        biz = Business(
            name="Sunbrew Cafe",
            owner_phone=f"62971{uuid.uuid4().hex[:9]}",
            language_preference="en",
            receipt_mode="ask",
        )
        biz.address = "18 Oak Street, Central District"
        biz.contact_phone = "021-5550-0190"
        biz.instagram = "@sunbrew.cafe"
        biz.receipt_footer = "Free WiFi: Sunbrew-Guest"
        s.add(biz)
        await s.commit()
        bid = biz.id
    async with session_factory() as s:
        await _set_tenant(s, bid)
        await seed_books(s, bid)
        apply_tax_placeholder(await ensure_pricing_settings(s, bid))
        owner = Staff(business_id=bid, name="Maya", role="owner", pin_hash=hash_pin("1234"))
        hannah = Staff(business_id=bid, name="Hannah", pin_hash=hash_pin("2345"))
        daniel = Staff(business_id=bid, name="Daniel", pin_hash=hash_pin("3456"))
        latte = Item(business_id=bid, name="Iced Latte", unit="cup", current_stock=D(800), cost_price=D(8000), sell_price=D(25000), prep_station="bar")
        toast = Item(business_id=bid, name="Brioche Toast", unit="pcs", current_stock=D(500), cost_price=D(6000), sell_price=D(18000), prep_station="kitchen")
        s.add_all([owner, hannah, daniel, latte, toast])
        await s.flush()
        for it in (latte, toast):
            await open_item_stock(s, it, unit_cost=it.cost_price)
            await ensure_default_variant(s, it)
        await s.commit()
        ids = {
            "bid": bid,
            "owner": owner.id,
            "hannah": hannah.id,
            "daniel": daniel.id,
            "latte": latte.id,
            "toast": toast.id,
            "pairing": create_token(business_id=str(bid), scope="pos-pairing", generation=1),
            "menu_token": create_token(business_id=str(bid), scope="menu", generation=1),
            "owner_hdr": {"Authorization": f"Bearer {create_token(business_id=str(bid), scope='owner', staff_id=str(owner.id))}"},
            "pos_hdr": {"Authorization": f"Bearer {create_token(business_id=str(bid), scope='pos', staff_id=str(hannah.id))}"},
        }
    yield ids
    async with session_factory() as s:
        row = await s.get(Business, bid)
        if row:
            await s.delete(row)
        await s.commit()


async def test_english_printouts_digital_and_whatsapp_receipts(client, session_factory, en_cafe):
    c = en_cafe
    sale = await client.post("/pos/orders", headers=c["pos_hdr"], json={
        "order_type": "dine_in",
        "table_label": "Table 5",
        "lines": [
            {"item_id": str(c["latte"]), "quantity": 2},
            {"item_id": str(c["toast"]), "quantity": 1},
        ],
        "payments": [{"method": "cash", "amount": 74800, "tendered": 100000}],  # (50k+18k) + 10% PB1 = 74,800
    })
    assert sale.status_code == 201, sale.text
    order_id = uuid.UUID(sale.json()["id"])

    # API surfaces expose language_preference == 'en'
    assert (await client.get(f"/pos/business/{c['pairing']}")).json()["language_preference"] == "en"
    assert (await client.get("/pos/config", headers=c["pos_hdr"])).json()["language_preference"] == "en"
    assert (await client.get(f"/menu/{c['menu_token']}")).json()["language_preference"] == "en"
    ov = (await client.get("/api/overview", headers=c["owner_hdr"])).json()
    assert "yesterday" in ov["today_compare_label"] and "last month" in ov["month_compare_label"]

    async with session_factory() as s:
        await _set_tenant(s, c["bid"])
        order = await s.get(Order, order_id)
        choice = await choose_receipt(s, order, "qr", staff_id=c["hannah"])
        code = choice["receipt_code"]

        # Thermal receipt + kitchen ticket + nota + reprint + late document
        receipt_doc = await render_receipt(s, order)
        receipt_flat = "\n".join(str(b) for b in receipt_doc["blocks"])
        assert "TABLE 5" in receipt_flat and "Date" in receipt_flat and "Cashier" in receipt_flat
        assert "Rp 74,800" in receipt_flat and "Received" in receipt_flat and "Change" in receipt_flat
        assert "Thank you!" in receipt_flat
        _assert_no_indonesian(receipt_flat)

        kitchen_doc = await render_ticket(s, order, "kitchen")
        kitchen_flat = "\n".join(str(b) for b in kitchen_doc["blocks"])
        assert "KITCHEN" in kitchen_flat and "Dine in" in kitchen_flat
        _assert_no_indonesian(kitchen_flat)

        nota_doc = await render_nota(
            s, order,
            [{"item_name": "Iced Latte", "quantity": "2", "unit_price": "25000", "line_total": "50000", "modifier_names": [], "modifier_prices": []}],
            batch=1, when=datetime(2026, 12, 7, 14, 30, tzinfo=WIB), staff_name="Hannah",
        )
        nota_flat = "\n".join(str(b) for b in nota_doc["blocks"])
        assert "ADD-ON" in nota_flat and "RUNNING TOTAL" in nota_flat and "UNPAID" in nota_flat
        _assert_no_indonesian(nota_flat)

        # Reprint & late markers
        job = PrintJob(business_id=c["bid"], order_id=order.id, printer="front", kind="receipt", copy="original",
                       dedupe_key=f"{order.id}:test-receipt", document=receipt_doc, status="pending",
                       created_at=datetime.now(timezone.utc) - timedelta(minutes=20),
                       released_at=datetime.now(timezone.utc), released_by=c["hannah"])
        s.add(job)
        await s.flush()
        late_flat = "\n".join(str(b) for b in (await device_document(s, job))["blocks"])
        assert "LATE" in late_flat and "Created" in late_flat
        _assert_no_indonesian(late_flat)

        rep_job = await reprint(s, job_id=job.id, staff_id=c["hannah"])
        rep_flat = "\n".join(str(b) for b in rep_job.document["blocks"])
        assert "REPRINT" in rep_flat and "Reprint #1" in rep_flat
        _assert_no_indonesian(rep_flat)
        await s.commit()

    # Public digital receipt exposes language_preference == 'en'
    pub = await client.get(f"/public/struk/{code}")
    assert pub.status_code == 200 and pub.json()["language_preference"] == "en"

    # WhatsApp STRUK / RECEIPT reply is pure English
    from app.api.pos import receipt_view

    async with session_factory() as s:
        await _set_tenant(s, c["bid"])
        view = await receipt_view(s, c["bid"], order_id)
    wa_text = receipt_text(view, f"http://localhost:3005/struk/{code}", lang="en")
    assert "*TABLE 5 · ORDER" in wa_text and "*Total: Rp 74,800*" in wa_text
    assert "Cash Rp 74,800 · received Rp 100,000 · change Rp 25,200" in wa_text
    assert "Full receipt:" in wa_text and "Thank you for visiting!" in wa_text
    _assert_no_indonesian(wa_text)


async def test_english_nightly_rules_delivery_and_summary(session_factory, en_cafe):
    c = en_cafe
    async with session_factory() as s:
        await _set_tenant(s, c["bid"])
        for day in range(40, -1, -1):
            when = on_day(day, 6 if day else 1)
            qty = D(2) if day % 2 == 0 else D(3)
            for staff_id in (c["hannah"], c["daniel"]):
                await create_order(
                    s, business_id=c["bid"], staff_id=staff_id,
                    lines=[OrderLineSpec(item_id=c["latte"], quantity=qty), OrderLineSpec(item_id=c["toast"], quantity=D(1))],
                    payments=[PaymentSpec(method="cash", amount=(D(25000) * qty + D(18000)) * D("1.10"))],
                    sold_at=when,
                )
        # Trigger supplier price jump & stockout risk & margin drop & void rate & anomaly
        sup = await create_supplier(s, c["bid"], name="Roast Supply Co")
        await receive_goods(s, c["bid"], supplier_id=sup.id, lines=[GrLineSpec(item_id=c["toast"], quantity=D(20), unit_cost=D(6000))],
                            received_at=on_day(10), received_by=c["owner"])
        await receive_goods(s, c["bid"], supplier_id=sup.id, lines=[GrLineSpec(item_id=c["toast"], quantity=D(20), unit_cost=D(7500))],
                            received_at=on_day(0, 2), received_by=c["owner"])
        toast = await s.get(Item, c["toast"])
        toast.current_stock = D(4)
        latte = await s.get(Item, c["latte"])
        latte.cost_price = D(21000)
        for v in (await s.execute(select(ItemVariant).where(ItemVariant.item_id == c["latte"]))).scalars():
            v.cost_price = D(21000)
        await s.flush()
        for day in range(6, -1, -1):
            await create_order(
                s, business_id=c["bid"], staff_id=c["hannah"],
                lines=[OrderLineSpec(item_id=c["latte"], quantity=D(6))],
                payments=[PaymentSpec(method="cash", amount=D(165000))],
                sold_at=on_day(day, 5 if day else 0.5),
            )
        # Spike today
        for _ in range(15):
            await create_order(
                s, business_id=c["bid"], staff_id=c["hannah"],
                lines=[OrderLineSpec(item_id=c["latte"], quantity=D(5))],
                payments=[PaymentSpec(method="cash", amount=D(137500))],
                sold_at=on_day(0, 0.3),
            )
        biz = await s.get(Business, c["bid"])
        today_start, _, _ = period_range("today", biz.timezone)
        daniel_orders = (await s.execute(
            select(Order.id).where(Order.staff_id == c["daniel"], Order.sold_at < today_start).order_by(Order.sold_at.desc()).limit(8)
        )).scalars().all()
        for oid in daniel_orders:
            await void_order(s, business_id=c["bid"], order_id=oid, staff_id=c["daniel"], manager_pin="1234")
        await s.commit()

    async with session_factory() as s:
        await _set_tenant(s, c["bid"])
        biz = await s.get(Business, c["bid"])
        alerts = await run_rules(s, biz)
        assert {a.type for a in alerts} == {"margin_drop", "stockout_risk", "void_rate", "supplier_price", "anomaly"}
        for a in alerts:
            _assert_no_indonesian(a.message)
        assert any("7-day gross margin" in a.message for a in alerts)
        assert any("runs out in ~" in a.message for a in alerts)
        assert any("voided" in a.message for a in alerts)
        assert any("price from Roast Supply Co up" in a.message for a in alerts)
        assert any("well above normal" in a.message for a in alerts)

        with patch("app.jobs.delivery.send_template", new=AsyncMock()) as send_tpl:
            sent_n = await deliver_unsent(s, biz)
        assert sent_n == 5
        params = send_tpl.await_args.args[2]
        assert send_tpl.await_args.kwargs["language"] == "en"
        _assert_no_indonesian(params[0])
        _assert_no_indonesian(params[2])

        summary = await build_summary(s, biz)
        assert summary is not None and "Daily summary" in summary and "Best sellers:" in summary
        assert "Rp " in summary and "," in summary
        _assert_no_indonesian(summary)
        await s.commit()
