"""Check the delivered copy as well as the original plain-text contracts."""
from datetime import datetime, timezone
from decimal import Decimal
from types import SimpleNamespace
from unittest.mock import AsyncMock, patch

from app.ai import router
from app.ai.gemini import QuotaExhausted
from app.whatsapp.markup import to_whatsapp
from app.whatsapp.processor import _draft_prompt_with_duplicate, quota_reply


def test_daily_limit_and_receipt_outage_keep_only_the_owners_language():
    reset = datetime(2026, 11, 24, 8, 0, tzinfo=timezone.utc)
    exc = QuotaExhausted(True, reset)
    msg = to_whatsapp(quota_reply(exc, lang="id"))
    assert "batas pemakaian" in msg and "data kamu aman" in msg.lower()
    assert "usage limit" not in msg.lower() and "gangguan" not in msg
    assert "15.00 WIB" in msg and "16.00 WITA" in msg
    msg_en = to_whatsapp(quota_reply(exc, lang="en"), lang="en")
    assert "15:00 WIB" in msg_en and "16:00 WITA" in msg_en
    assert "usage limit" in msg_en.lower() and "data is safe" in msg_en.lower()
    assert "1 minute" in quota_reply(QuotaExhausted(False), lang="en")

    msg = to_whatsapp("🏪 Usaha\n" + router.RECEIPT_CHECK_FAILED_REPLY)
    assert "belum bisa kucek" in msg and "coba tanya lagi" in msg.lower()
    assert "try again" not in msg.lower() and "Keuangan › Nota terakhir" in msg
    assert "try again" in router.RECEIPT_CHECK_FAILED_REPLY_EN.lower()
    assert "Finances > Recent receipts" in router.RECEIPT_CHECK_FAILED_REPLY_EN
    assert to_whatsapp("_Please try again._") == "_Please try again._"


async def test_duplicate_has_one_decision_after_the_warning_even_with_a_business_header():
    dup = SimpleNamespace(supplier="Toko Supply", occurred_at=datetime.now(timezone.utc),
                          total_amount=Decimal("684000"))
    draft = {
        "supplier_name": "Toko Supply", "total_amount": "684000", "date": "2026-11-20",
        "matched": [{"name_read": "Gula", "item_name": "Gula", "quantity": "1",
                     "unit_read": "kg", "item_unit": "kg", "line_total": "684000"}],
        "questions": [], "ambiguities": [],
    }
    with patch("app.services.receipts.find_duplicate_receipt", new=AsyncMock(return_value=dup)):
        raw = await _draft_prompt_with_duplicate(None, {}, draft)
        en = await _draft_prompt_with_duplicate(None, {}, draft, lang="en", revised=True)
    reply = to_whatsapp("🏪 Usaha\n" + raw)
    assert "dobel" in reply and "already saved" not in reply
    assert reply.index("*Total:") < reply.index("mirip") < reply.index("Balas *YA*")
    assert reply.count("Balas *YA*") == 1 and "*BATAL*" in reply
    assert "1 baris" in reply and to_whatsapp(reply) == reply
    assert "already saved" in en and en.count("Reply *YES*") == 1 and "Balas" not in en


def test_the_answer_without_ai_has_no_english_tail():
    from app.whatsapp.answer_copy import QUOTA_HELP, localize_answer

    said = localize_answer(f"Batas AI habis.\n\n{QUOTA_HELP}\n\nFotonya belum kubaca. Kirim ulang nanti ya.")
    assert said == "Batas AI habis.\n\nFotonya belum kubaca. Kirim ulang nanti ya."
