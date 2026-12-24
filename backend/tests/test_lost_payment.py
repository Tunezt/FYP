"""kasir-5 — a payment whose answer never reached the till.

The money is in the books, the till says "Koneksi terputus". A cashier who then
empties the panel and types the order again sells it twice. So the till asks
first: did my submission arrive? These tests hold the server's side of that.

Needs the local Postgres (roadmap §2). No skip marker.
"""
import asyncio
from decimal import Decimal

from sqlalchemy import func, select

from app.models import Business, Order
from tests.test_service_journey import (  # noqa: F401 (fixtures)
    _auth, _cash, _line, _make_cafe, _ref, _set_tenant, cafe, client, engine, session_factory,
)

D = Decimal


async def _orders(session_factory, c) -> int:
    async with session_factory() as s:
        await _set_tenant(s, c["bid"])
        return (await s.execute(select(func.count(Order.id)))).scalar_one()


async def test_the_till_can_ask_whether_a_payment_arrived(client, session_factory, cafe):
    c, pos, ref = cafe, _auth(cafe["pos"]), _ref()
    ask = lambda: client.get(f"/pos/orders/by-ref/{ref}", headers=pos)  # noqa: E731

    # It never arrived: nothing is known, and asking has made nothing.
    before = await ask()
    assert before.status_code == 200 and before.json() is None
    assert await _orders(session_factory, c) == 0

    body = {"lines": [_line(c, item="roti")], "payments": _cash(15000), "client_ref": ref}
    paid = (await client.post("/pos/orders", headers=pos, json=body)).json()
    found = (await ask()).json()
    assert (found["id"], found["order_no"], found["status"], D(found["total"])) == (paid["id"], paid["order_no"], "completed", D(15000))

    # Asking changes nothing: the retried tap is still the same one payment.
    again = await client.post("/pos/orders", headers=pos, json=body)
    assert again.status_code == 201 and again.json()["id"] == paid["id"]
    assert await _orders(session_factory, c) == 1

    void = await client.post(f"/pos/orders/{paid['id']}/void", headers=pos, json={"manager_pin": "1234", "note": "salah"})
    assert void.status_code == 200, void.text
    assert (await ask()).json()["status"] == "voided"


async def test_a_payment_still_being_handled_is_waited_for(client, cafe):
    """The connection broke, the server is still busy with it: "no" would be wrong."""
    c, pos, ref = cafe, _auth(cafe["pos"]), _ref()
    body = {"lines": [_line(c, item="roti")], "payments": _cash(15000), "client_ref": ref}
    paid, *asked = await asyncio.gather(
        client.post("/pos/orders", headers=pos, json=body), *[client.get(f"/pos/orders/by-ref/{ref}", headers=pos) for _ in range(3)]
    )
    assert paid.status_code == 201
    # Whichever came first, an answer is the whole order or none of it.
    assert {(a.json() or {}).get("id") for a in asked} <= {None, paid.json()["id"]}
    assert (await client.get(f"/pos/orders/by-ref/{ref}", headers=pos)).json()["id"] == paid.json()["id"]


async def test_a_saved_table_order_is_found_unpaid(client, cafe):
    c, pos, ref = cafe, _auth(cafe["pos"]), _ref()
    held = await client.post("/pos/drafts", headers=pos, json={
        "lines": [_line(c, item="roti")], "order_type": "dine_in", "table_label": "Meja 5", "send": True, "client_ref": ref})
    assert held.status_code == 201, held.text
    found = (await client.get(f"/pos/orders/by-ref/{ref}", headers=pos)).json()
    assert (found["id"], found["status"], found["order_type"], found["table_label"]) == (held.json()["id"], "open", "dine_in", "Meja 5")


async def test_only_this_cafes_till_may_ask(client, session_factory, cafe):
    c, ref = cafe, _ref()
    sold = await client.post("/pos/orders", headers=_auth(c["pos"]), json={"lines": [_line(c, item="roti")], "payments": _cash(15000), "client_ref": ref})
    assert sold.status_code == 201, sold.text
    assert (await client.get(f"/pos/orders/by-ref/{ref}")).status_code == 401
    other = await _make_cafe(session_factory)
    try:
        r = await client.get(f"/pos/orders/by-ref/{ref}", headers=_auth(other["pos"]))
        assert r.status_code == 200 and r.json() is None
    finally:
        async with session_factory() as s:
            await s.delete(await s.get(Business, other["bid"]))
            await s.commit()
