"""Tests for the English demo seed (`python -m app.seed --lang en`).

Verifies that seeding in English creates a clean English cafe (`Sunbrew Cafe`) with
all five nightly alert rules firing in English, zero Indonesian copy leaks, zero
exposed receipt contact phone/wordmark, positive profit growth vs last month, and
all static receipt JPEG assets present on disk.
"""
from __future__ import annotations

from datetime import datetime, timezone
from pathlib import Path
import re

from sqlalchemy import func, select, text

from app.ai.periods import pct_change
from app.metrics import compare_with_previous
from app.models import (
    Alert, Business, Customer, Item, ItemVariant, Order, Promo, Receipt, Staff, Supplier, Voucher,
)
from app.seed import JAK, nota_parsed, seed
from app.seed_data_en import EXPENSES_EN, NOTAS_EN, PRIOR_MONTH_EXPENSES_EN
from tests.test_service_journey import engine, session_factory  # noqa: F401 (fixtures)

ALERT_TYPES = {"anomaly", "margin_drop", "stockout_risk", "supplier_price", "void_rate"}
INDONESIAN_LEAK = re.compile(
    r"\b(hari|naik|turun|tinggal|lebih tinggi|batal|stok|nota|meja|standar|poernama|budi|sari|dewi|ibu diah)\b",
    re.IGNORECASE,
)


def test_en_prior_month_expense_twin_rule():
    this_month = [(day, amount) for _c, _d, amount, day in EXPENSES_EN]
    this_month += [(nota_parsed(n)[1].astimezone(JAK).day, nota_parsed(n)[2]) for n in NOTAS_EN]
    last_month = [(day, amount) for _c, _d, amount, day in PRIOR_MONTH_EXPENSES_EN]
    for day in range(1, 32):
        spent = sum(a for d, a in this_month if d <= day)
        spent_before = sum(a for d, a in last_month if d <= day)
        assert spent <= spent_before, f"day {day}: EN this_month {spent} > prior_month {spent_before}"


def test_en_demo_receipt_photos_exist():
    root = Path(__file__).resolve().parents[2]
    demo_dir = root / "frontend" / "public" / "demo-receipts"
    for nota in NOTAS_EN:
        assert (demo_dir / f"{nota[0]}.jpg").exists(), f"missing {nota[0]}.jpg"
    assert (demo_dir / "demo-receipt-roast-supply-en.jpg").exists()
    assert (root / "docs" / "demo-receipt-roast-supply-en.jpg").exists()


async def test_english_seed_fills_every_surface_without_indonesian_leaks(session_factory):
    phone, name = "628115550099", "Sunbrew Test"
    now = datetime.now(timezone.utc)
    fired = await seed(confirm=True, phone=phone, business_name=name, owner_name="Maya", today=now, language="en")
    async with session_factory() as s:
        bid = (await s.execute(select(Business.id).where(Business.name == name))).scalar_one()
        await s.execute(text("select set_config('app.current_business_id', :b, false)"), {"b": str(bid)})
        try:
            biz = await s.get(Business, bid)
            assert biz is not None
            assert biz.language_preference == "en"
            assert biz.receipt_logo is None
            assert (biz.contact_phone or "") == ""
            assert set(fired) == ALERT_TYPES

            alerts = (await s.execute(select(Alert))).scalars().all()
            assert len(alerts) >= 7
            for a in alerts:
                assert not INDONESIAN_LEAK.search(a.message), f"Indonesian leak in alert: {a.message}"

            items = (await s.execute(select(Item))).scalars().all()
            assert len(items) == 17
            for item in items:
                assert not INDONESIAN_LEAK.search(item.name), f"Indonesian leak in item: {item.name}"
                if item.menu_category:
                    assert not INDONESIAN_LEAK.search(item.menu_category)

            default_variants = (
                await s.execute(select(ItemVariant.name).where(ItemVariant.is_default.is_(True)))
            ).scalars().all()
            assert default_variants and all(v == "Regular" for v in default_variants)

            suppliers = (await s.execute(select(Supplier.name))).scalars().all()
            assert len(suppliers) == 5
            assert all(not INDONESIAN_LEAK.search(n) for n in suppliers)

            staff_names = (await s.execute(select(Staff.name))).scalars().all()
            assert {"Maya", "Hannah", "Daniel", "Rachel", "Kevin"} == set(staff_names)

            promos = (await s.execute(select(Promo.name))).scalars().all()
            assert len(promos) == 4
            assert all(not INDONESIAN_LEAK.search(p) for p in promos)

            open_orders = (await s.execute(select(Order).where(Order.status == "open"))).scalars().all()
            assert len(open_orders) == 2
            assert all((o.table_label or "").startswith("Table ") for o in open_orders)

            receipt_count = int((await s.execute(select(func.count()).select_from(Receipt))).scalar_one())
            assert receipt_count >= 1
            customer_count = int((await s.execute(select(func.count()).select_from(Customer))).scalar_one())
            assert customer_count == 8
            voucher_count = int((await s.execute(select(func.count()).select_from(Voucher))).scalar_one())
            assert voucher_count == 11

            rev = await compare_with_previous(s, biz, "revenue", period="this_month", now=now)
            exp = await compare_with_previous(s, biz, "expense_total", period="this_month", now=now)
            net_change = pct_change(rev.current.value - exp.current.value, rev.previous.value - exp.previous.value)
            assert net_change is not None and net_change >= 0
        finally:
            await s.rollback()
    async with session_factory() as s:
        row = await s.get(Business, bid)
        if row:
            await s.delete(row)
        await s.commit()
