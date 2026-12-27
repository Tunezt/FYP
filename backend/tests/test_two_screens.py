"""Two screens open on the same thing, and a login that ended meanwhile.

A form that was open while somebody else changed the same field says so once,
with the present value. A cashier who was switched off cannot go on selling.
A server in trouble answers in words a person can act on.

Needs the local Postgres (roadmap §2). No skip marker: unreachable DB fails.
"""
import asyncio
import uuid

import pytest
from sqlalchemy import select

from app.core.security import create_token
from app.main import app
from app.models import Item, Staff
from tests.test_service_journey import (  # noqa: F401  (fixtures)
    _auth, _cash, _line, _set_tenant, cafe, client, engine, session_factory,
)


def _owner(c):
    return _auth(create_token(business_id=str(c["bid"]), scope="owner", staff_id=str(c["owner"])))


async def test_a_price_changed_on_another_screen_is_not_silently_overwritten(client, session_factory, cafe):
    path, owner = f"/api/items/{cafe['roti']}", _owner(cafe)
    laptop = await client.patch(path, headers=owner, json={"sell_price": 17000, "was": {"sell_price": 15000}})
    assert laptop.status_code == 200, laptop.text
    phone = await client.patch(path, headers=owner, json={"sell_price": 16000, "was": {"sell_price": 15000}})
    assert phone.status_code == 409
    said = phone.json()
    assert "harga jual sekarang Rp17.000" in said["detail"] and "Tekan Simpan sekali lagi" in said["detail"]
    assert float(said["now"]["sell_price"]) == 17000
    # Pressed again, knowing: it is taken.
    again = await client.patch(path, headers=owner, json={"sell_price": 16000, "was": said["now"]})
    assert again.status_code == 200 and float(again.json()["sell_price"]) == 16000


async def test_different_fields_and_the_same_new_value_do_not_get_in_the_way(client, cafe):
    path, owner = f"/api/items/{cafe['roti']}", _owner(cafe)
    await client.patch(path, headers=owner, json={"sell_price": 17000, "was": {"sell_price": 15000}})
    name = await client.patch(path, headers=owner, json={"name": "Roti Bakar", "was": {"name": "Roti"}})
    same = await client.patch(path, headers=owner, json={"sell_price": 17000, "was": {"sell_price": 15000}})
    assert name.status_code == same.status_code == 200
    assert float(name.json()["sell_price"]) == 17000


async def test_an_old_page_that_does_not_say_what_it_saw_still_saves(client, cafe):
    path, owner = f"/api/items/{cafe['roti']}", _owner(cafe)
    for price in (17000, 16000):
        assert (await client.patch(path, headers=owner, json={"sell_price": price})).status_code == 200


async def test_two_saves_at_the_same_moment_cannot_both_be_first(client, cafe):
    path, owner = f"/api/items/{cafe['roti']}", _owner(cafe)
    answers = await asyncio.gather(*[
        client.patch(path, headers=owner, json={"sell_price": p, "was": {"sell_price": 15000}}) for p in (16000, 17000, 18000)
    ])
    assert sorted(a.status_code for a in answers) == [200, 409, 409]


async def test_settings_promo_customer_and_variant_ask_too(client, cafe):
    owner = _owner(cafe)
    promo = (await client.post("/api/promos", headers=owner, json={
        "name": "Pagi", "kind": "percent_off", "value": "0.1", "conditions": [{"kind": "time_window", "time_start": "07:00", "time_end": "10:00"}]})).json()
    customer = (await client.post("/api/customers", headers=owner, json={"name": "Bu Ani", "address": "Jalan A"})).json()
    for path, first, second, was in [
        ("/api/pricing-settings", {"tax_rate": "0.1"}, {"tax_rate": "0.11"}, {"tax_rate": "0.0000"}),
        ("/api/loyalty-settings", {"point_value": "200"}, {"point_value": "300"}, None),
        ("/api/business", {"address": "Jalan B"}, {"address": "Jalan C"}, {"address": ""}),
        (f"/api/promos/{promo['id']}", {"value": "0.2"}, {"value": "0.3"}, {"value": "0.1000"}),
        (f"/api/promos/{promo['id']}", {"conditions": []}, {"conditions": [{"kind": "min_spend", "amount": 5000}]},
         {"conditions": [{"kind": "time_window", "time_start": "07:00", "time_end": "10:00"}]}),
        (f"/api/customers/{customer['id']}", {"address": "Jalan B"}, {"address": "Jalan C"}, {"address": "Jalan A"}),
        (f"/api/variants/{cafe['large']}", {"sell_price": 23000}, {"sell_price": 24000}, {"sell_price": "22000.00"}),
        (f"/api/modifiers/{cafe['shot']}", {"price_delta": 6000}, {"price_delta": 7000}, {"price_delta": 5000}),
    ]:
        if was is None:
            field = next(iter(first))
            was = {field: (await client.get(path, headers=owner)).json()[field]}
        one = await client.patch(path, headers=owner, json=first | {"was": was})
        two = await client.patch(path, headers=owner, json=second | {"was": was})
        assert one.status_code == 200, (path, one.text)
        assert two.status_code == 409 and "di layar lain" in two.json()["detail"], (path, two.text)
        assert (await client.patch(path, headers=owner, json=second | {"was": two.json()["now"]})).status_code == 200


async def test_an_emptied_field_is_really_emptied(client, cafe):
    owner = _owner(cafe)
    c = (await client.post("/api/customers", headers=owner, json={
        "name": "Bu Ani", "address": "Jalan A", "notes": "alergi", "birthday": "1980-05-01"})).json()
    out = (await client.patch(f"/api/customers/{c['id']}", headers=owner, json={"address": None, "notes": None, "birthday": None})).json()
    assert (out["address"], out["notes"], out["birthday"]) == (None, None, None)
    p = (await client.post("/api/promos", headers=owner, json={"name": "Pagi", "kind": "percent_off", "value": "0.1", "max_per_order": 2})).json()
    assert (await client.patch(f"/api/promos/{p['id']}", headers=owner, json={"max_per_order": None})).json()["max_per_order"] is None


async def test_a_cashier_who_was_switched_off_cannot_go_on_selling(client, session_factory, cafe):
    pos = _auth(cafe["pos"])
    assert (await client.get("/pos/items", headers=pos)).status_code == 200
    assert (await client.post(f"/auth/staff/{cafe['sari']}/deactivate", headers=_owner(cafe))).status_code == 200
    refused = await client.post("/pos/orders", headers=pos, json={
        "lines": [_line(cafe, item="roti")], "payments": _cash(15000), "client_ref": uuid.uuid4().hex})
    assert refused.status_code == 401 and "dinonaktifkan" in refused.json()["detail"]
    async with session_factory() as s:
        await _set_tenant(s, cafe["bid"])
        assert (await s.get(Item, cafe["roti"])).current_stock == 30
    await client.post(f"/auth/staff/{cafe['sari']}/activate", headers=_owner(cafe))
    assert (await client.get("/pos/items", headers=pos)).status_code == 200


async def test_a_paid_table_is_answered_again_after_the_shift_was_closed(client, session_factory, cafe):
    pos, owner = _auth(cafe["pos"]), _owner(cafe)
    assert (await client.patch("/api/business", headers=owner, json={"require_shift": True})).status_code == 200
    await client.post("/pos/shift/open", headers=pos, json={"opening_float": 0})
    bill = (await client.post("/pos/drafts", headers=pos, json={
        "lines": [_line(cafe, item="roti")], "order_type": "dine_in", "table_label": "7", "client_ref": uuid.uuid4().hex})).json()
    pay = {"payments": _cash(15000), "rev": bill["rev"], "client_ref": uuid.uuid4().hex}
    first = await client.post(f"/pos/tickets/{bill['id']}/settle", headers=pos, json=pay)
    assert first.status_code == 200, first.text
    assert (await client.post("/pos/shift/close", headers=pos, json={"counted_cash": 15000})).status_code == 200
    again = await client.post(f"/pos/tickets/{bill['id']}/settle", headers=pos, json=pay)
    assert again.status_code == 200 and again.json()["id"] == first.json()["id"]
    other = await client.post(f"/pos/tickets/{bill['id']}/settle", headers=pos, json=pay | {"client_ref": uuid.uuid4().hex})
    assert other.status_code == 409


@pytest.mark.parametrize("crash, status, words", [
    (RuntimeError("boom"), 500, "gangguan di server"),
    (ConnectionRefusedError("no database"), 503, "Data kafe sedang tidak bisa dibuka"),
])
async def test_a_crash_is_said_in_plain_words_the_browser_may_read(client, cafe, monkeypatch, crash, status, words):
    import app.api.dashboard as dashboard

    async def broken(_ctx):
        raise crash

    monkeypatch.setattr(dashboard, "_business", broken)
    origin = "http://localhost:3001"
    r = await client.post("/api/expenses", headers=_owner(cafe) | {"Origin": origin}, json={"amount": "1000", "category": "gas"})
    assert r.status_code == status and words in r.json()["detail"]
    assert "Postgres" not in r.text and "boom" not in r.text
    assert r.headers["access-control-allow-origin"] == origin
