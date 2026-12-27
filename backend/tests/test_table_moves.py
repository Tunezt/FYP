"""When an order that is already on paper changes table, the paper is told.

The kitchen only has paper: an order sent for TERAS 5 whose guests move to DALAM 2
was carried to TERAS 5. Each printer that already gave a slip of the order prints
one short PINDAH MEJA slip; a slip still waiting comes out with the new table instead.
Printed through the bridge as it is installed at the café.
"""
import asyncio
import logging
import uuid
from datetime import timedelta

import pytest

from app.models import Order
from app.services import printing, tickets
from tests.test_open_bills import (  # noqa: F401 (fixtures)
    _auth, _bill, _cash, _line, _order_jobs, _owner, _set_tenant, _stations, _uid, cafe, client, engine, session_factory,
)
from tests.test_prep_routing import _printer_token
from tests.test_print_bridge import _age, _drain, _paper_text, _queue, _worker, pb, printers  # noqa: F401 (fixture)


@pytest.fixture
async def room(client, session_factory, cafe, printers, tmp_path):
    """The café with both printers on, and the bridge taking slips only when told to."""
    await _stations(client, cafe)

    class Room:
        c = cafe
        sims = {"front": printers(), "kitchen": printers()}

        async def print(self, *slots):
            for slot in slots or ("front", "kitchen"):
                await _drain(self.worker[slot])

        async def bill(self, table="Teras 5", drink=True, food=True, **kw):
            lines = ([_line(cafe, variant="standar", mods=["panas"])] if drink else []) + ([_line(cafe, item="roti")] if food else [])
            return await _bill(client, cafe, *lines, table=table, **kw)

        async def save(self, bill, table, *lines, status=200, **kw):
            r = await client.put(f"/pos/open-orders/{bill['id']}", headers=_auth(cafe["pos"]),
                                 json={"rev": bill["rev"], "lines": list(lines), "table_label": table, **kw})
            assert r.status_code == status, r.text
            return r.json()

        async def jobs(self, bill):
            return await _order_jobs(session_factory, cafe, bill["id"])

        async def moves(self, bill):
            return [j for j in await self.jobs(bill) if j.document["kind"] in printing.MOVE_KINDS]

        def paper(self, slot):
            return [_paper_text(p) for p in self.sims[slot].papers]

    r = Room()
    r.worker = {slot: await _worker(client, cafe, sim, tmp_path, slot) for slot, sim in r.sims.items()}
    return r


def _rows(text):
    return [" ".join(x.split()) for x in text.splitlines() if x.strip()]


# ── one short slip per printer that has the old table on paper ──────────────


async def test_the_bar_and_the_kitchen_each_get_one_short_slip_from_the_old_table_to_the_new(room, caplog):
    bill = await room.bill()
    await room.print()
    caplog.set_level(logging.WARNING)
    before = {s: len(room.paper(s)) for s in room.sims}
    await room.save(bill, "Dalam 2")
    jobs = await room.moves(bill)
    # A kind the database, the installed bridge and the version before this one already know.
    assert sorted((j.kind, j.printer) for j in jobs) == [("bar_ticket", "front"), ("kitchen_ticket", "kitchen")]
    await room.print()
    for slot, title in (("front", "BAR"), ("kitchen", "DAPUR")):
        (slip,) = room.paper(slot)[before[slot]:]
        rows = _rows(slip)
        assert rows[:6] == [title, "PINDAH MEJA", "MEJA TERAS 5", "pindah ke", "MEJA DALAM 2", "Pesanan 001"], rows
        assert "Roti" not in slip and "Americano" not in slip and "Rp" not in slip and "?" not in slip
        assert room.sims[slot].papers[-1].cut == "partial"
        assert max(l.dots for l in room.sims[slot].papers[-1].lines) <= 576
    assert "unknown block" not in caplog.text                 # the installed bridge knows every block of it


async def test_an_english_cafe_reads_it_in_english(client, room):
    assert (await client.patch("/api/business", headers=_owner(room.c), json={"language_preference": "en"})).status_code == 200
    bill = await room.bill("Terrace 5")
    await room.print()
    await room.save(bill, "Indoor 2")
    await room.print("kitchen")
    assert _rows(room.paper("kitchen")[-1])[:6] == ["KITCHEN", "TABLE MOVED", "TABLE TERRACE 5", "moved to", "TABLE INDOOR 2", "Order 001"]


async def test_a_printer_that_has_nothing_of_the_order_prints_nothing(room):
    drinks = await room.bill("Teras 1", food=False)
    held = await room.bill("Teras 2", send=False)
    await room.print()
    await room.save(drinks, "Dalam 1")
    line = held["lines"][0]
    await room.save(held, "Dalam 3", {k: line[k] for k in ("item_id", "variant_id", "modifier_ids", "quantity", "uid")})
    assert [j.printer for j in await room.moves(drinks)] == ["front"] and await room.jobs(held) == []


@pytest.mark.parametrize("drink, food, told", [
    (False, True, {"kitchen": "DAPUR"}),                       # the front printer has only the table's bill: nobody there needs it
    (True, False, {"front": "BAR"}),
    (True, True, {"front": "BAR", "kitchen": "DAPUR"}),
])
async def test_only_a_station_that_makes_something_is_told(room, drink, food, told):
    bill = await room.bill(drink=drink, food=food)
    await room.print()
    await room.save(bill, "Dalam 2")
    assert {j.printer: j.document["blocks"][0]["text"] for j in await room.moves(bill)} == told


async def test_the_table_bill_printed_again_and_the_till_have_the_new_table(client, room):
    """No slip at the till for a food order, so the till itself must be right."""
    bill = await room.bill(drink=False)
    await room.print()
    await room.save(bill, "Dalam 2")
    (nota,) = [j for j in await room.jobs(bill) if j.kind == "nota"]
    again = await client.post(f"/pos/print-jobs/{nota.id}/reprint", headers=_auth(room.c["pos"]), json={})
    assert again.status_code in (200, 201), again.text
    await room.print()
    paper = room.paper("front")[-1]
    assert "CETAK ULANG" in paper and "DALAM 2" in paper.upper() and "TERAS 5" not in paper.upper()
    active = (await client.get("/pos/active-orders", headers=_auth(room.c["pos"]))).json()
    assert [o["table_label"] for o in active] == ["Dalam 2"]


# ── one per real move ───────────────────────────────────────────────────────


async def test_saving_again_or_repeating_a_lost_request_prints_nothing_more(room):
    bill = await room.bill()
    await room.print()
    same = await room.save(bill, " meja  teras 5 ")            # the same table, typed differently
    assert await room.moves(bill) == []
    moved = await room.save(same, "Dalam 2")
    assert len(await room.moves(bill)) == 2
    await room.save(same, "Dalam 2", status=409)               # the answer was lost, the tablet asks again
    again = await room.save(moved, "Dalam 2")
    await room.save(again, None)
    assert len(await room.moves(bill)) == 2


async def test_the_same_request_twice_is_one_move_with_and_without_a_mark(client, room):
    """A new page sends the same mark again (core/once.py of unit putus then answers from memory);
    an old page sends none and is stopped by the number of the save."""
    for mark in ({"X-Client-Ref": "pindah-meja-0001"}, {}):
        bill = await room.bill(f"Teras {len(mark) + 5}")
        await room.print()
        press = {"url": f"/pos/open-orders/{bill['id']}", "headers": {**_auth(room.c["pos"]), **mark},
                 "json": {"rev": bill["rev"], "lines": [], "table_label": f"Dalam {len(mark) + 5}"}}
        first, second = await client.put(**press), await client.put(**press)
        assert first.status_code == 200 and second.status_code in (200, 409), second.text
        assert [j.kind for j in await room.moves(bill)] == ["bar_ticket", "kitchen_ticket"], mark


async def test_a_refused_move_prints_nothing(room):
    await room.bill("Dalam 2")
    bill = await room.bill("Teras 5")
    await room.print()
    await room.save(bill, "Dalam 2", status=409)                # somebody sits there
    assert await room.moves(bill) == []


async def test_there_and_back_are_two_moves_each_from_the_last_table(room):
    bill = await room.bill("Teras 5")
    await room.print()
    bill = await room.save(bill, "Dalam 2")
    await room.print()
    bill = await room.save(bill, "Teras 5")
    await room.print()
    slips = [_rows(t) for t in room.paper("kitchen")[1:]]
    assert [(s[2], s[4]) for s in slips] == [("MEJA TERAS 5", "MEJA DALAM 2"), ("MEJA DALAM 2", "MEJA TERAS 5")]


async def test_two_moves_before_the_first_slip_is_out_end_at_the_right_table(room):
    bill = await room.bill("Teras 5")
    await room.print()
    bill = await room.save(bill, "Dalam 2")
    bill = await room.save(bill, "Dalam 3")
    await room.print()
    first, second = [_rows(t) for t in room.paper("kitchen")[1:]]
    assert (first[2], first[4]) == ("MEJA TERAS 5", "MEJA DALAM 2") and "Sekarang: MEJA DALAM 3" in first
    assert (second[2], second[4]) == ("MEJA DALAM 2", "MEJA DALAM 3") and not any("Sekarang" in x for x in second)


# ── where the first slip was when the table changed ─────────────────────────


async def test_a_slip_still_waiting_comes_out_with_the_new_table_and_no_extra_paper(room):
    bill = await room.bill("Teras 5")
    await room.save(bill, "Dalam 2")
    assert await room.moves(bill) == []
    await room.print()
    for text in room.paper("front") + room.paper("kitchen"):
        assert "MEJA DALAM 2" in text and "TERAS 5" not in text and "Pesanan 001" in text


async def test_a_slip_older_than_fifteen_minutes_is_let_through_with_the_new_table(client, session_factory, room):
    bill = await room.bill("Teras 5", drink=False)
    ticket = next(j for j in await room.jobs(bill) if j.printer == "kitchen")
    await _age(session_factory, room.c, ticket.id, minutes=20)
    await room.save(bill, "Dalam 2")
    assert (await client.post(f"/pos/print-jobs/{ticket.id}/release", headers=_auth(room.c["pos"]), json={})).status_code == 200
    await room.print("kitchen")
    (slip,) = room.paper("kitchen")
    assert "TERLAMBAT" in slip and "MEJA DALAM 2" in slip and "TERAS 5" not in slip


async def test_taken_but_not_printed_the_table_is_told_and_a_returned_slip_has_the_new_one(client, room):
    bill = await room.bill("Teras 5", drink=False)
    api = room.worker["kitchen"].api
    taken = (await client.post("/print/agent/claim", headers=api.headers, json={"device": "tes-kitchen"})).json()["job"]
    assert "MEJA TERAS 5" in str(taken["document"])             # this may be on paper any moment
    await room.save(bill, "Dalam 2")
    assert [j.printer for j in await room.moves(bill)] == ["kitchen"]
    # The printer turned out to be off: the slip goes back in the queue, and out again.
    back = await client.post(f"/print/agent/jobs/{taken['id']}/release", headers=api.headers, json={"device": "tes-kitchen", "attempt": taken["attempts"]})
    assert back.status_code == 200, back.text
    await room.print("kitchen")
    ticket, move = room.paper("kitchen")
    assert "Roti" in ticket and "MEJA DALAM 2" in ticket and "TERAS 5" not in ticket
    assert "PINDAH MEJA" in move


async def test_an_uncertain_slip_counts_as_paper_and_its_reprint_has_the_new_table(client, room):
    bill = await room.bill("Teras 5", drink=False)
    api = room.worker["kitchen"].api
    taken = (await client.post("/print/agent/claim", headers=api.headers, json={"device": "tes-kitchen"})).json()["job"]
    unsure = await client.post(f"/print/agent/jobs/{taken['id']}/result", headers=api.headers,
                               json={"device": "tes-kitchen", "outcome": "uncertain", "attempt": taken["attempts"]})
    assert unsure.status_code == 200, unsure.text
    await room.save(bill, "Dalam 2")
    assert len([j for j in await room.moves(bill) if j.printer == "kitchen"]) == 1
    assert (await client.post(f"/pos/print-jobs/{taken['id']}/reprint", headers=_auth(room.c["pos"]), json={})).status_code == 201
    await room.print("kitchen")
    move, reprint = room.paper("kitchen")
    assert "PINDAH MEJA" in move and "CETAK ULANG" in reprint and "MEJA DALAM 2" in reprint and "TERAS 5" not in reprint


async def test_a_failed_slip_was_never_paper_and_comes_out_with_the_new_table(client, room):
    bill = await room.bill("Teras 5", drink=False)
    api = room.worker["kitchen"].api
    taken = (await client.post("/print/agent/claim", headers=api.headers, json={"device": "tes-kitchen"})).json()["job"]
    await client.post(f"/print/agent/jobs/{taken['id']}/result", headers=api.headers, json={"device": "tes-kitchen", "outcome": "failed", "attempt": taken["attempts"]})
    await room.save(bill, "Dalam 2")
    assert [j for j in await room.moves(bill) if j.printer == "kitchen"] == []
    assert (await client.post(f"/pos/print-jobs/{taken['id']}/retry", headers=_auth(room.c["pos"]), json={})).status_code == 200
    await room.print("kitchen")
    (slip,) = room.paper("kitchen")
    assert "MEJA DALAM 2" in slip and "TERAS 5" not in slip


# ── everything after the move ───────────────────────────────────────────────


async def test_later_slips_reprints_and_the_receipt_carry_the_new_table(client, room):
    bill = await room.bill("Teras 5")
    await room.print()
    first = next(j for j in await room.jobs(bill) if j.kind == "kitchen_ticket")
    seen = {s: len(room.paper(s)) for s in room.sims}
    # Moved and ordered more in one tap: the move is told before the extra round.
    bill = await room.save(bill, "Dalam 2", _line(room.c, item="roti"), send=True)
    pos = _auth(room.c["pos"])
    gone = await client.post(f"/pos/open-orders/{bill['id']}/lines/{_uid(bill, 'Americano')}/cancel", headers=pos,
                             json={"rev": bill["rev"], "reason": "salah"})
    assert gone.status_code == 200, gone.text
    await client.post(f"/pos/print-jobs/{first.id}/reprint", headers=pos, json={})
    paid = await client.post(f"/pos/tickets/{bill['id']}/settle", headers=pos, json={"payments": _cash(30000), "rev": gone.json()["rev"]})
    assert paid.status_code == 200, paid.text
    await room.print()
    kitchen, front = room.paper("kitchen")[seen["kitchen"]:], room.paper("front")[seen["front"]:]
    assert ["PINDAH MEJA" in t for t in kitchen] == [True, False, False] and "TAMBAHAN" in kitchen[1] and "CETAK ULANG" in kitchen[2]
    assert ["PINDAH MEJA" in t for t in front] == [True, False, False, False]
    assert "BELUM DIBAYAR" in front[1] and "BATAL" in front[2] and "Terima kasih" in front[3]
    for t in kitchen[1:] + front[1:]:
        assert "MEJA DALAM 2" in t and "TERAS 5" not in t, t


async def test_a_late_or_repeated_move_slip_also_says_where_the_table_is_now(client, room):
    bill = await room.bill("Teras 5")
    await room.print()
    bill = await room.save(bill, "Dalam 2")
    await room.print()
    old = next(j for j in await room.moves(bill) if j.printer == "kitchen")
    bill = await room.save(bill, "Dalam 3")
    await room.print()
    await client.post(f"/pos/print-jobs/{old.id}/reprint", headers=_auth(room.c["pos"]), json={})
    await room.print()
    last = _rows(room.paper("kitchen")[-1])
    assert "CETAK ULANG" in last and "Sekarang: MEJA DALAM 3" in last


async def test_a_table_taken_away_and_given_again(room):
    """The till lets a sent bill lose its table. The food then has nowhere to go, so that is told too."""
    bill = await room.bill("Teras 5")
    await room.print()
    bill = await room.save(bill, "")
    bill = await room.save(bill, "Dalam 2")
    await room.print()
    slips = [_rows(t) for t in room.paper("kitchen")[1:]]
    assert [(s[2], s[4]) for s in slips] == [("MEJA TERAS 5", "TANPA MEJA"), ("TANPA MEJA", "MEJA DALAM 2")]


async def test_a_slip_waiting_while_the_table_is_taken_away_falls_back_to_the_order_number(room):
    bill = await room.bill("Teras 5", drink=False)
    bill = await room.save(bill, "")
    await room.print("kitchen")
    rows = _rows(room.paper("kitchen")[0])
    assert rows[1] == "PESANAN 001" and not any(x == "Pesanan 001" or "TERAS" in x for x in rows)


# What POST /print/agent/* answered before this slip existed (live version 7b7140b).
AGENT_JOB = {
    "id", "order_id", "printer", "kind", "kind_label", "copy_kind", "status", "order_label", "table_label", "attempts",
    "claimed_by", "error", "confirmed_by_person", "evidence", "released", "withdrawn_by_person", "created_at",
    "claimed_at", "printed_at", "reprint_of",
}


async def test_the_installed_print_program_gets_the_same_fields_as_before(client, room):
    """Nobody can reinstall it at the café, so its answers do not grow with this slip."""
    bill = await room.bill(drink=False)
    await room.print()
    await room.save(bill, "Dalam 2")
    head = await _printer_token(client, room.c, "kitchen")

    async def claim():
        return (await client.post("/print/agent/claim", headers=head, json={"device": "dapur"})).json()["job"]

    job = await claim()
    assert job["document"]["kind"] in printing.MOVE_KINDS
    assert set(job) == AGENT_JOB | {"document"}
    back = await client.post(f"/print/agent/jobs/{job['id']}/release", headers=head, json={"device": "dapur", "attempt": job["attempts"]})
    assert back.status_code == 200 and set(back.json()) == AGENT_JOB, back.text
    job = await claim()
    done = await client.post(f"/print/agent/jobs/{job['id']}/result", headers=head,
                             json={"device": "dapur", "attempt": job["attempts"], "ok": True, "evidence": "printer_status"})
    assert done.status_code == 200 and set(done.json()) == AGENT_JOB, done.text


async def test_the_till_calls_it_by_its_name(client, room):
    bill = await room.bill("Teras 5", drink=False)
    await room.print()
    await room.save(bill, "Dalam 2")
    mine = [j for j in await _queue(client, room.c) if j["moved"]]
    assert {j["kind_label"] for j in mine} == {"Pindah meja"} and {j["table_label"] for j in mine} == {"Dalam 2"}
    active = (await client.get("/pos/active-orders", headers=_auth(room.c["pos"]))).json()
    assert sorted((p["kind"], p["moved"]) for p in active[0]["print_jobs"]) == [
        ("kitchen_ticket", False), ("kitchen_ticket", True), ("nota", False)]


# ── two people in the same moment ───────────────────────────────────────────


async def _half_done(session_factory, c, bill, act):
    """One device's request, done but not committed yet; returns its open session."""
    s = session_factory()
    await _set_tenant(s, c["bid"])
    await act(s, await s.get(Order, uuid.UUID(bill["id"])))
    return s


async def _then(session, other):
    """`other` arrives while `session` is still saving; its answer once both are done."""
    later = asyncio.create_task(other)
    try:
        await asyncio.sleep(0.4)
        await session.commit()
    finally:
        await session.close()
    return await asyncio.wait_for(later, 10)


async def test_a_reprint_pressed_while_the_move_is_being_saved_has_the_new_table(client, session_factory, room):
    bill = await room.bill("Teras 5", drink=False)
    await room.print()
    slip = next(j for j in await room.jobs(bill) if j.kind == "kitchen_ticket")

    async def move(s, order):
        await tickets.update_open_order(s, business_id=order.business_id, order=order, expected_rev=bill["rev"], staff_id=None,
                                        lines=[], table_label="Dalam 2")

    saving = await _half_done(session_factory, room.c, bill, move)
    again = await _then(saving, client.post(f"/pos/print-jobs/{slip.id}/reprint", headers=_auth(room.c["pos"]), json={}))
    assert again.status_code == 201, again.text
    await room.print("kitchen")
    papers = room.paper("kitchen")[1:]
    assert sorted("CETAK ULANG" in t for t in papers) == [False, True]
    assert all("MEJA DALAM 2" in t for t in papers)
    (reprint,) = [t for t in papers if "CETAK ULANG" in t]
    assert "TERAS 5" not in reprint


async def test_a_move_saved_while_a_reprint_is_being_made_changes_that_reprint_too(session_factory, room):
    bill = await room.bill("Teras 5", drink=False)
    await room.print()
    slip = next(j for j in await room.jobs(bill) if j.kind == "kitchen_ticket")
    making = await _half_done(session_factory, room.c, bill, lambda s, _: printing.reprint(s, job_id=slip.id, staff_id=None))
    await _then(making, room.save(bill, "Dalam 2"))
    await room.print("kitchen")
    papers = room.paper("kitchen")[1:]
    assert len(papers) == 2 and all("MEJA DALAM 2" in t for t in papers)
    assert ["TERAS 5" in t for t in papers if "CETAK ULANG" in t] == [False]


async def test_a_slip_the_bridge_takes_while_the_move_is_being_saved_counts_as_paper(session_factory, room):
    """The bridge has the old slip in its hands and prints it, so the kitchen must hear of the move."""
    bill = await room.bill("Teras 5", drink=False)
    taking = await _half_done(session_factory, room.c, bill, lambda s, _: printing.claim_next(s, printer="kitchen", device="tes-kitchen"))
    await _then(taking, room.save(bill, "Dalam 2"))
    assert [j.printer for j in await room.moves(bill)] == ["kitchen"]


# ── a station that has nothing left to make ─────────────────────────────────


async def _void(client, room, bill, name, **kw):
    r = await client.post(f"/pos/open-orders/{bill['id']}/lines/{_uid(bill, name)}/cancel", headers=_auth(room.c["pos"]),
                          json={"rev": bill["rev"], "reason": "tidak jadi", **kw})
    assert r.status_code == 200, r.text
    return r.json()


async def test_a_station_whose_items_are_all_cancelled_is_not_told_of_the_move(client, room):
    bill = await room.bill("Teras 5")
    await room.print()
    bill = await _void(client, room, bill, "Roti")
    await room.print()
    n = len(room.paper("kitchen"))
    bill = await room.save(bill, "Dalam 2")
    assert [j.printer for j in await room.moves(bill)] == ["front"]
    await room.print()
    assert len(room.paper("kitchen")) == n
    # Food ordered again: its slip names the new table, and from then on the kitchen is told.
    bill = await room.save(bill, "Dalam 2", _line(room.c, item="roti"), send=True)
    await room.print()
    assert "MEJA DALAM 2" in room.paper("kitchen")[-1]
    bill = await room.save(bill, "Dalam 3")
    assert [j.printer for j in await room.moves(bill)].count("kitchen") == 1


async def test_a_station_with_one_of_its_items_left_is_still_told(client, room):
    bill = await _bill(client, room.c, _line(room.c, item="roti", qty=2), table="Teras 5")
    await room.print()
    bill = await _void(client, room, bill, "Roti", quantity=1)
    await room.save(bill, "Dalam 2")
    assert [j.printer for j in await room.moves(bill)] == ["kitchen"]


async def test_food_given_to_the_bar_in_the_settings_after_it_was_sent_is_still_told_in_the_kitchen(client, room):
    """The kitchen has it on paper and is making it, whatever the settings say since."""
    bill = await room.bill("Teras 5", drink=False)
    await room.print()
    changed = await client.patch(f"/api/items/{room.c['roti']}", headers=_owner(room.c), json={"prep_station": "bar"})
    assert changed.status_code == 200, changed.text
    await room.save(bill, "Dalam 2")
    assert [j.printer for j in await room.moves(bill)] == ["kitchen"]
