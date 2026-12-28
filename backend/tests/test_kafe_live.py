"""scripts/kafe_live.py, the owner's tool for the go-live day (siap-pindah).

Everything runs on the local database inside one transaction that is rolled back, on two cafes
made here. The whole tool against a copy with a month of sales, and a day of trading after it, is
siap-live/checks/pindah/hapus.py.

Needs the local Postgres (roadmap §2). No skip marker: unreachable DB fails.
"""
import importlib.util
import sys
import uuid
from datetime import datetime, timedelta
from pathlib import Path

import pytest

from app.jobs.backup import source_url
from tests.test_cadangan import cadangan  # noqa: F401
from tests.test_restore_drill import drill_module

ROOT = Path(__file__).resolve().parents[2]


@pytest.fixture
def tool(cadangan, monkeypatch):  # noqa: F811
    spec = importlib.util.spec_from_file_location("kafe_live", ROOT / "scripts" / "kafe_live.py")
    module = importlib.util.module_from_spec(spec)
    monkeypatch.setattr(sys, "path", list(sys.path))
    spec.loader.exec_module(module)
    monkeypatch.setattr(cadangan, "last_proven", lambda: datetime.now())
    return module


async def a_cafe(conn, name: str, sales: int = 2, typed_at_the_till: int = 0) -> dict:
    cafe = {"phone": f"6289{uuid.uuid4().int % 10**10:010d}", "name": name}
    me = cafe["id"] = await conn.fetchval("insert into businesses (name, owner_phone) values ($1, $2) returning id", name, cafe["phone"])
    staff = await conn.fetchval("insert into staff (business_id, name, pin_hash, role) values ($1, 'Sari', 'x', 'staff') returning id", me)
    cafe["item"] = await conn.fetchval("insert into items (business_id, name, unit, sell_price, current_stock) values ($1, 'Kopi', 'cup', 18000, 7) returning id", me)
    await conn.execute("insert into customers (business_id, name, phone) values ($1, 'Contoh', '628120000001')", me)
    await conn.execute("insert into stock_movements (business_id, item_id, qty_delta, reason) values ($1, $2, 7, 'correction')", me, cafe["item"])
    for n in range(sales):
        await conn.execute("insert into orders (business_id, staff_id, status, order_type, subtotal, total, client_ref) values ($1, $2, 'completed', 'takeaway', 18000, 18000, $3)",
                           me, staff, f"ref-{n}-{me}" if n < typed_at_the_till else None)
    return cafe


@pytest.fixture
async def two():
    conn = await drill_module.connect(source_url())
    outer = conn.transaction()
    await outer.start()
    yield conn, await a_cafe(conn, "Kafe Asli"), await a_cafe(conn, "Kafe Demo")
    await outer.rollback()
    await conn.close()


async def left(conn, cafe) -> tuple:
    return tuple(await conn.fetchrow(
        "select (select count(*) from orders where business_id = $1), (select count(*) from customers where business_id = $1), "
        "(select count(*) from stock_movements where business_id = $1), (select count(*) from staff where business_id = $1), "
        "(select current_stock::int from items where business_id = $1), (select sell_price::int from items where business_id = $1)", cafe["id"]))


FULL, EMPTY = (2, 1, 1, 1, 7, 18000), (0, 0, 0, 1, 0, 18000)


async def test_it_only_counts_until_told_to_remove(tool, two):
    conn, real, demo = two
    said = await tool.empty_out(conn, real["phone"], False, ask=lambda _: pytest.fail("asked without --hapus"))
    assert "BARU DIHITUNG" in said and "2 pesanan" in said and "Contoh" in said
    assert await left(conn, real) == FULL


async def test_only_the_named_cafe_is_emptied_and_what_it_needs_stays(tool, two):
    conn, real, demo = two
    row = await conn.fetchrow("select * from businesses where id = $1", real["id"])
    assert (await tool.empty_out(conn, real["phone"], True, ask=lambda _: "Kafe Asli")).startswith("BERHASIL")
    assert await left(conn, real) == EMPTY and await left(conn, demo) == FULL
    assert await conn.fetchrow("select * from businesses where id = $1", real["id"]) == row


@pytest.mark.parametrize("typed", ["", "kafe asli", "Kafe Demo"])
async def test_another_name_removes_nothing(tool, two, typed):
    conn, real, _ = two
    with pytest.raises(tool.Gagal, match="namanya tidak sama"):
        await tool.empty_out(conn, real["phone"], True, ask=lambda _: typed)
    assert await left(conn, real) == FULL


@pytest.mark.parametrize("proven", [None, timedelta(hours=1, minutes=1)])
async def test_no_fresh_backup_removes_nothing(tool, cadangan, two, monkeypatch, proven):  # noqa: F811
    conn, real, _ = two
    monkeypatch.setattr(cadangan, "last_proven", lambda: proven and datetime.now() - proven)
    with pytest.raises(tool.Gagal, match="cadangan"):
        await tool.empty_out(conn, real["phone"], True, ask=lambda _: pytest.fail("asked without a backup"))
    assert await left(conn, real) == FULL


async def test_a_cafe_that_has_been_trading_is_refused(tool, two):
    conn, _, _ = two
    busy = await a_cafe(conn, "Kafe Ramai", sales=tool.REAL_SALES + 1, typed_at_the_till=tool.REAL_SALES + 1)
    with pytest.raises(tool.Gagal, match="jualan sungguhan"):
        await tool.empty_out(conn, busy["phone"], True, ask=lambda _: "Kafe Ramai")
    assert (await left(conn, busy))[0] == tool.REAL_SALES + 1


async def test_a_sale_that_comes_in_while_the_name_is_typed_stops_it(tool, two):
    conn, real, _ = two

    async def sale():
        await conn.execute("insert into customers (business_id, name, phone) values ($1, 'Baru', '628120000002')", real["id"])

    counted, calls = tool.counted, []

    async def counted_with_a_sale_between(*a):
        calls.append(1)
        if len(calls) == 2:
            await sale()
        return await counted(*a)

    tool.counted = counted_with_a_sale_between
    with pytest.raises(tool.Gagal, match="barusan"):
        await tool.empty_out(conn, real["phone"], True, ask=lambda _: "Kafe Asli")
    assert (await left(conn, real))[0] == 2


async def test_a_change_outside_the_cafe_undoes_everything(tool, two):
    """The last look: were a removal ever to reach another cafe, nothing of it is kept."""
    conn, real, demo = two
    others, calls = tool.others, []

    async def others_with_harm(*a):
        calls.append(1)
        if len(calls) == 2:
            await conn.execute("update customers set name = 'x' where business_id = $1", demo["id"])
        return await others(*a)

    tool.others = others_with_harm
    with pytest.raises(tool.Gagal, match="customers"):
        await tool.empty_out(conn, real["phone"], True, ask=lambda _: "Kafe Asli")
    assert await left(conn, real) == FULL and await left(conn, demo) == FULL


async def test_a_table_it_does_not_know_stops_it(tool, two):
    conn, real, _ = two
    await conn.execute("create table hal_baru (id int, business_id uuid)")
    with pytest.raises(tool.Gagal, match="hal_baru"):
        await tool.empty_out(conn, real["phone"], False)


async def test_an_unknown_number_and_the_zone(tool, two):
    conn, real, demo = two
    with pytest.raises(tool.Gagal, match="tidak ada kafe"):
        await tool.empty_out(conn, "620000", False)
    said = await tool.set_zone(conn, real["phone"], "WITA")
    assert "tadinya WIB, sekarang WITA" in said
    zones = dict(await conn.fetch("select name, timezone from businesses where id = any($1::uuid[])", [real["id"], demo["id"]]))
    assert zones == {"Kafe Asli": "Asia/Makassar", "Kafe Demo": "Asia/Jakarta"}


async def test_the_look_names_what_must_be_settled_first(tool, two):
    conn, real, _ = two
    await conn.execute("update items set sell_price = 25 where id = $1", real["item"])
    await conn.execute("insert into print_devices (business_id, device, printer, state, last_seen_at) values ($1, 'tablet', 'kitchen', 'ready', now() - interval '6 minutes')", real["id"])
    await conn.execute("update orders set status = 'open' where id = (select id from orders where business_id = $1 limit 1)", real["id"])
    said = await tool.look(conn)
    mine = said.split("== Kafe Asli")[1].split("\n==")[0]
    assert "HARGA ANEH: Kopi Rp 25" in mine and "DIAM" in mine and "PESANAN BELUM DIBAYAR: 1" in mine
