"""Small words and numbers that made the owner stop and think (siap-kata): whole rupiah on WhatsApp, "telur jangan"
right after the eggs were booked, a wrong PIN, what is alike on a nota, and the first days of a café.

Whole road where there is one: gateway webhook to database, or the API the page asks."""
import re
from datetime import datetime, timedelta, timezone
from decimal import Decimal
from types import SimpleNamespace
from unittest.mock import AsyncMock, patch

import pytest
from sqlalchemy import select, update

from app.ai.composer import compose_reply
from app.ai.reply_format import build_reply_spec, fmt_rp, whole_rp
from app.models import Business, Order
from app.services.invoice_draft import match_item
from tests.test_reversal_screen import _auth, _set_tenant, client, engine, shop  # noqa: F401
from tests.test_wa_asks_first import cost, moves, picks, shelf, stock_call  # noqa: F401
from tests.test_wa_photo_road import books, cafe, phone, session_factory  # noqa: F401

# ── whole rupiah ─────────────────────────────────────────────────────────────


@pytest.mark.parametrize(("value", "lang", "said"), [
    ("3201263.95", "id", "Rp 3.201.264"), ("3201263.95", "en", "Rp 3,201,264"), ("178437.5", "id", "Rp 178.438"), (178437.5, "en", "Rp 178,438"),
    ("-178437.5", "id", "-Rp 178.438"), ("0.4", "id", "Rp 0"), ("-0.4", "id", "Rp 0"), ("35000", "id", "Rp 35.000"), (None, "id", "Rp 0"),
])
def test_an_amount_on_whatsapp_is_whole_rupiah(value, lang, said):
    assert fmt_rp(value, lang) == said


@pytest.mark.parametrize(("written", "sent"), [
    ("Paling laku *Rp 3.201.263,95* ya", "Paling laku *Rp 3.201.264* ya"), ("Sales were *Rp 3,201,263.95*.", "Sales were *Rp 3,201,264*."),
    ("Rp 178437.5 saja", "Rp 178438 saja"), ("-Rp 25.000,49", "-Rp 25.000"), ("Rp\u00a0999.999,50.", "Rp\u00a01.000.000."),
    ("sekitar Rp 1,5 juta", "sekitar Rp 1,5 juta"), ("Rp 1.250.000", "Rp 1.250.000"), ("Rp 12,500", "Rp 12,500"), ("12,5% dari Rp 88.000", "12,5% dari Rp 88.000"),
])
def test_a_model_that_writes_cents_is_rounded(written, sent):
    assert whole_rp(written) == sent


async def test_the_best_sellers_have_no_cents(cafe):  # noqa: F811
    facts = {"period": "this_month", "revenue": 3379701.45, "transactions": 41, "top_items": [
        {"name": "Nasi Kuning", "quantity": 120, "revenue": 3201263.95}, {"name": "Es Teh", "quantity": 30, "revenue": 178437.5}]}
    with patch("app.ai.composer.generate_text", new=AsyncMock(return_value="Omzet bulan ini *Rp 3.379.701,45*.")):
        reply = await compose_reply(cafe, "yang paling laku bulan ini apa", "get_sales_summary", facts)
    assert build_reply_spec("get_sales_summary", facts, "yang paling laku bulan ini apa", "id") is not None
    assert "3.201.264" in reply.replace("\u00a0", " ") and "178.438" in reply
    assert not re.search(r"\d,\d{1,2}\b(?!%)", reply), reply
