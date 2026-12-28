"""The same save arriving twice is stored once (X-Client-Ref).

The café's connection drops after the server stored something and before the
answer came back; the person presses the button again. Payments and guest
orders always had their own `client_ref`. Everything else gets the same promise
here, for every writing route at once.

Needs the local Postgres (roadmap §2). No skip marker: unreachable DB fails.
"""
import asyncio
import json
import uuid

import pytest
from sqlalchemy import func, select, text

from app.core.security import create_token
from app.main import app
from app.models import CashMovement, Customer, Expense, Item, Order, PointsMovement, RequestLog, Shift, Staff
from tests.test_service_journey import (  # noqa: F401  (fixtures)
    _auth, _set_tenant, cafe, client, engine, session_factory,
)


def _ref():
    return uuid.uuid4().hex


def _owner(c):
    return create_token(business_id=str(c["bid"]), scope="owner", staff_id=str(c["owner"]))


async def _count(session_factory, c, model):
    async with session_factory() as s:
        await _set_tenant(s, c["bid"])
        return (await s.execute(select(func.count()).select_from(model).where(model.business_id == c["bid"]))).scalar_one()


async def _customer(session_factory, c):
    async with session_factory() as s:
        await _set_tenant(s, c["bid"])
        row = Customer(business_id=c["bid"], name="Bu Ani")
        s.add(row)
        await s.commit()
        return row.id


async def _save(client, token, path, body, ref=None, method="POST"):
    headers = _auth(token) | ({"X-Client-Ref": ref} if ref else {})
    return await client.request(method, path, headers=headers, json=body)


CASES = {
    "expense": (Expense, "/api/expenses", {"amount": "50000", "category": "gas"}),
    "item": (Item, "/api/items", {"name": "Es Teh", "unit": "gelas", "sell_price": "5000", "current_stock": "10"}),
    "staff": (Staff, "/auth/staff", {"name": "Rina", "pin": "9876", "role": "staff"}),
    "customer": (Customer, "/api/customers", {"name": "Pak Joko"}),
}


@pytest.mark.parametrize("case", CASES)
async def test_the_same_save_twice_is_stored_once(client, session_factory, cafe, case):
    model, path, body = CASES[case]
    before = await _count(session_factory, cafe, model)
    owner, ref = _owner(cafe), _ref()
    first = await _save(client, owner, path, body, ref)
    again = await _save(client, owner, path, body, ref)
    assert first.status_code in (200, 201), first.text
    assert again.status_code == first.status_code and again.json() == first.json()
    assert again.headers["X-Once"] == "replayed" and first.headers["X-Once"] == "1"
    assert await _count(session_factory, cafe, model) == before + 1


async def test_points_and_paper_sales_too(client, session_factory, cafe):
    owner, customer = _owner(cafe), await _customer(session_factory, cafe)
    from datetime import datetime, timezone

    paper = {"sold_at": datetime.now(timezone.utc).isoformat(), "staff_id": str(cafe["sari"]),
             "lines": [{"item_id": str(cafe["roti"]), "quantity": "1"}]}
    for path, body, model in [
        (f"/api/customers/{customer}/points/adjust", {"points_delta": 50, "notes": "bonus"}, PointsMovement),
        ("/api/backdated-sales", paper, Order),
    ]:
        ref = _ref()
        answers = [await _save(client, owner, path, body, ref) for _ in range(3)]
        assert {a.status_code for a in answers} <= {200, 201}, answers[0].text
        assert await _count(session_factory, cafe, model) == 1


async def test_both_presses_on_their_way_at_the_same_moment(client, session_factory, cafe):
    ref = _ref()
    answers = await asyncio.gather(*[
        _save(client, _owner(cafe), "/api/expenses", {"amount": "50000", "category": "gas"}, ref) for _ in range(4)
    ])
    assert {a.status_code for a in answers} == {201} and len({a.json()["id"] for a in answers}) == 1
    assert await _count(session_factory, cafe, Expense) == 1


async def test_the_till_shift_and_cash(client, session_factory, cafe):
    pos = cafe["pos"]
    for path, body, model in [
        ("/pos/shift/open", {"opening_float": "100000"}, Shift),
        ("/pos/cash", {"kind": "petty_cash", "amount": "20000", "reason": "es batu"}, CashMovement),
    ]:
        ref = _ref()
        a, b = await _save(client, pos, path, body, ref), await _save(client, pos, path, body, ref)
        assert a.status_code == b.status_code == 201, (a.text, b.text)
        assert a.json()["id"] == b.json()["id"]
        assert await _count(session_factory, cafe, model) == 1


async def test_changed_after_a_lost_answer_says_so_and_stores_nothing(client, session_factory, cafe):
    owner, ref = _owner(cafe), _ref()
    await _save(client, owner, "/api/expenses", {"amount": "50000", "category": "gas"}, ref)
    changed = await _save(client, owner, "/api/expenses", {"amount": "60000", "category": "gas"}, ref)
    assert changed.status_code == 409 and changed.headers["X-Once"] == "conflict"
    assert "sudah tersimpan" in changed.json()["detail"]
    assert await _count(session_factory, cafe, Expense) == 1


async def test_a_refused_save_leaves_the_reference_free(client, session_factory, cafe):
    owner, ref = _owner(cafe), _ref()
    refused = await _save(client, owner, "/api/expenses", {"amount": "50000", "category": "gas", "occurred_on": "2099-01-01"}, ref)
    assert refused.status_code == 422
    assert (await _save(client, owner, "/api/expenses", {"amount": "50000", "category": "gas"}, ref)).status_code == 201


async def test_an_old_page_without_a_reference_works_as_before(client, session_factory, cafe):
    owner = _owner(cafe)
    for _ in range(2):
        assert (await _save(client, owner, "/api/expenses", {"amount": "50000", "category": "gas"})).status_code == 201
    assert await _count(session_factory, cafe, Expense) == 2


async def test_a_nonsense_reference_is_ignored_and_another_cafe_never_sees_it(client, session_factory, cafe):
    from tests.test_service_journey import _make_cafe

    owner = _owner(cafe)
    for _ in range(2):
        assert (await _save(client, owner, "/api/expenses", {"amount": "1000", "category": "gas"}, "a b;c")).status_code == 201
    other, ref = await _make_cafe(session_factory, "Kedai Lain"), _ref()
    a = await _save(client, owner, "/api/expenses", {"amount": "1000", "category": "gas"}, ref)
    b = await _save(client, _owner(other), "/api/expenses", {"amount": "1000", "category": "gas"}, ref)
    assert a.status_code == b.status_code == 201 and a.json()["id"] != b.json()["id"]
    async with session_factory() as s:
        from app.models import Business

        await s.delete(await s.get(Business, other["bid"]))
        await s.commit()


async def test_no_pin_and_no_device_link_is_kept_in_the_log(client, session_factory, cafe):
    owner = _owner(cafe)
    await _save(client, owner, "/auth/staff", {"name": "Rina", "pin": "9876", "role": "staff"}, _ref())
    link = await _save(client, owner, "/auth/menu-link", None, _ref())
    pair = await _save(client, owner, "/auth/pos-pairing", None, _ref())
    token = await _save(client, owner, "/api/printers/front/token", None, _ref())
    assert link.status_code == pair.status_code == token.status_code == 200
    async with session_factory() as s:
        await _set_tenant(s, cafe["bid"])
        kept = (await s.execute(select(RequestLog).where(RequestLog.channel == "once"))).scalars().all()
    assert [r.path for r in kept] == ["POST /auth/staff"]
    assert "9876" not in kept[0].raw_query


async def test_delete_and_empty_answers(client, session_factory, cafe):
    owner, ref = _owner(cafe), _ref()
    await _save(client, owner, "/api/business/owner-numbers", {"name": "Ibu", "phone": "0812 3456 7890"})
    a = await _save(client, owner, "/api/business/owner-numbers/6281234567890", None, ref, "DELETE")
    b = await _save(client, owner, "/api/business/owner-numbers/6281234567890", None, ref, "DELETE")
    assert a.status_code == b.status_code == 200, (a.text, b.text)


# Writing routes that do not remember answers, each with the reason.
WITHOUT = {
    "/auth/request-otp": "before login",
    "/auth/verify-otp": "before login",
    "/auth/login-pin": "before login",
    "/auth/register": "before login; a phone number can only be registered once",
    "/auth/pos-pairing": "makes a link, stores nothing",
    "/auth/pos-pairing/reset": "the answer is a secret link; pressing again retires one more generation",
    "/auth/menu-link": "makes a link, stores nothing",
    "/api/printers/{printer}/token": "the answer is a secret token; stores nothing",
    "/api/printers/{printer}/test": "asks for a test ticket",
    "/pos/login": "before login",
    "/pos/quote": "stores nothing",
    "/menu/{menu_token}/orders": "has its own client_ref",
    "/menu/{menu_token}/orders/{order_id}/lines": "has its own client_ref",
    "/menu/{menu_token}/quote": "stores nothing",
    "/api/whatsapp/pair": "asks the gateway for a code, stores nothing",
    "/webhooks/whatsapp": "WhatsApp; repeats are known by message id",
    "/webhooks/gateway": "WhatsApp; repeats are known by message id",
}


def _writing_routes():
    def walk(routes):
        for r in routes:
            inner = getattr(r, "routes", None) or getattr(getattr(r, "original_router", None), "routes", None)
            if inner:
                yield from walk(inner)
            elif getattr(r, "methods", None) and r.methods & {"POST", "PATCH", "PUT", "DELETE"}:
                yield r

    return list(walk(app.routes))


def test_every_writing_route_is_covered_or_named_here():
    """A new writing route is safe to repeat, or this list says why not."""
    from app.core.once import remembers

    routes = _writing_routes()
    assert len(routes) > 70
    missing = sorted(
        r.path for r in routes
        if not remembers(r.endpoint) and r.path not in WITHOUT and not r.path.startswith("/print/agent/")
    )
    assert missing == []


@pytest.mark.parametrize("path, body, says", [
    ("/api/items", {"name": "Kopi", "unit": "gelas", "sell_price": "99999999999"}, "terlalu besar"),
    ("/api/items", {"name": "Kopi\u0000Susu", "unit": "gelas"}, "tidak bisa disimpan"),
    ("/api/items", {"name": "\ud83d", "unit": "gelas"}, "tidak bisa disimpan"),
])
async def test_what_cannot_be_stored_is_not_called_trouble_with_the_server(client, session_factory, cafe, path, body, says):
    """"Tunggu sebentar" would have the owner press Simpan for ever."""
    before = await _count(session_factory, cafe, Item)
    headers = _auth(_owner(cafe)) | {"X-Client-Ref": _ref(), "Content-Type": "application/json"}
    r = await client.post(path, headers=headers, content=json.dumps(body))
    assert r.status_code == 422 and says in r.json()["detail"], r.text
    assert await _count(session_factory, cafe, Item) == before
