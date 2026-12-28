"""siap-batal-4 — a supplier paid from the drawer is named beside the profit.

"Bayar supplier" at the till takes the money out of the drawer, but it is an
expense only once its nota is recorded: otherwise a photographed nota counts
twice. That stays. The owner read "Laba bersih" without knowing it, so the
amount now stands beside the profit, and no figure changes.

Needs the local Postgres (roadmap §2). No skip marker: unreachable DB fails.
"""
from decimal import Decimal as D

import pytest
from sqlalchemy import text

from app.jobs.summary import build_summary
from app.models import Business
from app.services.suppliers import create_supplier
from tests.test_cancelled_bills import _sell
from tests.test_prep_routing import _owner
from tests.test_service_journey import _auth, _set_tenant, cafe, client, engine, session_factory  # noqa: F401  (fixtures)


@pytest.fixture
async def paid(session_factory, client, cafe):  # noqa: F811
    async with session_factory() as s:
        await _set_tenant(s, cafe["bid"])
        supplier = await create_supplier(s, cafe["bid"], name="Pak Udin")
        await s.commit()

    async def pay(kind, amount, **kw):
        r = await client.post("/pos/cash", headers=_auth(cafe["pos"]), json={"kind": kind, "amount": amount, "reason": "susu", **kw})
        assert r.status_code == 201, r.text

    return lambda amount, **kw: pay("supplier_payment", amount, supplier_id=str(supplier.id), **kw), lambda amount: pay("petty_cash", amount)


async def _read(session_factory, client, c, lang="id"):  # noqa: F811
    months = (await client.get("/api/pnl?months=3", headers=_owner(c))).json()
    async with session_factory() as s:
        await _set_tenant(s, c["bid"])
        biz = await s.get(Business, c["bid"])
        biz.language_preference = lang
        return months, await build_summary(s, biz)


@pytest.mark.parametrize(("lang", "said"), [
    ("id", "Dibayar ke supplier dari laci: Rp 210.000. Baru dihitung sebagai pengeluaran kalau notanya dicatat."),
    ("en", "Paid to suppliers from the drawer: Rp 210,000. It counts as an expense once its receipt is recorded."),
])
async def test_it_is_said_and_no_figure_changes(session_factory, client, cafe, paid, lang, said):  # noqa: F811
    supplier, petty = paid
    await _sell(client, cafe, 20)
    await petty(25000)
    before, message = await _read(session_factory, client, cafe, lang)
    assert before[-1] | {"month": ""} == {"month": "", "revenue": 300000.0, "expenses": 25000.0, "net": 275000.0, "supplier_paid": 0.0}
    assert "supplier" not in message.lower()
    await supplier(150000)
    await supplier(60000)
    await supplier(999000, via="transfer")            # not from the drawer
    after, told = await _read(session_factory, client, cafe, lang)
    assert after[-1] == before[-1] | {"supplier_paid": 210000.0} and after[:-1] == before[:-1]
    lines = told.split("\n")
    assert lines[lines.index(said) - 1].startswith("Laba bersih: *Rp 275.000*" if lang == "id" else "Net profit: *Rp 275,000*"), told
    assert [l for l in lines if l != said] == message.split("\n")


async def test_only_this_month_and_only_today(session_factory, client, cafe, paid):  # noqa: F811
    supplier, _petty = paid
    await _sell(client, cafe, 1)
    await supplier(70000)
    async with session_factory() as s:
        await _set_tenant(s, cafe["bid"])
        await s.execute(text("update cash_movements set occurred_at = occurred_at - interval '40 days'"))
        await s.commit()
    months, message = await _read(session_factory, client, cafe)
    assert [m["supplier_paid"] for m in months] == [0.0, 0.0, 0.0] and "supplier" not in message
    # Said also on a day without any expense.
    await supplier(D(80000).to_eng_string())
    months, message = await _read(session_factory, client, cafe)
    assert months[-1]["supplier_paid"] == 80000.0 and "Dibayar ke supplier dari laci: Rp 80.000." in message and "Laba bersih" not in message
