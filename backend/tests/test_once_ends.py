"""When a remembered answer ends (core/once.py).

`test_once.py` guards one side: pressed again, nothing is stored twice. This
file guards the other: a later save that is really meant is not swallowed by
the answer to an earlier one, and nobody is told a thing is done that is not.

Needs the local Postgres (roadmap §2). No skip marker: unreachable DB fails.
"""
import asyncio
import base64
import json
from datetime import datetime, timedelta, timezone
from decimal import Decimal
from unittest.mock import AsyncMock, patch

from sqlalchemy import func, select, text, update

from app.core.security import create_token
from app.models import CashMovement, Expense, Item, Order, Payment, PrintJob, RequestLog, Shift, Staff, Voucher
from tests.test_once import _customer, _owner, _ref, _save
from tests.test_service_journey import (  # noqa: F401  (fixtures)
    _auth, _line, _make_cafe, _set_tenant, cafe, client, engine, session_factory,
)


async def _all(session_factory, c, model, *where):
    async with session_factory() as s:
        await _set_tenant(s, c["bid"])
        return (await s.execute(select(model).where(model.business_id == c["bid"], *where))).scalars().all()


async def _logs(session_factory, c):
    return [r.raw_query for r in await _all(session_factory, c, RequestLog, RequestLog.channel == "once")]


# ── A button that sets something does it again when it was undone meanwhile ──


async def test_staff_switched_off_on_and_off_again_is_off(client, session_factory, cafe):
    owner, off = _owner(cafe), _ref()
    path = f"/auth/staff/{cafe['sari']}"
    await _save(client, owner, f"{path}/deactivate", None, off)
    await _save(client, owner, f"{path}/activate", None, _ref())
    again = await _save(client, owner, f"{path}/deactivate", None, off)
    assert again.status_code == 200 and again.json()["is_active"] is False
    [sari] = await _all(session_factory, cafe, Staff, Staff.id == cafe["sari"])
    assert sari.is_active is False


async def test_a_voucher_switched_off_on_and_off_again_is_off(client, session_factory, cafe):
    owner, off = _owner(cafe), _ref()
    made = await _save(client, owner, "/api/vouchers", {"kind": "amount_off", "value": "5000", "code": "NGOPI5"})
    path = f"/api/vouchers/{made.json()[0]['id']}"
    await _save(client, owner, path, {"is_active": False}, off, "PATCH")
    await _save(client, owner, path, {"is_active": True}, _ref(), "PATCH")
    assert (await _save(client, owner, path, {"is_active": False}, off, "PATCH")).status_code == 200
    [voucher] = await _all(session_factory, cafe, Voucher)
    assert voucher.is_active is False


async def test_an_owner_number_taken_off_and_added_again_is_there(client, session_factory, cafe):
    owner, ref = _owner(cafe), _ref()
    phone = "62812" + str(cafe["bid"].int)[-9:]
    body = {"name": "Ibu", "phone": phone}
    await _save(client, owner, "/api/business/owner-numbers", body, ref)
    await _save(client, owner, f"/api/business/owner-numbers/{phone}", None, _ref(), "DELETE")
    again = await _save(client, owner, "/api/business/owner-numbers", body, ref)
    assert again.status_code == 200
    now = await client.get("/api/business", headers=_auth(owner))
    assert [n["phone"] for n in now.json()["extra_owner_numbers"]] == [phone]


async def test_the_second_shift_with_the_same_drawer_money_opens_and_closes(client, session_factory, cafe):
    pos, opened, closed = cafe["pos"], _ref(), _ref()
    for n in (1, 2):
        a = await _save(client, pos, "/pos/shift/open", {"opening_float": "200000"}, opened)
        assert a.status_code == 201, a.text
        # Pressed again while it is open: the same shift, not refused.
        b = await _save(client, pos, "/pos/shift/open", {"opening_float": "200000"}, opened)
        assert b.status_code == 201 and b.json()["id"] == a.json()["id"]
        assert len(await _all(session_factory, cafe, Shift)) == n
        z = await _save(client, pos, "/pos/shift/close", {"counted_cash": "200000"}, closed)
        assert z.status_code == 200 and z.json()["id"] == a.json()["id"]
        y = await _save(client, pos, "/pos/shift/close", {"counted_cash": "200000"}, closed)
        assert y.status_code == 200 and y.json()["id"] == a.json()["id"]
        assert await _all(session_factory, cafe, Shift, Shift.closed_at.is_(None)) == []


async def _sale(client, c, **extra):
    r = await client.post("/pos/orders", headers=_auth(c["pos"]), json={
        "lines": [_line(c, item="roti")], "payments": [{"method": "cash", "amount": "15000"}], "order_type": "takeaway", **extra})
    assert r.status_code == 201, r.text
    return r.json()


async def test_a_slip_that_failed_again_is_queued_again(client, session_factory, cafe):
    order, ref = await _sale(client, cafe), _ref()
    job = (await _all(session_factory, cafe, PrintJob, PrintJob.order_id == order["id"]))[0].id
    for _ in range(2):
        async with session_factory() as s:
            await _set_tenant(s, cafe["bid"])
            await s.execute(update(PrintJob).where(PrintJob.id == job).values(status="failed"))
            await s.commit()
        r = await _save(client, cafe["pos"], f"/pos/print-jobs/{job}/retry", {}, ref)
        assert r.status_code == 200 and r.json()["status"] == "pending"
        [row] = await _all(session_factory, cafe, PrintJob, PrintJob.id == job)
        assert row.status == "pending"


async def test_sending_a_table_again_after_somebody_added_a_dish_needs_one_press(client, session_factory, cafe):
    pos, ref = cafe["pos"], _ref()
    line = {"item_id": str(cafe["roti"]), "quantity": "1"}
    o = (await _save(client, pos, "/pos/drafts", {"lines": [line], "order_type": "dine_in", "table_label": "7"})).json()
    sent = (await _save(client, pos, f"/pos/open-orders/{o['id']}/send", {"rev": o["rev"]}, ref)).json()
    more = (await _save(client, pos, f"/pos/open-orders/{o['id']}", {
        "rev": sent["rev"], "lines": [line], "order_type": "dine_in", "table_label": "7"}, method="PUT")).json()
    again = await _save(client, pos, f"/pos/open-orders/{o['id']}/send", {"rev": more["rev"]}, ref)
    assert again.status_code == 200, again.text
    assert again.json()["sent_batches"] == 2 and again.json()["unsent_count"] == 0


# ── Another person's save is their own ──────────────────────────────────────


async def test_another_cashier_is_not_given_the_first_ones_answer(client, session_factory, cafe):
    await _save(client, cafe["pos"], "/pos/shift/open", {"opening_float": "100000"})
    budi = create_token(business_id=str(cafe["bid"]), scope="pos", staff_id=str(cafe["owner"]))
    await _save(client, budi, "/pos/shift/open", {"opening_float": "100000"})
    body, ref = {"kind": "petty_cash", "amount": "20000", "reason": "es batu"}, _ref()
    first = await _save(client, cafe["pos"], "/pos/cash", body, ref)
    other = await _save(client, budi, "/pos/cash", body, ref)
    assert other.status_code == 409 and other.headers["X-Once"] == "conflict"
    assert other.headers["X-Once-At"] and "sudah tersimpan" in other.json()["detail"]
    mine = await _save(client, budi, "/pos/cash", body, _ref())
    assert mine.status_code == 201 and mine.json()["id"] != first.json()["id"]
    assert len(await _all(session_factory, cafe, CashMovement)) == 2


# ── The page can ask what became of a save ──────────────────────────────────


async def test_an_answer_given_again_says_when_it_was_stored(client, session_factory, cafe):
    owner, ref, body = _owner(cafe), _ref(), {"amount": "50000", "category": "gas"}
    await _save(client, owner, "/api/expenses", body, ref)
    again = await _save(client, owner, "/api/expenses", body, ref)
    at = datetime.fromisoformat(again.headers["X-Once-At"])
    assert again.headers["X-Once"] == "replayed"
    assert abs(datetime.now(timezone.utc) - at) < timedelta(minutes=1)
    # The owner's page and the till ask in the same words.
    for token, path in ((owner, "/api/once/"), (cafe["pos"], "/pos/once/")):
        said = await client.post(f"{path}{ref}/end", headers=_auth(token))
        assert datetime.fromisoformat(said.json()["at"]) == at
    other = await _make_cafe(session_factory, "Kedai Lain")
    assert (await client.post(f"/api/once/{ref}/end", headers=_auth(_owner(other)))).json()["at"] is None
    async with session_factory() as s:
        from app.models import Business

        await s.delete(await s.get(Business, other["bid"]))
        await s.commit()


async def test_after_the_page_said_it_did_not_arrive_a_late_copy_is_not_stored(client, session_factory, cafe):
    """The page asked, said "tidak masuk", and the person did it again. The first
    copy then still comes out of a slow network."""
    owner, ref, body = _owner(cafe), _ref(), {"amount": "50000", "category": "gas"}
    for _ in range(2):
        assert (await client.post(f"/api/once/{ref}/end", headers=_auth(owner))).json()["at"] is None
    late = await _save(client, owner, "/api/expenses", body, ref)
    assert late.status_code == 409 and late.headers["X-Once"] == "ended"
    assert await _all(session_factory, cafe, Expense) == []


async def test_the_browser_may_read_when_it_was(client):
    r = await client.get("/health", headers={"Origin": "http://localhost:3001"})
    assert "X-Once-At" in r.headers["access-control-expose-headers"]


# ── A sale that was undone, or paid by an earlier tap ───────────────────────


async def test_a_cancelled_or_refunded_sale_is_not_answered_as_paid(client, session_factory, cafe):
    for how in ("void", "refund"):
        ref = _ref()
        order = await _sale(client, cafe, client_ref=ref)
        undone = await _save(client, _owner(cafe), f"/api/orders/{order['id']}/{how}", {"manager_pin": "1234", "note": "dobel"})
        assert undone.status_code == 200, undone.text
        again = await client.post("/pos/orders", headers=_auth(cafe["pos"]), json={
            "lines": [_line(cafe, item="roti")], "payments": [{"method": "cash", "amount": "15000"}], "order_type": "takeaway", "client_ref": ref})
        assert again.status_code == 409 and again.headers["X-Once"] == "undone"
        assert ("dibatalkan" if how == "void" else "dikembalikan") in again.json()["detail"]
    assert len(await _all(session_factory, cafe, Order)) == 2


async def test_a_payment_answered_again_says_so_and_when(client, session_factory, cafe):
    ref = _ref()
    first = await _sale(client, cafe, client_ref=ref)
    body = {"lines": [_line(cafe, item="roti")], "payments": [{"method": "qris", "amount": "15000"}], "order_type": "takeaway", "client_ref": ref}
    again = await client.post("/pos/orders", headers=_auth(cafe["pos"]), json=body)
    assert again.headers["X-Once"] == "replayed"
    assert datetime.fromisoformat(again.headers["X-Once-At"]) == datetime.fromisoformat(first["sold_at"])
    # What is in the books is what the till is told, whatever was pressed now.
    assert [p["method"] for p in again.json()["payments"]] == ["cash"]
    assert [p.method for p in await _all(session_factory, cafe, Payment)] == ["cash"]

    held = (await _save(client, cafe["pos"], "/pos/drafts", {"lines": [{"item_id": str(cafe["roti"]), "quantity": "1"}], "order_type": "takeaway", "client_ref": _ref()})).json()
    pay = {"payments": [{"method": "cash", "amount": "15000"}], "rev": held["rev"], "client_ref": _ref()}
    a = await _save(client, cafe["pos"], f"/pos/tickets/{held['id']}/settle", pay)
    b = await _save(client, cafe["pos"], f"/pos/tickets/{held['id']}/settle", pay)
    assert a.headers["X-Once"] == "1" and b.headers["X-Once"] == "replayed" and b.headers["X-Once-At"]


async def test_an_order_held_twice_says_it_was_there(client, session_factory, cafe):
    body = {"lines": [{"item_id": str(cafe["roti"]), "quantity": "1"}], "order_type": "takeaway", "client_ref": _ref()}
    a = await _save(client, cafe["pos"], "/pos/drafts", body)
    b = await _save(client, cafe["pos"], "/pos/drafts", body)
    assert a.headers["X-Once"] == "1" and b.headers["X-Once"] == "replayed" and b.headers["X-Once-At"]


# ── The guest's phone ───────────────────────────────────────────────────────


async def test_a_phone_can_ask_whether_its_order_arrived(client, session_factory, cafe):
    ref, more = _ref(), _ref()
    path = f"/menu/{cafe['menu']}"
    assert (await client.get(f"{path}/sent/{ref}")).json() is None
    body = {"lines": [_line(cafe, item="roti")], "order_type": "dine_in", "table_label": "3", "client_ref": ref}
    placed = (await client.post(f"{path}/orders", json=body)).json()
    said = (await client.get(f"{path}/sent/{ref}")).json()
    assert said["id"] == placed["id"] and said["access_key"] == placed["access_key"] and said["lines"][0]["mine"]
    # A round added later is found by its own reference.
    added = await client.post(f"{path}/orders/{placed['id']}/lines", json={"key": placed["access_key"], "lines": [_line(cafe, item="roti", qty=2)], "client_ref": more})
    assert added.status_code == 200, added.text
    said = (await client.get(f"{path}/sent/{more}")).json()
    assert said["id"] == placed["id"] and said["access_key"] == placed["access_key"]


# ── What is kept, and for how long ──────────────────────────────────────────


async def test_no_phone_number_and_no_code_is_kept_but_the_answer_is_whole(client, session_factory, cafe):
    owner = _owner(cafe)
    number = "62812" + str(cafe["bid"].int)[-9:]
    order = await _sale(client, cafe)
    cases = [
        (owner, "/api/customers", {"name": "Pak Joko", "phone": "081299990000", "address": "Jl. Veteran 1"}, "POST"),
        (cafe["pos"], "/pos/customers", {"name": "Bu Sri", "phone": "081312341234"}, "POST"),
        (owner, "/api/suppliers", {"name": "Toko Beras", "phone": "081200001111"}, "POST"),
        (owner, "/api/vouchers", {"kind": "amount_off", "value": "5000", "count": 3, "prefix": "NGOPI"}, "POST"),
        (owner, "/api/business/owner-numbers", {"name": "Ibu", "phone": number}, "POST"),
        (cafe["pos"], f"/pos/orders/{order['id']}/receipt-choice", {"choice": "qr"}, "POST"),
    ]
    for token, path, body, method in cases:
        ref = _ref()
        first = await _save(client, token, path, body, ref, method)
        again = await _save(client, token, path, body, ref, method)
        assert first.status_code < 300 and again.json() == first.json(), (path, first.text, again.text)
    code = again.json()["receipt_code"]
    kept = "\n".join(await _logs(session_factory, cafe))
    codes = [v.code for v in await _all(session_factory, cafe, Voucher)]
    assert code and len(codes) == 3
    for secret in ("99990000", "12341234", "00001111", number[-9:], "Veteran", code, *codes):
        assert secret not in kept, secret


async def test_answers_older_than_a_week_go_also_when_nobody_saves(client, session_factory, cafe):
    from app.core.once import forget_old

    owner = _owner(cafe)
    old, new = _ref(), _ref()
    for ref in (old, new):
        await _save(client, owner, "/api/expenses", {"amount": "50000", "category": "gas"}, ref)
    async with session_factory() as s:
        await _set_tenant(s, cafe["bid"])
        first = (await s.execute(select(func.min(RequestLog.created_at)).where(RequestLog.channel == "once"))).scalar_one()
        long_ago = datetime.now(timezone.utc) - timedelta(days=8)
        await s.execute(update(RequestLog).where(RequestLog.channel == "once", RequestLog.created_at == first).values(created_at=long_ago))
        s.add(RequestLog(business_id=cafe["bid"], channel="whatsapp", raw_query="stok roti", latency_ms=1, status="ok", created_at=long_ago))
        await s.commit()
    await forget_old()
    assert len(await _logs(session_factory, cafe)) == 1
    assert len(await _all(session_factory, cafe, RequestLog, RequestLog.channel == "whatsapp")) == 1
    # A very old reference is a save of its own again, also before it was cleared away.
    assert (await _save(client, owner, "/api/expenses", {"amount": "50000", "category": "gas"}, old)).headers["X-Once"] == "1"


async def test_finding_an_answer_does_not_read_the_other_rows_of_the_week(client, session_factory, cafe):
    """The row is found by its key, so a busy week costs a save nothing."""
    from app.core.once import row_id

    ref = _ref()
    await _save(client, _owner(cafe), "/api/expenses", {"amount": "50000", "category": "gas"}, ref)
    [row] = await _all(session_factory, cafe, RequestLog, RequestLog.channel == "once")
    assert row.id == row_id(cafe["bid"], ref) < 0


async def test_another_photo_after_a_lost_answer_is_read(client, cafe):
    invoice = lambda who: {"document_type": "receipt", "supplier": who, "total": 60000, "date": "2026-12-01",  # noqa: E731
                           "items": [{"name": "Roti", "quantity": 10, "unit": "pcs", "unit_price": 6000, "total": 60000}]}
    owner, ref = _owner(cafe), _ref()
    photo = lambda b: {"image_base64": base64.b64encode(b"\xff\xd8\xff" + b * 400).decode(), "mime_type": "image/jpeg"}  # noqa: E731
    with (
        patch("app.whatsapp.storage.upload_receipt_image", new=AsyncMock(return_value="x/y.jpg")),
        patch("app.ai.vision.parse_business_document", new=AsyncMock(side_effect=[invoice("Toko A"), invoice("Toko B")])) as read,
    ):
        a = await _save(client, owner, "/api/receipts/scan", photo(b"a"), ref)
        same = await _save(client, owner, "/api/receipts/scan", photo(b"a"), ref)
        b = await _save(client, owner, "/api/receipts/scan", photo(b"b"), ref)
    assert a.status_code == same.status_code == b.status_code == 200, (a.text, b.text)
    assert same.json() == a.json() and read.await_count == 2   # the same photo is not read (and paid for) twice
    assert b.json()["parsed"]["supplier"] == "Toko B"


async def test_points_given_twice_on_purpose_count_twice(client, session_factory, cafe):
    """`X-Once: replayed` reaches the page, and once more is a new reference."""
    owner, customer = _owner(cafe), await _customer(session_factory, cafe)
    path, body = f"/api/customers/{customer}/points/adjust", {"points_delta": 50, "notes": "bonus"}
    ref = _ref()
    await _save(client, owner, path, body, ref)
    assert (await _save(client, owner, path, body, ref)).headers["X-Once"] == "replayed"
    twice = await _save(client, owner, path, body, _ref())
    assert Decimal(str(twice.json()["points_balance"])) == 100


async def test_once_more_is_only_offered_for_a_save_that_adds_something(client, session_factory, cafe):
    owner, add, off = _owner(cafe), _ref(), _ref()
    body, path = {"amount": "50000", "category": "gas"}, f"/auth/staff/{cafe['sari']}/deactivate"
    await _save(client, owner, "/api/expenses", body, add)
    await _save(client, owner, path, None, off)
    assert (await _save(client, owner, "/api/expenses", body, add)).headers.get("X-Once-Adds") == "1"
    ends = [(await client.post(f"/api/once/{ref}/end", headers=_auth(owner))).json() for ref in (add, off)]
    assert [e["adds"] for e in ends] == [True, False] and all(e["at"] for e in ends)


async def test_a_refund_whose_answer_was_lost_is_given_back_once(client, session_factory, cafe):
    order, ref = await _sale(client, cafe), _ref()
    path, body = f"/pos/orders/{order['id']}/refund", {"manager_pin": "1234", "note": "salah menu", "restock": True}
    first = await _save(client, cafe["pos"], path, body, ref)
    again = await _save(client, cafe["pos"], path, body, ref)
    assert first.status_code == again.status_code == 200 and again.headers["X-Once"] == "replayed"
    assert again.json() == first.json() and "X-Once-Adds" not in again.headers
    assert sorted(p.amount for p in await _all(session_factory, cafe, Payment)) == [Decimal(-15000), Decimal(15000)]


async def test_a_stock_count_pressed_again_does_not_put_back_what_was_sold_since(client, session_factory, cafe):
    owner, ref, path, body = _owner(cafe), _ref(), f"/api/items/{cafe['roti']}", {"current_stock": "25"}
    await _save(client, owner, path, body, ref, "PATCH")
    await _sale(client, cafe)
    again = await _save(client, owner, path, body, ref, "PATCH")
    assert again.status_code == 200 and again.headers["X-Once"] == "replayed"
    [roti] = await _all(session_factory, cafe, Item, Item.id == cafe["roti"])
    assert roti.current_stock == 24
    # Counted once more on purpose is a count of its own.
    await _save(client, owner, path, body, _ref(), "PATCH")
    [roti] = await _all(session_factory, cafe, Item, Item.id == cafe["roti"])
    assert roti.current_stock == 25


# ── After the second review ─────────────────────────────────────────────────


async def _press(client, token, path, body, ref, number, method="POST"):
    return await client.request(method, path, headers=_auth(token) | {"X-Client-Ref": ref, "X-Client-Try": str(number)}, json=body)


async def test_a_save_that_is_being_stored_right_now_is_not_called_lost(client, session_factory, cafe):
    """The page asks while the save is still being worked on: "ask again", never "tidak masuk"."""
    from app.core.once import _lock_key

    owner, ref = _owner(cafe), _ref()
    ctx = type("Ctx", (), {"business_id": cafe["bid"]})
    async with session_factory() as s:   # what a save holds for as long as it is being stored
        await s.execute(text("select pg_advisory_xact_lock(hashtextextended(:k, 0))"), _lock_key(ctx, ref))
        for token, path in ((owner, "/api/once/"), (cafe["pos"], "/pos/once/")):
            said = (await client.post(f"{path}{ref}/end", headers=_auth(token))).json()
            assert said["busy"] is True and said["at"] is None
    # Asking while it was busy did not end it: the save itself still goes through.
    assert (await _save(client, owner, "/api/expenses", {"amount": "50000", "category": "gas"}, ref)).status_code == 201
    said = (await client.post(f"/api/once/{ref}/end", headers=_auth(owner))).json()
    assert said["busy"] is False and said["at"]


async def test_a_table_whose_money_was_given_back_is_not_answered_as_paid(client, session_factory, cafe):
    for how, word in (("void", "dibatalkan"), ("refund", "dikembalikan")):
        held = (await _save(client, cafe["pos"], "/pos/drafts", {
            "lines": [{"item_id": str(cafe["roti"]), "quantity": "1"}], "order_type": "dine_in", "table_label": "7"})).json()
        pay = {"payments": [{"method": "cash", "amount": "15000"}], "rev": held["rev"], "client_ref": _ref()}
        path = f"/pos/tickets/{held['id']}/settle"
        assert (await _save(client, cafe["pos"], path, pay)).status_code == 200
        undone = await _save(client, _owner(cafe), f"/api/orders/{held['id']}/{how}", {"manager_pin": "1234", "note": "salah meja"})
        assert undone.status_code == 200, undone.text
        again = await _save(client, cafe["pos"], path, pay)
        assert again.status_code == 409 and again.headers["X-Once"] == "undone", again.text
        assert word in again.json()["detail"] and "belum lunas" in again.json()["detail"]


async def test_a_stored_answer_cannot_be_read_in_the_log(client, session_factory, cafe):
    """The row itself, not only its hex: read as text it says nothing."""
    owner = _owner(cafe)
    await _save(client, owner, "/api/customers", {"name": "Pak Joko", "phone": "081299990000"}, _ref())
    await _save(client, owner, "/api/vouchers", {"kind": "amount_off", "value": "5000", "code": "NGOPI5"}, _ref())
    rows = [json.loads(r) for r in await _logs(session_factory, cafe)]
    assert len(rows) == 2
    for row in rows:
        plain = bytes.fromhex(row["body"])
        assert len(plain) > 50
        for word in (b"Joko", b"99990000", b"NGOPI5", b"id", b'":'):
            assert word not in plain[:40] and (len(word) < 3 or word not in plain), word


async def test_the_clearing_of_old_answers_starts_with_the_server():
    """Without it the rows of a quiet café would stay for good."""
    from app import main

    began = asyncio.Event()

    async def clearing():
        began.set()
        await asyncio.Event().wait()

    with patch.object(main, "forget_old_forever", clearing):
        async with main.app.router.lifespan_context(main.app):
            await asyncio.wait_for(began.wait(), 5)


async def test_a_late_copy_of_closing_the_shift_leaves_the_next_one_open(client, session_factory, cafe):
    """Pressed, hung in the network, pressed again and stored; the next shift is
    opened; then the first copy arrives."""
    pos, closed = cafe["pos"], _ref()
    first = (await _save(client, pos, "/pos/shift/open", {"opening_float": "200000"}, _ref())).json()
    body = {"counted_cash": "200000", "shift_id": first["id"]}
    assert (await _press(client, pos, "/pos/shift/close", body, closed, 2)).status_code == 200
    second = (await _save(client, pos, "/pos/shift/open", {"opening_float": "200000"}, _ref())).json()
    for late in (
        await _press(client, pos, "/pos/shift/close", body, closed, 1),
        await _save(client, pos, "/pos/shift/close", body, closed),              # known by the name of the shift alone
        await _press(client, pos, "/pos/shift/close", {"counted_cash": "200000"}, closed, 1),   # or by the press alone
    ):
        assert late.status_code == 409 or late.json()["id"] == first["id"]
        assert (await client.get("/pos/shift", headers=_auth(pos))).json()["id"] == second["id"]
    # Another reference, from a form that still shows the first shift.
    stale = await _press(client, pos, "/pos/shift/close", body, _ref(), 1)
    assert stale.status_code == 409 and stale.json()["detail"] == "Shift ini sudah ditutup"
    assert len(await _all(session_factory, cafe, Shift, Shift.closed_at.is_(None))) == 1
    # The one that is meant closes, also from an older page that does not name it.
    assert (await _save(client, pos, "/pos/shift/close", {"counted_cash": "200000"}, _ref())).json()["id"] == second["id"]


async def test_a_late_copy_of_opening_the_shift_opens_no_new_one(client, session_factory, cafe):
    pos, opened = cafe["pos"], _ref()
    await _press(client, pos, "/pos/shift/open", {"opening_float": "200000"}, opened, 2)
    await _save(client, pos, "/pos/shift/close", {"counted_cash": "200000"}, _ref())
    await _press(client, pos, "/pos/shift/open", {"opening_float": "200000"}, opened, 1)
    assert await _all(session_factory, cafe, Shift, Shift.closed_at.is_(None)) == []


async def test_a_late_copy_of_switching_somebody_off_leaves_them_on(client, session_factory, cafe):
    owner, off, path = _owner(cafe), _ref(), f"/auth/staff/{cafe['sari']}"

    async def on():
        [sari] = await _all(session_factory, cafe, Staff, Staff.id == cafe["sari"])
        return sari.is_active

    await _press(client, owner, f"{path}/deactivate", None, off, 2)
    await _press(client, owner, f"{path}/activate", None, _ref(), 1)
    late = await _press(client, owner, f"{path}/deactivate", None, off, 1)
    assert late.headers["X-Once"] == "replayed" and await on() is True
    # Pressed once more by a person is a later press, and counts.
    await _press(client, owner, f"{path}/deactivate", None, off, 3)
    assert await on() is False


async def test_the_guest_is_told_when_the_order_was_paid_or_cancelled(client, session_factory, cafe):
    """Somebody who sat for five hours has only just paid."""
    async def order(table):
        return (await client.post(f"/menu/{cafe['menu']}/orders", json={
            "lines": [_line(cafe, item="roti")], "order_type": "dine_in", "table_label": table, "client_ref": _ref()})).json()

    paid, cancelled = await order("3"), await order("4")
    assert paid["closed_at"] is None
    async with session_factory() as s:
        await _set_tenant(s, cafe["bid"])
        for o in (paid, cancelled):
            await s.execute(text("update orders set created_at = created_at - interval '5 hours', sold_at = sold_at - interval '5 hours' where id = :i"), {"i": o["id"]})
        await s.commit()
    due = (await client.get(f"/pos/open-orders/{paid['id']}", headers=_auth(cafe["pos"]))).json()
    r = await _save(client, cafe["pos"], f"/pos/tickets/{paid['id']}/settle", {"payments": [{"method": "cash", "amount": "15000"}], "rev": due["rev"], "client_ref": _ref()})
    assert r.status_code == 200, r.text
    r = await _save(client, cafe["pos"], f"/pos/tickets/{cancelled['id']}/cancel", {"reason": "habis"})
    assert r.status_code == 200, r.text
    for o in (paid, cancelled):
        now = (await client.get(f"/menu/{cafe['menu']}/orders/{o['id']}", params={"key": o["access_key"]})).json()
        age = datetime.now(timezone.utc) - datetime.fromisoformat(now["closed_at"])
        assert age < timedelta(minutes=1), (now["stage"], now["closed_at"])
        assert datetime.now(timezone.utc) - datetime.fromisoformat(now["placed_at"]) > timedelta(hours=4)


# ── After the third review: asking is the end, whatever the answer was ───────


async def test_a_copy_of_a_middle_press_opens_no_new_shift(client, session_factory, cafe):
    """Press 1 is stored, press 2 hangs. Press 3 is answered, or the page asks;
    the day ends; then press 2 arrives."""
    pos = cafe["pos"]
    for how in ("third press", "asked"):
        opened, body = _ref(), {"opening_float": "200000"}
        assert (await _press(client, pos, "/pos/shift/open", body, opened, 1)).status_code == 201
        if how == "asked":
            assert (await client.post(f"/pos/once/{opened}/end", headers=_auth(pos))).json()["at"]
        else:
            assert (await _press(client, pos, "/pos/shift/open", body, opened, 3)).headers["X-Once"] == "replayed"
        await _save(client, pos, "/pos/shift/close", {"counted_cash": "200000"}, _ref())
        await _press(client, pos, "/pos/shift/open", body, opened, 2)
        assert await _all(session_factory, cafe, Shift, Shift.closed_at.is_(None)) == [], how


async def test_a_copy_after_the_question_switches_nobody_off(client, session_factory, cafe):
    owner, off, path = _owner(cafe), _ref(), f"/auth/staff/{cafe['sari']}"
    await _press(client, owner, f"{path}/deactivate", None, off, 1)
    first = (await client.post(f"/api/once/{off}/end", headers=_auth(owner))).json()
    await _press(client, owner, f"{path}/activate", None, _ref(), 1)
    late = await _press(client, owner, f"{path}/deactivate", None, off, 2)
    assert late.status_code == 409 and late.headers["X-Once"] == "ended"
    [sari] = await _all(session_factory, cafe, Staff, Staff.id == cafe["sari"])
    assert sari.is_active is True
    # Asked once more: still the same answer, with the same time.
    assert (await client.post(f"/api/once/{off}/end", headers=_auth(owner))).json() == first


async def _end_order(client, c, ref):
    r = await client.post(f"/pos/orders/by-ref/{ref}/end", headers=_auth(c["pos"]))
    assert r.status_code == 200, r.text
    return r.json()


async def test_a_payment_called_not_arrived_is_not_stored_afterwards(client, session_factory, cafe):
    """The till says "tidak masuk" and empties the order; the guest pays again."""
    ref = _ref()
    body = {"lines": [_line(cafe, item="roti")], "payments": [{"method": "cash", "amount": "15000"}], "order_type": "takeaway", "client_ref": ref}
    [before] = await _all(session_factory, cafe, Item, Item.id == cafe["roti"])
    for _ in range(2):
        assert await _end_order(client, cafe, ref) is None
    late = await client.post("/pos/orders", headers=_auth(cafe["pos"]), json=body)
    assert late.status_code == 409 and late.headers["X-Once"] == "ended", late.text
    assert await _all(session_factory, cafe, Order) == [] and await _all(session_factory, cafe, PrintJob) == []
    [roti] = await _all(session_factory, cafe, Item, Item.id == cafe["roti"])
    assert roti.current_stock == before.current_stock
    assert (await _sale(client, cafe, client_ref=_ref()))["id"]


async def test_a_payment_that_did_arrive_is_told_and_stays_one(client, session_factory, cafe):
    ref = _ref()
    paid = await _sale(client, cafe, client_ref=ref)
    said = await _end_order(client, cafe, ref)
    assert said["id"] == paid["id"] and said["status"] == "completed"
    again = await _sale(client, cafe, client_ref=ref)
    assert again["id"] == paid["id"] and len(await _all(session_factory, cafe, Order)) == 1


async def test_a_table_is_not_paid_by_a_copy_that_was_called_not_arrived(client, session_factory, cafe):
    held = (await _save(client, cafe["pos"], "/pos/drafts", {
        "lines": [{"item_id": str(cafe["roti"]), "quantity": "1"}], "order_type": "dine_in", "table_label": "7"})).json()
    pay = {"payments": [{"method": "cash", "amount": "15000"}], "rev": held["rev"], "client_ref": _ref()}
    path = f"/pos/tickets/{held['id']}/settle"
    assert await _end_order(client, cafe, pay["client_ref"]) is None
    late = await client.post(path, headers=_auth(cafe["pos"]), json=pay)
    assert late.status_code == 409 and late.headers["X-Once"] == "ended", late.text
    assert await _all(session_factory, cafe, Payment) == []
    assert (await client.post(path, headers=_auth(cafe["pos"]), json=pay | {"client_ref": _ref()})).status_code == 200


async def test_a_held_order_that_was_asked_about_is_not_held_or_sent_afterwards(client, session_factory, cafe):
    pos, ref = cafe["pos"], _ref()
    body = {"lines": [{"item_id": str(cafe["roti"]), "quantity": "1"}], "order_type": "dine_in", "table_label": "7", "client_ref": ref}
    assert await _end_order(client, cafe, ref) is None
    late = await client.post("/pos/drafts", headers=_auth(pos), json=body)
    assert late.status_code == 409 and late.headers["X-Once"] == "ended", late.text
    assert await _all(session_factory, cafe, Order) == []
    # Held by the first press, then sent by a second one that hangs; the till
    # has asked meanwhile, so the kitchen gets nothing any more.
    body["client_ref"] = _ref()
    held = (await client.post("/pos/drafts", headers=_auth(pos), json=body)).json()
    assert (await _end_order(client, cafe, body["client_ref"]))["id"] == held["id"]
    await client.post("/pos/drafts", headers=_auth(pos), json=body | {"send": True})
    assert await _all(session_factory, cafe, PrintJob) == []
    now = (await client.get(f"/pos/open-orders/{held['id']}", headers=_auth(pos))).json()
    assert now["unsent_count"] == 1 and now["sent_batches"] == 0


async def test_another_cafe_cannot_end_this_ones_payment(client, session_factory, cafe):
    from app.models import Business

    other, ref = await _make_cafe(session_factory, "Kedai Lain"), _ref()
    assert await _end_order(client, other, ref) is None
    assert (await _sale(client, cafe, client_ref=ref))["id"]
    assert (await client.post(f"/pos/orders/by-ref/{ref}/end")).status_code == 401
    async with session_factory() as s:
        await s.delete(await s.get(Business, other["bid"]))
        await s.commit()
