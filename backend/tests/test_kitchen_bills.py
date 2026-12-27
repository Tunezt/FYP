"""The kitchen sees a table's bill when it is sent, not when it is paid.

A table orders, eats and pays when it leaves (bill-1). Every send is a ticket
of its own on the kitchen screen, marked unpaid until the bill is settled, and
paying must not bring one back or start it over.

Needs the local Postgres (roadmap §2). No skip marker.
"""
import uuid
from decimal import Decimal

from sqlalchemy import event

from app.models import KitchenEvent, Order
from app.services.promos import create_promo
from tests.test_open_bills import _bill, _qr, _uid
from tests.test_service_journey import (  # noqa: F401 (fixtures)
    _auth, _cash, _line, _set_tenant, cafe, client, engine, session_factory,
)

D = Decimal


async def _board(client, c):
    resp = await client.get("/pos/kitchen/board", headers=_auth(c["pos"]))
    assert resp.status_code == 200, resp.text
    return resp.json()


async def _move(client, c, ticket, state):
    return await client.post(f"/pos/kitchen/{ticket['order_id']}/state", headers=_auth(c["pos"]),
                             json={"state": state, "expected": ticket["state"]})


async def _hand_over(client, c, ticket):
    for state in ("preparing", "ready", "done"):
        resp = await _move(client, c, ticket, state)
        assert resp.status_code == 200, resp.text
        ticket = resp.json()
    return ticket


async def _send_more(client, c, bill, *lines):
    resp = await client.put(f"/pos/open-orders/{bill['id']}", headers=_auth(c["pos"]),
                            json={"rev": bill["rev"], "lines": list(lines), "send": True})
    assert resp.status_code == 200, resp.text
    return resp.json()


async def _settle(client, c, bill, amount):
    resp = await client.post(f"/pos/tickets/{bill['id']}/settle", headers=_auth(c["pos"]),
                             json={"payments": _cash(amount), "rev": bill["rev"]})
    assert resp.status_code == 200, resp.text
    return resp.json()


async def _cancel_item(client, c, bill, name, reason, quantity=None):
    resp = await client.post(f"/pos/open-orders/{bill['id']}/lines/{_uid(bill, name)}/cancel", headers=_auth(c["pos"]),
                             json={"rev": bill["rev"], "reason": reason, **({"quantity": str(quantity)} if quantity else {})})
    assert resp.status_code == 200, resp.text
    return resp.json()


def _what(ticket):
    return [(l["item_name"], D(l["quantity"])) for l in ticket["lines"]]


async def test_a_sent_bill_is_a_ticket_marked_unpaid_and_what_was_not_sent_is_not(client, cafe):
    c = cafe
    bill = await _bill(client, c, _line(c, item="roti", notes="potong dua"), _line(c, variant="large", mods=["dingin"], qty=2), table="TERAS 12")
    await _bill(client, c, _line(c, item="roti"), table="Meja 2", send=False)                       # still being typed
    await client.post(f"/menu/{c['menu']}/orders", json=_qr(c, _line(c, item="roti"), table="Meja 3"))   # nobody confirmed it
    takeaway = {**_qr(c, _line(c, item="roti")), "order_type": "takeaway", "table_label": None}
    assert (await client.post(f"/menu/{c['menu']}/orders", json=takeaway)).status_code == 201       # pays first
    [ticket] = (await _board(client, c))["tickets"]
    assert ticket["order_id"] == ticket["bill_id"] == bill["id"]
    assert ticket["paid"] is False and ticket["status"] == "completed"      # an older kitchen page reads any other status as cancelled
    assert ticket["table_label"] == "TERAS 12" and ticket["state"] == "new" and ticket["batch_no"] == 0
    assert _what(ticket) == [("Roti", 1), ("Americano", 2)]                 # as they were typed
    assert ticket["lines"][0]["notes"] == "potong dua" and ticket["lines"][1]["size"] == "Large" and ticket["lines"][1]["modifiers"] == ["Dingin"]
    # A paid order next to it is not marked.
    sale = (await client.post("/pos/orders", headers=_auth(c["pos"]), json={"lines": [_line(c, item="roti")], "payments": _cash(15000)})).json()
    assert [(t["order_id"], t["paid"]) for t in (await _board(client, c))["tickets"]] == [(bill["id"], False), (sale["id"], True)]


async def test_each_round_is_its_own_ticket_and_paying_neither_returns_nor_restarts_one(client, session_factory, cafe):
    c = cafe
    bill = await _bill(client, c, _line(c, item="roti"))
    [first] = (await _board(client, c))["tickets"]
    assert (await _hand_over(client, c, first))["paid"] is False
    assert (await _board(client, c))["tickets"] == []                       # the bill is still open, the kitchen is not
    bill = await _send_more(client, c, bill, _line(c, variant="standar", mods=["panas"]), _line(c, item="roti", qty=2))
    [second] = (await _board(client, c))["tickets"]
    assert second["order_id"] != first["order_id"] and second["bill_id"] == bill["id"] and second["batch_no"] == 1
    assert _what(second) == [("Americano", 1), ("Roti", 2)] and second["state"] == "new"
    started = (await _move(client, c, second, "preparing")).json()

    # Something is added and paid at once: it goes to the kitchen with the payment.
    bill = (await client.put(f"/pos/open-orders/{bill['id']}", headers=_auth(c["pos"]),
                             json={"rev": bill["rev"], "lines": [_line(c, item="roti", qty=3)]})).json()
    await _settle(client, c, bill, 15000 + 18000 + 30000 + 45000)
    board = await _board(client, c)
    assert [(t["batch_no"], t["state"], t["paid"], _what(t)) for t in board["tickets"]] == [
        (1, "preparing", True, [("Americano", 1), ("Roti", 2)]), (2, "new", True, [("Roti", 3)])]
    assert board["tickets"][0]["state_since"] == started["state_since"] and board["tickets"][0]["sold_at"] == second["sold_at"]
    assert [(h["order_id"], h["paid"]) for h in board["history"]] == [(first["order_id"], True)]
    # The till owes the table one order, not two, and it is as far as its slowest ticket.
    [owed] = [a for a in (await client.get("/pos/active-orders", headers=_auth(c["pos"]))).json() if a["id"] == bill["id"]]
    assert owed["prep"] == "new" and owed["payment"] == "paid" and len(owed["lines"]) == 3
    for t in board["tickets"]:
        for state in ("preparing", "ready", "done")[("new", "preparing").index(t["state"]):]:
            t = (await _move(client, c, t, state)).json()
    after = await _board(client, c)
    assert after["tickets"] == after["cancellations"] == [] and [h["batch_no"] for h in after["history"]] == [2, 1, 0]
    async with session_factory() as s:
        await _set_tenant(s, c["bid"])
        assert (await s.get(Order, uuid.UUID(bill["id"]))).status == "completed"


async def test_ticks_on_a_bill_survive_the_cashier_editing_and_paying_it(client, cafe):
    c = cafe
    bill = await _bill(client, c, _line(c, item="roti"), _line(c, variant="standar", mods=["panas"]))
    [ticket] = (await _board(client, c))["tickets"]
    url = f"/pos/kitchen/{ticket['order_id']}/lines/"
    ticked = await client.post(url + ticket["lines"][1]["line_id"], headers=_auth(c["pos"]), json={"done": True})
    assert ticked.status_code == 200 and ticked.json()["state"] == "preparing"
    assert [l["done"] for l in ticked.json()["lines"]] == [False, True]
    refused = await _move(client, c, ticked.json(), "ready")
    assert refused.status_code == 409 and "1 item belum selesai" in refused.json()["detail"]
    # The cashier's page was open the whole time; the kitchen's tick is not a new version of the bill.
    bill = await _send_more(client, c, bill, _line(c, item="roti"))
    assert [l["done"] for l in (await _board(client, c))["tickets"][0]["lines"]] == [False, True]
    await _settle(client, c, bill, 48000)
    paid = (await _board(client, c))["tickets"][0]
    assert paid["paid"] is True and paid["state"] == "preparing" and [l["done"] for l in paid["lines"]] == [False, True]
    assert [l["line_id"] for l in paid["lines"]] == [l["line_id"] for l in ticket["lines"]]
    assert (await client.post(url + paid["lines"][0]["line_id"], headers=_auth(c["pos"]), json={"done": True})).status_code == 200
    assert (await client.post(url + str(uuid.uuid4()), headers=_auth(c["pos"]), json={"done": True})).status_code == 404
    assert (await _move(client, c, paid, "ready")).status_code == 200


async def test_one_cancelled_item_is_told_alone_and_the_rest_carries_on(client, cafe):
    c = cafe
    bill = await _bill(client, c, _line(c, item="roti", qty=3, notes="tanpa keju"), _line(c, variant="standar", mods=["panas"]))
    [ticket] = (await _board(client, c))["tickets"]
    await _move(client, c, ticket, "preparing")
    bill = await _cancel_item(client, c, bill, "Roti", "salah pesan", quantity=2)
    board = await _board(client, c)
    assert [(_what(t), t["state"]) for t in board["tickets"]] == [([("Roti", 1), ("Americano", 1)], "preparing")]
    [notice] = board["cancellations"]
    assert _what(notice) == [("Roti", 2)] and notice["lines"][0]["notes"] == "tanpa keju"
    assert (notice["status"], notice["reversal_reason"], notice["reversed_by"], notice["paid"]) == ("voided", "salah pesan", "Sari", False)
    assert notice["order_id"] != ticket["order_id"] and notice["bill_id"] == bill["id"] and notice["item_only"] is True
    # It cannot be cooked, only acknowledged; acknowledging leaves the ticket alone.
    assert (await _move(client, c, notice, "preparing")).status_code == 409
    assert (await _move(client, c, notice, "done")).status_code == 200
    board = await _board(client, c)
    assert board["cancellations"] == [] and board["tickets"][0]["state"] == "preparing"

    # Once it was handed over there is nothing left to stop: no notice, and the history keeps what went out.
    for state in ("ready", "done"):
        await _move(client, c, board["tickets"][0], state)
        board = {"tickets": (await _board(client, c))["tickets"] or board["tickets"]}
    bill = await _cancel_item(client, c, bill, "Americano", "tumpah")
    board = await _board(client, c)
    assert board["tickets"] == board["cancellations"] == []
    assert _what(next(h for h in board["history"] if h["order_id"] == ticket["order_id"])) == [("Roti", 1), ("Americano", 1)]


async def test_the_last_item_cancelled_leaves_no_empty_ticket(client, cafe):
    c = cafe
    bill = await _bill(client, c, _line(c, item="roti"))
    bill = await _send_more(client, c, bill, _line(c, variant="standar", mods=["panas"]))
    await _cancel_item(client, c, bill, "Americano", "habis")
    board = await _board(client, c)
    assert [_what(t) for t in board["tickets"]] == [[("Roti", 1)]] and [_what(t) for t in board["cancellations"]] == [[("Americano", 1)]]


async def test_a_cancelled_or_refunded_bill_stops_only_what_is_still_in_the_kitchen(client, cafe):
    c = cafe
    bill = await _bill(client, c, _line(c, item="roti"), table="Meja 4")
    await _hand_over(client, c, (await _board(client, c))["tickets"][0])
    bill = await _send_more(client, c, bill, _line(c, variant="standar", mods=["panas"]))
    gone = await client.post(f"/pos/tickets/{bill['id']}/cancel", headers=_auth(c["pos"]), json={"reason": "tamu pergi"})
    assert gone.status_code == 200, gone.text
    board = await _board(client, c)
    [notice] = board["cancellations"]
    assert board["tickets"] == [] and _what(notice) == [("Americano", 1)] and notice["item_only"] is False
    assert (notice["reversal_reason"], notice["reversed_by"], notice["status"]) == ("tamu pergi", "Sari", "voided")
    assert (await _move(client, c, notice, "done")).status_code == 200
    assert (await _board(client, c))["cancellations"] == []

    paid = await _bill(client, c, _line(c, item="roti"), table="Meja 5")
    await _settle(client, c, paid, 15000)
    back = await client.post(f"/pos/orders/{paid['id']}/refund", headers=_auth(c["pos"]),
                             json={"manager_pin": "1234", "note": "salah meja", "restock": True})
    assert back.status_code == 200, back.text
    [notice] = (await _board(client, c))["cancellations"]
    assert (notice["order_id"], notice["status"], notice["reversed_by"], notice["reversal_reason"]) == (paid["id"], "refunded", "Bu Ratna", "salah meja")


async def test_moving_the_table_renames_its_tickets_and_keeps_their_progress(client, cafe):
    c = cafe
    bill = await _bill(client, c, _line(c, item="roti"), table="Meja 7")
    [ticket] = (await _board(client, c))["tickets"]
    await _move(client, c, ticket, "preparing")
    line = bill["lines"][0]
    moved = await client.put(f"/pos/open-orders/{bill['id']}", headers=_auth(c["pos"]), json={
        "rev": bill["rev"], "table_label": "TERAS 3", "lines": [{**_line(c, item="roti"), "uid": line["uid"]}]})
    assert moved.status_code == 200, moved.text
    [after] = (await _board(client, c))["tickets"]
    assert (after["order_id"], after["table_label"], after["state"], after["sold_at"]) == (ticket["order_id"], "TERAS 3", "preparing", ticket["sold_at"])


async def test_a_free_item_added_at_payment_is_a_ticket_too(client, session_factory, cafe):

    c = cafe
    async with session_factory() as s:
        await _set_tenant(s, c["bid"])
        await create_promo(s, c["bid"], name="Beli kopi gratis roti", kind="bonus_item", item_id=c["americano"], bonus_item_id=c["roti"])
        await s.commit()
    bill = await _bill(client, c, _line(c, variant="standar", mods=["panas"]))
    await _hand_over(client, c, (await _board(client, c))["tickets"][0])
    await _settle(client, c, bill, 18000)
    [free] = (await _board(client, c))["tickets"]
    assert _what(free) == [("Roti", 1)] and free["batch_no"] == 1 and free["paid"] is True
    ticked = await client.post(f"/pos/kitchen/{free['order_id']}/lines/{free['lines'][0]['line_id']}", headers=_auth(c["pos"]), json={"done": True})
    assert ticked.status_code == 200 and ticked.json()["state"] == "preparing" and ticked.json()["lines"][0]["done"] is True
    await _move(client, c, ticked.json(), "ready")
    assert (await _move(client, c, {**free, "state": "ready"}, "done")).status_code == 200
    assert (await _board(client, c))["tickets"] == []


async def test_a_free_item_that_went_out_with_its_round_is_told_once_there(client, session_factory, cafe):
    """The bill can name the free items a round earned (`free`), and those it lost again (`free_cancelled`)."""
    c = cafe
    async with session_factory() as s:
        await _set_tenant(s, c["bid"])
        await create_promo(s, c["bid"], name="Beli kopi gratis roti", kind="bonus_item", item_id=c["americano"], bonus_item_id=c["roti"])
        await s.commit()
    gift = {"promo": "p1", "item_id": str(c["roti"]), "item_name": "Roti", "variant_name": None, "modifier_names": [],
            "quantity": "1", "notes": "promo: Beli kopi gratis roti", "sent_batch": 1}

    async def put(bill, **cart):
        async with session_factory() as s:
            await _set_tenant(s, c["bid"])
            order = await s.get(Order, uuid.UUID(bill["id"]))
            order.cart = {**order.cart, **cart}
            await s.commit()
            return order.cart

    coffee = _line(c, variant="standar", mods=["panas"])
    bill = await _bill(client, c, coffee, _line(c, item="roti", qty=2), table="Meja 1")
    await put(bill, free=[gift])
    [ticket] = (await _board(client, c))["tickets"]
    assert [q for n, q in _what(ticket) if n == "Roti"] == [2, 1]
    line = next(l for l in ticket["lines"] if l["notes"])
    ticked = await client.post(f"/pos/kitchen/{ticket['order_id']}/lines/{line['line_id']}", headers=_auth(c["pos"]), json={"done": True})
    assert [l["done"] for l in ticked.json()["lines"]] == [False, False, True]
    await _settle(client, c, bill, 48000)
    assert [t["order_id"] for t in (await _board(client, c))["tickets"]] == [ticket["order_id"]]     # not told again after paying

    other = await _bill(client, c, coffee, _line(c, item="roti", qty=2), table="Meja 2")
    other = await _cancel_item(client, c, other, "Americano", "batal")
    at = (await put(other))["voids"][0]["at"]
    await put(other, free=[], free_cancelled=[{**gift, "at": at}])
    [notice] = (await _board(client, c))["cancellations"]
    assert [n for n, _ in _what(notice)] == ["Americano", "Roti"]


async def test_a_bill_handed_over_before_this_version_does_not_come_back(client, session_factory, cafe):
    """The event the previous version wrote named the order only; it spoke for the whole paid bill."""
    c = cafe
    bill = await _bill(client, c, _line(c, item="roti"))
    bill = await _send_more(client, c, bill, _line(c, item="roti"))
    await _settle(client, c, bill, 30000)
    assert len((await _board(client, c))["tickets"]) == 2
    async with session_factory() as s:
        await _set_tenant(s, c["bid"])
        s.add(KitchenEvent(business_id=c["bid"], order_id=uuid.UUID(bill["id"]), state="done", staff_id=c["sari"]))
        await s.commit()
    assert (await _board(client, c))["tickets"] == []


async def test_the_guest_sees_the_slowest_of_the_bills_rounds(client, cafe):
    c = cafe
    body = _qr(c, _line(c, item="roti"), table="Meja 8")
    placed = (await client.post(f"/menu/{c['menu']}/orders", json=body)).json()
    till = (await client.get(f"/pos/open-orders/{placed['id']}", headers=_auth(c["pos"]))).json()
    sent = (await client.post(f"/pos/open-orders/{placed['id']}/send", headers=_auth(c["pos"]), json={"rev": till["rev"]})).json()
    await _hand_over(client, c, (await _board(client, c))["tickets"][0])
    more = await _send_more(client, c, sent, _line(c, item="roti"))
    await _settle(client, c, more, 30000)
    watch = f"/menu/{c['menu']}/orders/{placed['id']}?key={placed['access_key']}"
    assert (await client.get(watch)).json()["kitchen_state"] == "preparing"
    await _hand_over(client, c, (await _board(client, c))["tickets"][0])
    assert (await client.get(watch)).json()["kitchen_state"] == "done"


async def test_a_full_evening_costs_the_board_no_more_reads_than_a_quiet_one(client, cafe):
    """The screen asks every four seconds, all evening."""
    from app.core.db import engine as app_engine

    c = cafe
    reads = []

    def count(conn, cursor, statement, *_):
        reads.append(statement)

    async def cost():
        reads.clear()
        event.listen(app_engine.sync_engine, "before_cursor_execute", count)
        try:
            board = await _board(client, c)
        finally:
            event.remove(app_engine.sync_engine, "before_cursor_execute", count)
        return len(reads), board

    async def round_(i):
        bill = await _bill(client, c, _line(c, item="roti", qty=2), table=f"TERAS {i}")
        await _cancel_item(client, c, bill, "Roti", "habis", quantity=1)
        await client.post("/pos/orders", headers=_auth(c["pos"]), json={"lines": [_line(c, item="roti")], "payments": _cash(15000)})

    await round_(0)
    quiet, _ = await cost()
    for i in range(1, 8):
        await round_(i)
    busy, board = await cost()
    assert len(board["tickets"]) == 16 and len(board["cancellations"]) == 8
    assert busy == quiet
