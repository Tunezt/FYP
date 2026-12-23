from contextlib import asynccontextmanager
from types import SimpleNamespace
from unittest.mock import AsyncMock, patch

from app.whatsapp import processor


async def test_picker_language_and_commands_are_consistent_on_first_and_unclear_replies():
    sender = "628120001111"
    for language in ["id", "en"]:
        shops = [SimpleNamespace(id=n, name=n, owner_phone=sender, active_owner_numbers=[],
                                 extra_owner_numbers=[], language_preference=language)
                 for n in ["A Cafe", "B Cafe"]]

        @asynccontextmanager
        async def plain():
            result = SimpleNamespace(scalars=lambda: SimpleNamespace(all=lambda: shops))
            yield SimpleNamespace(execute=AsyncMock(return_value=result))

        with patch.object(processor, "plain_session", plain):
            for query, photo in [("hi", False), ("other", False), (None, True), ("2", False)]:
                _, _, (message, lang) = await processor._resolve_business(sender, query, photo_held=photo)
                assert lang == language
                assert ("switch business" in message) == (lang == "en")
                assert ("ganti toko" in message) == (lang == "id")
                if lang == "en" and query in ("hi", "other"):
                    assert "*1*  A Cafe" in message and "*2*  B Cafe" in message and "⚠" not in message
