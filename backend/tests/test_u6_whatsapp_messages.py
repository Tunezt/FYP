"""Regression tests for U6 receipt and system WhatsApp message formatting."""
from __future__ import annotations

import contextlib
import uuid
from datetime import datetime, timezone
from decimal import Decimal
from types import SimpleNamespace
from unittest.mock import AsyncMock, patch

from app.api import auth as auth_api
from app.jobs import delivery as delivery_job
from app.jobs import rules as rules_job
from app.models import Alert, Business, Item
from app.services import velocity as velocity_svc
from app.whatsapp import client as wa_client
from app.whatsapp import receipts as wa_receipts
from app.whatsapp.markup import to_whatsapp

D = Decimal


def test_receipt_error_constants_are_bilingual_and_idempotent():
    for const in (wa_receipts.NOT_FOUND, wa_receipts.TOO_MANY):
        assert to_whatsapp(const) == const
        assert "\n\n_" in const
    assert "scan the QR code" in wa_receipts.NOT_FOUND
    assert "try again" in wa_receipts.TOO_MANY


def test_receipt_text_includes_subtotal_promo_name_savings_and_reversal():
    view = SimpleNamespace(
        business_name="Poernama",
        business_address="Jl. Kenanga No. 21",
        business_phone="021-5550",
        business_instagram="@poernama.demo",
        order_type="takeaway",
        table_label=None,
        order_no="036",
        batch_no=0,
        sold_at=datetime(2026, 12, 18, 14, 34, tzinfo=timezone.utc),
        status="completed",
        lines=[
            SimpleNamespace(
                name="Kopi Arabica",
                size=None,
                quantity=D("2.000"),
                unit_price=D("20000"),
                line_total=D("40000"),
                modifiers=[],
                notes="promo: Beli 1 gratis 1",
            )
        ],
        subtotal=D("40000"),
        discount_total=D("0"),
        promo_total=D("20000"),
        promo_names=["Beli 1 gratis 1"],
        voucher_total=D("0"),
        voucher_code=None,
        service_charge=D("0"),
        delivery_fee=D("0"),
        tax_total=D("0"),
        tax_label="PB1",
        tax_rate=D("0.1"),
        tax_inclusive=False,
        rounding=D("100"),
        total=D("20100"),
        payments=[SimpleNamespace(method="cash", amount=D("20100"), reference=None, tendered=None)],
        receipt_footer="WiFi: Poernama-Tamu",
        number="E756F62C",
    )
    text = wa_receipts.receipt_text(view, "https://poernama.app/struk/abc", lang="id")
    assert "Lunas · Bawa pulang · 18 Des 2026, 14.34" in text
    assert "Subtotal: Rp 40.000" in text
    assert "_Beli 1 gratis 1_" in text
    assert "Pembulatan: +Rp 100" in text
    assert "_Hemat Rp 20.000_" in text
    assert "_WiFi: Poernama-Tamu_" in text
    assert "🙏" not in text

    view.status = "refunded"
    view.payments.append(SimpleNamespace(method="cash", amount=D("-20100"), reference="refund:1", tendered=None))
    refunded = wa_receipts.receipt_text(view, None, lang="id")
    assert "> *DIKEMBALIKAN*" in refunded
    assert "Dikembalikan: Tunai Rp 20.100 · Neto Rp 0" in refunded


def test_receipt_lines_add_up_to_subtotal_when_a_line_has_a_discount():
    """Subtotal is gross (unit price x qty); a line discount must show on the
    line, so a guest adding up the lines gets the Subtotal, not Rp 2.200 less."""
    def line(name, qty, unit, total, modifiers=()):
        return SimpleNamespace(name=name, size=None, quantity=D(qty), unit_price=D(unit), line_total=D(total),
                               modifiers=list(modifiers), notes=None)

    oat = SimpleNamespace(name="Oat milk", price_delta=D("5000"))
    view = SimpleNamespace(
        business_name="Sunbrew Cafe", business_address=None, business_phone=None, business_instagram=None,
        order_type="takeaway", table_label=None, order_no="047", batch_no=0,
        sold_at=datetime(2026, 12, 18, 7, 52, tzinfo=timezone.utc), status="completed",
        lines=[
            line("Americano Large", "1.000", "22000", "19800"),       # Rp 2.200 line discount
            line("Croissant", "2.000", "20000", "40000"),             # no discount
            line("Latte", "1.000", "27000", "27000", [oat]),         # all-in price, no discount
        ],
        subtotal=D("89000"), discount_total=D("2200"), promo_total=D("0"), promo_names=[],
        voucher_total=D("0"), voucher_code=None, service_charge=D("0"), delivery_fee=D("0"),
        tax_total=D("0"), tax_label=None, tax_rate=D("0"), tax_inclusive=False, rounding=D("0"),
        total=D("86800"),
        payments=[SimpleNamespace(method="cash", amount=D("86800"), reference=None, tendered=None)],
        receipt_footer=None, number="A1B2C3D4",
    )
    for lang, gross_line, disc, latte in (
        ("en", "1× Americano Large — Rp 22,000", "_discount -Rp 2,200_", "1× Latte — Rp 27,000"),
        ("id", "1× Americano Large — Rp 22.000", "_diskon -Rp 2.200_", "1× Latte — Rp 27.000"),
    ):
        text = wa_receipts.receipt_text(view, None, lang=lang)
        assert gross_line in text
        assert disc in text
        assert latte in text                   # a paid modifier is not mistaken for a discount
        assert text.count("discount -" if lang == "en" else "diskon -") == 1
        # every line amount adds up to the Subtotal printed below them
        amounts = [int(l.rsplit("Rp ", 1)[1].replace(",", "").replace(".", ""))
                   for l in text.splitlines() if "× " in l and " — Rp " in l]
        assert sum(amounts) == 89000
        assert ("Subtotal: Rp 89,000" if lang == "en" else "Subtotal: Rp 89.000") in text

    view.lines = [line("Croissant", "2.000", "20000", "40000")]
    plain = wa_receipts.receipt_text(view, None, lang="id")
    assert "2× Croissant — Rp 40.000" in plain
    assert "_2 × Rp 20.000_" in plain


def test_single_alert_strips_trailing_period_to_avoid_double_dot():
    out_id = wa_client._alert_text("id", "margin turun", "Poernama", "Cek harga bahan.")
    assert ".." not in out_id
    assert out_id.endswith("Cek harga bahan. Balas pesan ini untuk detail.")

    out_en = wa_client._alert_text("en", "margin drop", "Sunbrew", "Review costs.")
    assert ".." not in out_en
    assert out_en.endswith("Review costs. Reply to this message for details.")


def test_locale_decimal_helpers_strip_trailing_zeros():
    assert velocity_svc._fmt_num(D("4.000"), "id") == "4"
    assert velocity_svc._fmt_num(D("2.000"), "id") == "2"
    assert velocity_svc._fmt_num(D("2.571"), "id") == "2,6"
    assert velocity_svc._fmt_num(D("2.571"), "en") == "2.6"
    assert rules_job._num(Decimal("14.8"), "id") == "14,8"
    assert rules_job._num(20.0, "id") == "20"
    assert rules_job._num(4.7, "en") == "4.7"
    # a non-zero value below 1 never reads as 0 (2 significant digits, ID comma kept)
    assert rules_job._num(D("0.03"), "id") == "0,03"
    assert rules_job._num(D("0.034"), "en") == "0.034"
    assert velocity_svc._fmt_num(D("0.04"), "id") == "0,04"
    assert velocity_svc._fmt_num(D("0.456"), "id") == "0,46"
    assert velocity_svc._fmt_num(D("0"), "id") == "0"
    assert rules_job._num(D("1.04"), "id") == "1"


def test_backup_alert_states_what_is_at_risk_and_the_action():
    from app.jobs.backup import BackupResult, alert_message

    started = datetime(2026, 12, 18, 19, 0, tzinfo=timezone.utc)
    for lang, risk, act in (
        ("id", "kalau server rusak, data sejak 18/12 02:00 bisa hilang", "Segera hubungi teknisi."),
        ("en", "if the server fails, data since 18/12 02:00 could be lost", "Please contact support now."),
    ):
        biz = Business(name="Poernama", owner_phone="628120001111", timezone="Asia/Jakarta", language_preference=lang)
        result = BackupResult(ok=False, started_at=started, finished_at=started,
                              last_success_before="2026-12-17T19:00:00+00:00")
        msg = alert_message(result, biz)
        assert risk in msg and act in msg and ".." not in msg


async def test_low_stock_alert_message_is_clean_and_actionable():
    for lang, expected_sub in (("id", "4 liter, pakai 2/hari"), ("en", "4 liter on hand, 2/day")):
        biz = Business(id=uuid.uuid4(), name="Test", owner_phone="6281999", language_preference=lang)
        item = Item(id=uuid.uuid4(), business_id=biz.id, name="Milk", unit="liter", current_stock=D("4.000"))
        reading = velocity_svc.VelocityReading(
            item_id=item.id,
            item_name=item.name,
            unit=item.unit,
            current_stock=D("4.000"),
            average_daily_usage=D("2.000"),
            days_remaining=D("2.0"),
        )

        class _Sess:
            async def get(self, model, _pk):
                return item if model is Item else biz

            async def execute(self, _stmt):
                return SimpleNamespace(first=lambda: None)

            def add(self, _obj):
                pass

            async def flush(self):
                pass

        with (
            patch.object(velocity_svc, "compute_item_velocity", AsyncMock(return_value=reading)),
            patch("app.services.catalog.made_to_order_item_ids", AsyncMock(return_value=set())),
        ):
            alert = await velocity_svc.check_low_stock_for_item(_Sess(), biz.id, item.id)
        assert alert is not None
        assert expected_sub in alert.message
        assert "4.000" not in alert.message and "2.000" not in alert.message
        assert ("Siapkan pesanan ulang" if lang == "id" else "Plan a reorder") in alert.message


async def test_delivery_labels_expense_anomaly_distinctly():
    for lang, expected_kind in (("id", "anomali pengeluaran"), ("en", "expense anomaly")):
        biz = Business(id=uuid.uuid4(), name="Test", owner_phone="6281999888777", language_preference=lang)
        alert = Alert(business_id=biz.id, type="anomaly", metric="daily_expenses", severity="high", message="Spike", is_sent=False)

        class _Sess:
            async def execute(self, _stmt):
                return SimpleNamespace(scalars=lambda: SimpleNamespace(all=lambda: [alert]))

        with patch.object(delivery_job, "send_template", AsyncMock()) as send_tpl:
            count = await delivery_job.deliver_unsent(_Sess(), biz)
        assert count == 1
        assert send_tpl.await_args.args[2][0] == expected_kind


async def test_request_otp_passes_english_language_only_for_en_business():
    for lang, expected_kwargs in (("en", {"language": "en"}), ("id", {})):
        biz_id = uuid.uuid4()

        class _Sess:
            async def get(self, _model, _pk):
                return None

            def add(self, _obj):
                pass

            async def execute(self, _stmt):
                return SimpleNamespace(first=lambda: (biz_id, lang))

        @contextlib.asynccontextmanager
        async def _plain():
            yield _Sess()

        with (
            patch.object(auth_api, "plain_session", _plain),
            patch.object(auth_api, "generate_otp", return_value="482913"),
            patch.object(auth_api.otp_fallback, "log_code", return_value=False),
            patch.object(auth_api, "send_otp_template", AsyncMock()) as send_otp,
        ):
            res = await auth_api.request_otp(auth_api.PhoneIn(phone="6281900001234"))
        assert res["sent"] is True and res["registered"] is True
        assert send_otp.await_args.args == ("6281900001234", "482913")
        assert send_otp.await_args.kwargs == expected_kwargs
