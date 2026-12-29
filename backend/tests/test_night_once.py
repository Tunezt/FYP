"""The night job late, twice, skipped, or answered too late (siap-wa2, review finding 8):
each day's summary comes once, about the right day, and an alert WhatsApp took is not sent again."""
import asyncio
from datetime import timedelta
from decimal import Decimal
from unittest.mock import AsyncMock

import httpx
import pytest
from sqlalchemy import select

from app.jobs import delivery, nightly, summary
from app.models import Item, Staff
from app.services.orders import OrderLineSpec, PaymentSpec, create_order
from tests.test_wa_down import NIGHT, _alerts, _tenant, cafe, gateway, one_alert, session_factory  # noqa: F401

DAY = timedelta(days=1)


def _summaries(gateway):  # noqa: F811
    return [m.split("\n")[0].strip("*") for m in gateway.sent if "transaksi*" in m]


async def _sale(session_factory, bid, at):  # noqa: F811
    async with session_factory() as s:
        await _tenant(s, bid)
        kopi = (await s.execute(select(Item).where(Item.name == "Kopi"))).scalar_one()
        sari = (await s.execute(select(Staff.id).where(Staff.name == "Sari"))).scalar_one()
        await create_order(s, business_id=bid, staff_id=sari, lines=[OrderLineSpec(item_id=kopi.id, quantity=Decimal(1))],
                           payments=[PaymentSpec(method="cash", amount=Decimal(20000))], sold_at=at)
        await s.commit()


@pytest.mark.parametrize("late", [timedelta(0), timedelta(minutes=20), timedelta(hours=3, minutes=10), timedelta(hours=9), timedelta(hours=19)])
async def test_a_late_night_still_speaks_about_the_day_that_ended(gateway, cafe, one_alert, late):  # noqa: F811
    await nightly.process_business(cafe, NIGHT + late)
    assert len(_summaries(gateway)) == 1 and "Sabtu 26 Des" in _summaries(gateway)[0]
    assert ("hari ini" in _summaries(gateway)[0]) is (late < timedelta(hours=3))   # at noon the next day it is not "today"
    assert not any("sampai jam" in m for m in gateway.sent)                         # that day is complete


async def test_at_half_past_eleven_the_day_is_not_called_complete(gateway, cafe, one_alert):  # noqa: F811
    cafe.timezone = "Asia/Jakarta"
    await nightly.process_business(cafe, NIGHT)
    said = [m for m in gateway.sent if "transaksi*" in m]
    assert len(said) == 1 and said[0].split("\n")[:2] == ["*Ringkasan hari ini, Sabtu 26 Des*", "_Kopi WITA · sampai jam 23.30_"]
    await nightly.process_business(cafe, NIGHT + timedelta(hours=9))                # the same day, the next morning
    assert len(_summaries(gateway)) == 1


async def test_a_fault_in_the_nights_own_work_does_not_cost_the_owner_the_message(gateway, cafe, one_alert, monkeypatch):  # noqa: F811
    monkeypatch.setattr(nightly, "sweep_stock", AsyncMock(side_effect=KeyError("low")))
    await nightly.process_business(cafe, NIGHT)
    assert _summaries(gateway) == ["Ringkasan hari ini, Sabtu 26 Des"]


async def test_the_night_run_twice_says_it_once(gateway, cafe, session_factory, one_alert):  # noqa: F811
    await asyncio.gather(nightly.process_business(cafe, NIGHT), nightly.process_business(cafe, NIGHT))
    await nightly.process_business(cafe, NIGHT + timedelta(hours=9))
    assert _summaries(gateway) == ["Ringkasan hari ini, Sabtu 26 Des"]


async def test_a_skipped_night_is_made_up_for_once(gateway, cafe, session_factory, one_alert):  # noqa: F811
    for days in (1, 2):
        await _sale(session_factory, cafe.id, NIGHT - days * DAY - timedelta(hours=4))
    await nightly.process_business(cafe, NIGHT - 2 * DAY)
    assert _summaries(gateway) == ["Ringkasan hari ini, Kamis 24 Des"]
    # the night of the 25th never ran
    await nightly.process_business(cafe, NIGHT)
    assert _summaries(gateway)[1:] == ["Ringkasan Jumat 25 Des", "Ringkasan hari ini, Sabtu 26 Des"]
    await nightly.process_business(cafe, NIGHT + timedelta(minutes=5))
    assert len(_summaries(gateway)) == 3


async def test_the_first_night_ever_does_not_dig_up_old_days(gateway, cafe, session_factory, one_alert):  # noqa: F811
    await _sale(session_factory, cafe.id, NIGHT - DAY - timedelta(hours=4))
    await nightly.process_business(cafe, NIGHT)
    assert _summaries(gateway) == ["Ringkasan hari ini, Sabtu 26 Des"]


async def test_a_night_without_whatsapp_is_told_the_next_night(gateway, cafe, session_factory, one_alert, monkeypatch):  # noqa: F811
    monkeypatch.setattr(nightly.asyncio, "sleep", AsyncMock())
    for days in (1, 2):
        await _sale(session_factory, cafe.id, NIGHT - days * DAY - timedelta(hours=4))
    await nightly.process_business(cafe, NIGHT - 2 * DAY)
    gateway.state = "needs_link"
    await nightly.process_business(cafe, NIGHT - DAY)
    gateway.state = "connected"
    await nightly.process_business(cafe, NIGHT)
    assert [s[-6:] for s in _summaries(gateway)] == ["24 Des", "25 Des", "26 Des"]


@pytest.mark.parametrize(("problem", "again"), [(httpx.ReadTimeout, False), (httpx.RemoteProtocolError, False), (httpx.ConnectTimeout, True)])
async def test_what_whatsapp_took_but_answered_late_is_not_sent_again(gateway, cafe, session_factory, one_alert, monkeypatch, problem, again):  # noqa: F811
    monkeypatch.setattr(nightly.asyncio, "sleep", AsyncMock())
    said = []

    async def taken(*a, **k):
        said.append(a)
        raise problem("30 s")

    for where, name in ((delivery, "send_template"), (summary, "send_text")):
        monkeypatch.setattr(where, name, taken)
    await nightly.process_business(cafe, NIGHT)
    assert len(said) == (6 if again else 2)               # one alert message, one summary; three tries each when it surely did not go out
    assert {sent for _m, sent in await _alerts(session_factory, cafe.id)} == {not again}
    said.clear()
    monkeypatch.setattr(nightly, "run_rules", AsyncMock(return_value=[]))
    await nightly.process_business(cafe, NIGHT + timedelta(minutes=5))
    assert bool(said) is again
