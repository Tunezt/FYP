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


def test_en_stock_and_catalog_templates_parse_and_validate_cleanly():
    import io
    import pandas as pd
    from app.services.catalog_import import Existing, parse_catalog_workbook, validate_catalog_workbook
    from app.services.stock_import import parse_stock_template

    # Stock template headers emitted for EN businesses must parse cleanly with min stock preserved.
    stock_df = pd.DataFrame(
        {
            "Item Name": ["Arabica Beans", "Palm Sugar"],
            "Quantity": [8, 5],
            "Unit": ["kg", "kg"],
            "Cost Price": [145000, 38000],
            "Sell Price": [0, 0],
            "Min Stock": [3, 2],
        }
    )
    buf = io.BytesIO()
    with pd.ExcelWriter(buf, engine="openpyxl") as xw:
        stock_df.to_excel(xw, index=False, sheet_name="Stock")
    rows, warnings = parse_stock_template(buf.getvalue())
    assert not warnings
    assert len(rows) == 2
    assert rows[0]["name"] == "Arabica Beans"
    assert rows[0]["reorder_threshold"] == 3

    # EN multi-sheet catalog template with Regular default variant validates cleanly with 0 errors.
    sheets = {
        "Items": pd.DataFrame({
            "Item Name": ["Iced Latte", "Arabica Beans", "Fresh UHT Milk"],
            "Quantity": [0, 8, 24], "Unit": ["cup", "kg", "liter"],
            "Cost Price": [8000, 145000, 17000], "Sell Price": [28000, 0, 0], "Min Stock": [0, 3, 10],
        }),
        "Variants": pd.DataFrame({
            "Item Name": ["Iced Latte"], "Variant": ["Large"], "Sell Price": [34000], "Cost Price": [10500],
            "SKU": [""], "Default": ["no"],
        }),
        "Modifiers": pd.DataFrame({
            "Item Name": ["Iced Latte"] * 2, "Option Group": ["Sugar", "Sugar"],
            "Type": ["single", "single"], "Required": ["yes", "yes"],
            "Option": ["Regular", "Less sugar"], "Extra Price": [0, 0], "Default": ["yes", ""],
        }),
        "Units": pd.DataFrame({"Code": ["sack"], "Name": ["25 kg sack"]}),
        "Conversions": pd.DataFrame({"From": ["sack"], "To": ["kg"], "Factor": [25]}),
        "Recipes": pd.DataFrame({
            "Item Name": ["Iced Latte", "Iced Latte"],
            "Variant": ["Regular", "Large"],
            "Ingredient": ["Arabica Beans", "Fresh UHT Milk"],
            "Quantity": [18, 180], "Unit": ["g", "ml"],
        }),
    }
    cbuf = io.BytesIO()
    with pd.ExcelWriter(cbuf, engine="openpyxl") as xw:
        for sname, sdf in sheets.items():
            sdf.to_excel(xw, index=False, sheet_name=sname)
    wb = parse_catalog_workbook(cbuf.getvalue())
    errors = validate_catalog_workbook(wb, Existing(items={}, variants=set(), uoms={}, groups=set()), lang="en")
    assert errors == []


def test_en_vision_backup_and_demo_phone_guards():
    from app.ai.vision import normalize_parse
    from app.core.config import DEMO_OWNER_PHONE, DEMO_OWNER_PHONE_EN, DEMO_OWNER_PHONES
    from app.jobs.backup import BackupResult, alert_message
    from app.seed_data_en import DEMO_OWNER_PHONE_EN as SEED_EN_PHONE

    assert DEMO_OWNER_PHONE in DEMO_OWNER_PHONES
    assert DEMO_OWNER_PHONE_EN == SEED_EN_PHONE
    assert DEMO_OWNER_PHONE_EN in DEMO_OWNER_PHONES

    bad_parse = {
        "document_type": "receipt",
        "items": [{"name": "Arabica Beans", "quantity": 2, "unit": "kg", "unit_price": 100000, "line_total": 180000}],
        "total_amount": 200000,
    }
    en_out = normalize_parse(dict(bad_parse, items=[dict(bad_parse["items"][0])]), lang="en")
    assert any("does not match line total" in a for a in en_out["ambiguities"])
    assert any("Sum of lines" in a for a in en_out["ambiguities"])
    id_out = normalize_parse(dict(bad_parse, items=[dict(bad_parse["items"][0])]), lang="id")
    assert any("tidak sama dengan total baris" in a for a in id_out["ambiguities"])

    res = BackupResult(
        ok=False,
        started_at=datetime(2026, 12, 7, 19, 0, tzinfo=timezone.utc),
        finished_at=datetime(2026, 12, 7, 19, 1, tzinfo=timezone.utc),
        error="disk full",
        last_success_before=None,
    )
    en_biz = Business(name="Sunbrew Cafe", owner_phone=DEMO_OWNER_PHONE_EN, language_preference="en")
    id_biz = Business(name="Poernama", owner_phone=DEMO_OWNER_PHONE, language_preference="id")
    en_msg = alert_message(res, en_biz)
    id_msg = alert_message(res, id_biz)
    assert "Automatic database backup FAILED" in en_msg
    assert "Backup otomatis database GAGAL" in id_msg


def test_en_negative_rupiah_and_unknown_sheet_warning():
    import io
    import pandas as pd
    from app.jobs.summary import rp as summary_rp
    from app.services.catalog_import import parse_catalog_workbook
    from app.services.printing import _rp as print_rp
    from app.whatsapp.receipts import _rp as receipt_rp

    assert summary_rp(-150000, "en") == "-Rp 150,000"
    assert summary_rp(-150000, "id") == "-Rp 150.000"
    assert print_rp(-200, "en") == "-Rp 200"
    assert print_rp(-200, "id") == "-Rp 200"
    assert receipt_rp(-200, "en") == "-Rp 200"
    assert receipt_rp(-200, "id") == "-Rp 200"

    buf = io.BytesIO()
    with pd.ExcelWriter(buf, engine="openpyxl") as xw:
        pd.DataFrame({"Item Name": ["Latte"], "Quantity": [10]}).to_excel(xw, index=False, sheet_name="Items")
        pd.DataFrame({"Notes": ["hello"]}).to_excel(xw, index=False, sheet_name="ExtraNotes")
    wb_en = parse_catalog_workbook(buf.getvalue(), lang="en")
    assert any("skipped (unrecognized sheet name)" in w for w in wb_en.warnings)
    wb_id = parse_catalog_workbook(buf.getvalue(), lang="id")
    assert any("diabaikan (nama tidak dikenali)" in w for w in wb_id.warnings)

    from app.jobs.rules import _rp as rules_rp
    from app.services.bills import table_key

    assert table_key("Table 3") == "3"
    assert table_key("table: 12") == "12"
    assert table_key("Meja 3") == "3"
    assert rules_rp(-50000, "en") == "-Rp 50,000"
    assert rules_rp(-50000, "id") == "-Rp 50.000"

    from types import SimpleNamespace
    from app.whatsapp.receipts import receipt_text

    dummy_view = SimpleNamespace(
        business_name="Poernama", business_address="", business_phone="", business_instagram="",
        order_type="dine_in", table_label="Meja 7", order_no="042", batch_no=None,
        sold_at=datetime(2026, 12, 7, 10, 0, tzinfo=timezone.utc), timezone="Asia/Jakarta",
        cashier="Sari", customer_name=None, status="completed", lines=[],
        subtotal=0, discount_total=0, promo_total=0, voucher_total=0,
        service_charge=0, delivery_fee=0, tax_total=0, tax_label="PB1", tax_rate=0, tax_inclusive=False,
        rounding=0, total=0, payments=[], points_earned=0, points_redeemed=0,
        receipt_footer="", number="0042",
    )
    id_receipt = receipt_text(dummy_view, None, lang="id")
    assert "*MEJA 7 · PESANAN 042*" in id_receipt
    assert "MEJA MEJA" not in id_receipt
    en_receipt = receipt_text(dummy_view, None, lang="en")
    assert "*TABLE 7 · ORDER 042*" in en_receipt
