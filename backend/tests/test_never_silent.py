"""A message that ends in an unexpected error gets the apology and a line in the log.
Silence was possible before the answer itself began: working out the language, looking up
the café. A number nobody registered still gets nothing (owner's decision, 2026-11-22)."""
import logging
from unittest.mock import AsyncMock, patch

import pytest

from app.whatsapp import processor
from tests.test_bot_replies_real_path import _number, _text, cafe, gateway, sent, session_factory  # noqa: F401

SORRY = "Hasilnya belum bisa kupastikan"


@pytest.fixture(autouse=True)
def nobody_seen_yet():
    processor._owners_seen.clear()
    yield
    processor._owners_seen.clear()


async def test_an_error_before_the_answer_starts_is_not_silent(cafe, sent, caplog):  # noqa: F811
    broken = SyntaxError("f-string expression part cannot include a backslash")
    with gateway(), patch("app.ai.composer.resolve_reply_language", side_effect=broken), caplog.at_level(logging.ERROR):
        await processor.process_webhook_payload(_text(cafe.owner_phone, "penjualan hari ini?"))
    assert len(sent) == 1 and SORRY in sent[0]
    assert "Error handling text message" in caplog.text


async def test_an_owner_hears_it_when_even_the_lookup_fails(cafe, sent, caplog):  # noqa: F811
    with gateway():
        with patch.object(processor, "_handle_text", new=AsyncMock(return_value=("clarify", "Halo"))):
            await processor.process_webhook_payload(_text(cafe.owner_phone, "halo"))
        assert len(sent) == 1
        with patch.object(processor, "_resolve_business", side_effect=OSError("no database")), caplog.at_level(logging.ERROR):
            await processor.process_webhook_payload(_text(cafe.owner_phone, "stok kopi?"))
            assert len(sent) == 2 and SORRY in sent[1]
            await processor.process_webhook_payload(_text(_number(), "halo kak"))   # nobody we know
    assert len(sent) == 2
    assert caplog.text.count("Failed processing message") == 2
