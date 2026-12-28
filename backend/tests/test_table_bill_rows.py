"""The unpaid table bill of a later round: "Pesanan sebelumnya" and "Pesanan ini" always make the Subtotal under them,
whatever happened to the rounds before, in the café's language, and each row fits on one line of the paper.
Every figure is worked out by hand. Needs the local Postgres (roadmap §2). No skip marker.
"""
from decimal import Decimal as D

import pytest
from sqlalchemy import update

from app.models import Business
from tests.test_one_price import (  # noqa: F401 (fixtures)
    KOPI, L, _add, _auth, _cancel, _db, _docs, _ok, _open, _price, _promo, _rupiah, _till, client, engine, session_factory, shop,
)
from tests.test_receipt_content import _paper_lines

WORDS = {"id": ("Pesanan sebelumnya", "Pesanan ini", "TOTAL SEMENTARA", "Diskon"), "en": ("Earlier rounds", "This round", "RUNNING TOTAL", "Discount")}


async def _language(session_factory, c, lang):
    await _db(session_factory, c, lambda s: s.execute(update(Business).where(Business.id == c["bid"]).values(language_preference=lang)))


async def _last_bill(session_factory, c, bill):
    """(rows by name, sum of the items) of the newest table bill; every money row stands on one line at 80 and at 58 mm."""
    doc = (await _docs(session_factory, c, bill["id"], "nota"))[-1]
    rows = {b["left"]: b["right"] for b in doc["blocks"] if b["t"] in ("kv", "total") and "Rp" in b["right"]}
    for columns in (48, 32):
        paper = _paper_lines(doc, columns)
        for left, right in rows.items():
            assert any(line.startswith(left) and line.rstrip().endswith(right) for line in paper), (columns, left, paper)
    return {k: _rupiah(v) for k, v in rows.items()}, sum(_rupiah(b["amount"]) for b in doc["blocks"] if b["t"] == "item_priced")


@pytest.mark.parametrize("lang", ["id", "en"])
async def test_the_two_rows_make_the_subtotal_after_promo_discount_cancel_and_move(client, session_factory, shop, lang):
    """Round 1: 2 nasi 70.000 (promo 10%), kopi 20.000 (4.000 off), teh 15.000. The teh is cancelled: 90.000 stands.
    The table moves and orders 1 nasi 35.000 and 2 teh 30.000 (5.000 off): 65.000. Subtotal 155.000 − diskon 9.000 −
    promo 10.500 = 135.500 · PB1 13.550 = 149.050. Then only a kopi: 155.000 came before, 20.000 now, 175.000."""
    c = shop
    before, now, total, off = WORDS[lang]
    await _language(session_factory, c, lang)
    await _promo(session_factory, c, name="Nasi 10%", kind="percent_off", value=D("0.10"), item="nasi")
    bill = await _open(client, c, L("nasi", 2), {**KOPI, "off": 4000}, L("teh"), pin="1234")
    rows, items = await _last_bill(session_factory, c, bill)
    assert before not in rows and items == rows["Subtotal"] == 105000
    bill = await _cancel(client, c, bill, "Teh")
    bill = await _ok(await client.put(f"/pos/open-orders/{bill['id']}", headers=_auth(c["pos"]), json={
        "rev": bill["rev"], "lines": [_till(c, L("nasi")), _till(c, L("teh", 2, off=5000))], "table_label": "Teras 13",
        "send": True, "manager_pin": "1234"}))
    rows, items = await _last_bill(session_factory, c, bill)
    assert (rows[before], rows[now], items, rows["Subtotal"], rows[off], rows["Promo"], rows[total]) == \
        (90000, 65000, 65000, 155000, -9000, -10500, 149050)
    assert D(bill["total"]) == 149050
    bill = await _add(client, c, bill, KOPI)
    rows, items = await _last_bill(session_factory, c, bill)
    assert (rows[before], rows[now], items, rows["Subtotal"]) == (155000, 20000, 20000, 175000)


@pytest.mark.parametrize("lang", ["id", "en"])
async def test_large_amounts_keep_their_line(client, session_factory, shop, lang):
    """Nasi at 45.000.000: 90.000.000 came before, 135.000.000 now, 225.000.000 together."""
    c = shop
    before, now, *_ = WORDS[lang]
    await _language(session_factory, c, lang)
    await _price(session_factory, c, "nasi", 45_000_000)
    bill = await _add(client, c, await _open(client, c, L("nasi", 2)), L("nasi", 3))
    rows, _ = await _last_bill(session_factory, c, bill)
    assert (rows[before], rows[now], rows["Subtotal"]) == (90_000_000, 135_000_000, 225_000_000)
