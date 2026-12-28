"""The downloaded menu comes back with one thing changed, after the café went on selling.
It says itself when it was downloaded and what it said then: only what the owner typed counts.

Needs the local Postgres (roadmap §2). No skip marker: unreachable DB fails.
"""
import asyncio
import io
from datetime import datetime, timedelta, timezone
from decimal import Decimal as D

import openpyxl
import pandas as pd
import pytest

from app.models import Business
from app.services import catalog_download
from app.services.catalog_import import import_catalog

from tests.test_catalog_import import _set_tenant, _workbook, empty_shop, engine, session_factory  # noqa: F401  fixtures
from tests.test_catalog_import_again import ITEMS, RECIPE, RECIPE_ONLY, _download, _named, cafe, menu  # noqa: F401

COLUMNS = {"Jumlah": 2, "Harga Modal": 4, "Harga Jual": 5, "Batas Minimum": 6}


def typed(data: bytes, *changes, recipe=()) -> bytes:
    """The file with these cells typed over: (item, column, value) in Barang, (ingredient, amount) of the first size in Resep."""
    book = openpyxl.load_workbook(io.BytesIO(data))
    for name, column, value in changes:
        next(r for r in book["Barang"].iter_rows(min_row=2) if r[0].value == name)[COLUMNS[column] - 1].value = value
    for name, amount in recipe:
        next(r for r in book["Resep"].iter_rows(min_row=2) if r[2].value == name)[3].value = amount
    out = io.BytesIO()
    book.save(out)
    return out.getvalue()


def restamped(data: bytes, **more) -> bytes:
    """The file with another time or café in it."""
    book = openpyxl.load_workbook(io.BytesIO(data))
    cells = [c for c in book["Satuan"][1] if str(c.value).startswith(catalog_download.SIGN)]
    d = catalog_download.unpack([c.value for c in cells])
    for k, v in more.items():
        setattr(d, k, v)
    for c, text in zip(cells, catalog_download.pack(d), strict=True):
        c.value = text
    out = io.BytesIO()
    book.save(out)
    return out.getvalue()


async def _taken(cafe, data):  # noqa: F811
    asked = await cafe.bring(data, "ask")
    assert asked.status_code == 409, asked.text
    r = await cafe.bring(data, "file", asked.json()["now"]["seen"])
    assert r.status_code == 200, r.text
    return asked, r


# ── one price is one price ───────────────────────────────────────────────────

async def test_one_price_typed_while_the_cafe_sold_bought_and_counted_is_only_that_price(cafe):  # noqa: F811
    data = typed(await _download(cafe), ("Es Kopi Susu", "Harga Jual", 33000))
    await cafe.count("Susu", "20", "sale")
    await cafe.count("Es Batu", "42", "purchase")
    await cafe.count("Gula Aren", "3.5")                    # somebody counted it
    await cafe.price("Teh", "9000")                         # and gave it a new price in the app
    asked, r = await _taken(cafe, data)
    assert _named(asked) == {("Es Kopi Susu", None, "sell_price", "32000", "33000")}
    assert asked.json()["now"]["typed"] is True
    assert (await cafe.item("Es Kopi Susu"))[0] == 33000 and (await cafe.item("Teh"))[0] == 9000
    assert [(await cafe.item(n))[2] for n in ("Susu", "Es Batu", "Gula Aren")] == [20, 42, D("3.5")]
    assert [(d["item"], d["field"], d["now"], d["file"]) for d in r.json()["numbers"]] == [("Es Kopi Susu", "sell_price", "32000", "33000")]


async def test_one_recipe_typed_does_not_bring_back_another_that_changed_in_the_app(cafe):  # noqa: F811
    data = typed(await _download(cafe), recipe=[("Gula Aren", 20)])
    await cafe.do("update recipe_lines set quantity = 99 where quantity = 150")
    await cafe.do("update recipe_lines set is_active = false where quantity = 35")
    r = await cafe.bring(data, "ask")
    assert r.status_code == 200 and r.json()["changed"]["recipe_lines"] == 1, r.text
    assert await cafe.recipe() == [("Susu", D(120), "ml"), ("Gula Aren", D(20), "g"), ("Es Batu", D(99), "g")]
    assert await cafe.recipe("Jumbo") == [("Susu", D(180), "ml")]


async def test_what_changed_in_the_app_and_in_the_file_is_asked_and_not_called_typed(cafe):  # noqa: F811
    data = typed(await _download(cafe), ("Teh", "Harga Jual", 8500), ("Es Kopi Susu", "Harga Jual", 33000))
    await cafe.price("Teh", "9000")
    asked = await cafe.bring(data, "ask")
    assert _named(asked) == {("Teh", None, "sell_price", "9000", "8500"), ("Es Kopi Susu", None, "sell_price", "32000", "33000")}
    assert asked.json()["now"]["typed"] is False


async def test_sizes_choices_units_and_conversions_changed_in_the_app_stay(cafe):  # noqa: F811
    data = await _download(cafe)
    await cafe.do("update item_variants set sell_price = 41000, sku = 'J-9' where name = 'Jumbo'")
    await cafe.do("update modifiers set price_delta = 7000, is_active = false where name = 'Extra shot'")
    await cafe.do("update modifiers set is_default = (name = 'Sedikit') where name in ('Normal', 'Sedikit')")
    await cafe.do("update uom_conversions set factor = 30 where factor = 25")
    before = await cafe.everything()
    r = await cafe.bring(data, "ask")
    assert r.status_code == 200 and not any(r.json()["changed"].values()), r.text
    assert await cafe.everything() == before


async def test_another_default_size_chosen_in_the_app_stays(cafe):  # noqa: F811
    data = await _download(cafe)
    await cafe.do("update item_variants set is_default = false where item_id = (select id from items where name = 'Es Kopi Susu')")
    await cafe.do("update item_variants set is_default = true where name = 'Jumbo'")
    await cafe.do("update items set sell_price = 38000, cost_price = 0 where name = 'Es Kopi Susu'")
    before = await cafe.everything()
    r = await cafe.bring(data, "ask")
    assert r.status_code == 200, r.text
    assert await cafe.everything() == before


async def test_a_low_price_that_only_grew_old_is_not_doubted(cafe):  # noqa: F811
    await cafe.price("Teh", "80")
    data = await _download(cafe)
    await cafe.price("Teh", "8000")
    r = await cafe.bring(data, "ask")
    assert r.status_code == 200 and not [w for w in r.json()["warnings"] if "Teh" in w], r.text


async def test_an_ingredient_added_in_the_app_after_the_download_is_not_called_left_out(cafe):  # noqa: F811
    data = typed(await _download(cafe), recipe=[("Gula Aren", 20)])
    assert (await cafe.bring(menu(**RECIPE_ONLY, recipe=[*RECIPE, ("Es Kopi Susu", "Standar", "Teh", 1, "")]))).status_code == 200
    r = await cafe.bring(data, "ask")
    assert r.status_code == 200 and not [w for w in (*r.json()["warnings"], *r.json()["notes"]) if "masih memakai" in w], r.text
    assert len(await cafe.recipe()) == 4


# ── a count typed in the file ────────────────────────────────────────────────

async def test_a_count_typed_in_the_file_says_what_it_becomes_after_what_was_sold(cafe):  # noqa: F811
    data = typed(await _download(cafe), ("Susu", "Jumlah", 30))
    await cafe.count("Susu", "20", "sale")
    asked = await cafe.bring(data, "ask")
    assert [(d["now"], d["file"], d["becomes"]) for d in asked.json()["now"]["differences"]] == [("20", "30", "26")]
    assert asked.json()["now"]["typed"] is False
    assert "Susu: stok 20 liter, di berkas 30 liter, jadi 26 liter" in asked.json()["detail"]
    await cafe.count("Susu", "19", "sale")                  # and one more while the owner reads
    r = await cafe.bring(data, "file", asked.json()["now"]["seen"])
    assert r.status_code == 200, r.text
    assert (await cafe.item("Susu"))[2] == 25
    assert [(d["now"], d["becomes"]) for d in r.json()["numbers"]] == [("19", "25")]
    assert await cafe.rows("select sum(qty_delta) from stock_movements where item_id = (select id from items where name = 'Susu')") == [(25,)]
    before = await cafe.everything()                        # the same file again: that count is in already
    r = await cafe.bring(data, "ask")
    assert r.status_code == 200, r.text
    assert await cafe.everything() == before


async def test_a_count_typed_and_counted_in_the_app_too_shows_what_it_becomes(cafe):  # noqa: F811
    data = typed(await _download(cafe), ("Susu", "Jumlah", 30))
    await cafe.count("Susu", "20", "sale")
    await cafe.count("Susu", "18")                          # a count is no sale: it does not come off the file's own
    asked, r = await _taken(cafe, data)
    assert [(d["now"], d["file"], d["becomes"]) for d in asked.json()["now"]["differences"]] == [("18", "30", "26")]
    assert (await cafe.item("Susu"))[2] == 26


async def test_more_sold_than_the_file_counts_becomes_0(cafe):  # noqa: F811
    data = typed(await _download(cafe), ("Susu", "Jumlah", 2))
    await cafe.count("Susu", "20", "sale")
    asked, _ = await _taken(cafe, data)
    assert asked.json()["now"]["differences"][0]["becomes"] == "0" and (await cafe.item("Susu"))[2] == 0


# ── the same file more than once ─────────────────────────────────────────────

async def test_a_number_typed_back_in_the_same_file_is_not_taken_for_untouched(cafe):  # noqa: F811
    """A wrong choice put right by hand: the old number typed again, imported again."""
    data = await _download(cafe)
    await _taken(cafe, typed(data, ("Teh", "Harga Jual", 9900), ("Susu", "Jumlah", 30)))
    assert (await cafe.item("Teh"))[0] == 9900 and (await cafe.item("Susu"))[2] == 30
    asked, _ = await _taken(cafe, data)
    assert _named(asked) == {("Teh", None, "sell_price", "9900", "8000"), ("Susu", None, "current_stock", "30", "24")}
    assert (await cafe.item("Teh"))[0] == 8000 and (await cafe.item("Susu"))[2] == 24
    assert (await cafe.bring(typed(data, recipe=[("Gula Aren", 20)]), "ask")).status_code == 200
    assert (await cafe.bring(data, "ask")).status_code == 200
    assert await cafe.recipe() == [("Susu", D(120), "ml"), ("Gula Aren", D(25), "g"), ("Es Batu", D(150), "g")]


async def test_the_next_price_in_the_same_file_does_not_ask_about_what_it_brought_before(cafe):  # noqa: F811
    first = typed(await _download(cafe), ("Teh", "Harga Jual", 9000))
    book = openpyxl.load_workbook(io.BytesIO(first))
    book["Barang"].append(["Roti", 40, "pcs", 2000, 7000, 5])
    out = io.BytesIO()
    book.save(out)
    await _taken(cafe, out.getvalue())
    await cafe.count("Roti", "35", "sale")
    await cafe.price("Roti", "7500")
    await cafe.price("Teh", "9500")
    asked, _ = await _taken(cafe, typed(out.getvalue(), ("Es Kopi Susu", "Harga Jual", 33000)))
    assert _named(asked) == {("Es Kopi Susu", None, "sell_price", "32000", "33000")}
    assert (await cafe.item("Roti"))[2] == 35 and (await cafe.item("Teh"))[0] == 9500


# ── a time that cannot be right is no time ───────────────────────────────────

@pytest.mark.parametrize("stamp", [
    {"at": datetime.now(timezone.utc) + timedelta(days=2)}, {"at": datetime(1990, 1, 1, tzinfo=timezone.utc)},
    {"at": datetime.now()}, {"cafe": "00000000-0000-0000-0000-000000000000"}, {"values": {"a|sell_price": "seribu"}}, {"stock": {"a": "NaN"}}])
async def test_a_time_that_cannot_be_right_counts_as_none(cafe, stamp):  # noqa: F811
    data = restamped(await _download(cafe), **stamp)
    await cafe.count("Susu", "20", "sale")
    r = await cafe.bring(data, "ask")
    assert r.status_code == 409, r.text
    assert _named(r) == {("Susu", None, "current_stock", "20", "24")} and r.json()["now"]["typed"] is False


def test_a_mark_that_is_not_whole_is_no_mark():
    d = catalog_download.Download(at=datetime.now(timezone.utc), cafe="c", file="f", values={f"{n}|sku": str(n ** 9) for n in range(20_000)})
    cells = catalog_download.pack(d)
    assert len(cells) > 2 and all(len(c) < 32_767 for c in cells)
    assert catalog_download.unpack(["Kode", None, *reversed(cells)]) == d
    for broken in (cells[:-1], [cells[0][:-9], *cells[1:]], ["poernama1:x"], ["poernama1:0/1:@@"], [], ["Kode"]):
        assert catalog_download.unpack(broken) is None


async def test_the_mark_is_out_of_sight(cafe):  # noqa: F811
    sheet = openpyxl.load_workbook(io.BytesIO(await _download(cafe)))["Satuan"]
    marked = [c for c in sheet[1] if str(c.value).startswith(catalog_download.SIGN)]
    assert marked and all(sheet.column_dimensions[c.column_letter].hidden for c in marked)


# ── what the answer says ─────────────────────────────────────────────────────

async def test_new_items_are_named(cafe):  # noqa: F811
    r = await cafe.bring({"Barang": pd.DataFrame({"Nama Barang": ["Teh Panas", "Roti"], "Jumlah": [1, 2]})}, "ask")
    assert r.status_code == 200 and r.json()["new_items"] == ["Teh Panas", "Roti"], r.text
    many = {"Barang": pd.DataFrame({"Nama Barang": [f"Baru {n}" for n in range(9)], "Jumlah": [1] * 9})}
    r = await cafe.bring(many, "ask")
    assert r.json()["new_items"] == ["Baru 0", "Baru 1", "Baru 2", "Baru 3"] and r.json()["changed"]["items_new"] == 9


@pytest.mark.parametrize("lang, twin, line", [
    ("id", "Ada 2 barang bernama 'Teh'. Berkas hanya memakai yang dibuat paling dulu. Ganti nama yang lain di halaman Stok",
     "'Es Kopi Susu (Standar)' juga memakai 'Teh' yang lain. Baris itu tidak ada di berkas dan tetap di resep"),
    ("en", "There are 2 items called 'Teh'. A file only means the one made first. Rename the other on the Inventory page",
     "'Es Kopi Susu (Standar)' also uses the other 'Teh'. That line is not in the file and stays in the recipe")])
async def test_two_items_with_one_name_are_told_in_the_file_and_in_the_answer(cafe, lang, twin, line):  # noqa: F811
    await cafe.do("update businesses set language_preference = :l", l=lang)
    await cafe.do("insert into items (business_id, name, unit) values (:b, 'Teh', 'gelas')", b=cafe.bid)
    await cafe.do("insert into recipe_lines (business_id, variant_id, component_item_id, quantity) select v.business_id, v.id, i.id, 2 from item_variants v, items i"
                  " where v.name = 'Standar' and v.item_id = (select id from items where name = 'Es Kopi Susu') and i.name = 'Teh' and not exists (select 1 from item_variants w where w.item_id = i.id)")
    data = await _download(cafe)
    book = openpyxl.load_workbook(io.BytesIO(data))
    assert (book.worksheets[0].cell(2, 8).value, book.worksheets[5].cell(2, 7).value) == (twin, line)
    before = await cafe.everything()
    r = await cafe.bring(data, "ask")
    assert r.status_code == 200 and {twin, line} <= set(r.json()["notes"]), r.text
    assert await cafe.everything() == before
    r = await cafe.bring({"Barang": pd.DataFrame({"Nama Barang": ["Susu"], "Jumlah": [24]})}, "ask")
    assert r.status_code == 200 and twin not in r.json()["notes"]


# ── an empty cell ────────────────────────────────────────────────────────────

@pytest.mark.parametrize("column", ["Harga Jual", "Harga Modal", "Batas Minimum"])
async def test_an_empty_price_or_minimum_leaves_an_item_as_it_is_and_is_refused_for_a_new_one(cafe, column):  # noqa: F811
    old = _workbook(menu(items=[["Teh", 12, "gelas", 1000, 8000, 2]], sizes=[], choices=[], recipe=[]))
    asked, _ = await _taken(cafe, typed(old, ("Teh", column, None)))
    assert _named(asked) == {("Teh", None, "current_stock", "10", "12")}
    assert await cafe.item("Teh") == (8000, 1000, 12, 2)
    new = _workbook(menu(items=[["Roti", 12, "pcs", 1000, 8000, 2]], sizes=[], choices=[], recipe=[]))
    r = await cafe.bring(typed(new, ("Roti", column, None)), "ask")
    assert r.status_code == 422 and f"{column.lower()} 'Roti' harus angka nol atau lebih" in r.json()["detail"], r.text


async def test_an_empty_count_is_still_no_count(cafe):  # noqa: F811
    r = await cafe.bring(typed(await _download(cafe), ("Teh", "Jumlah", None)), "ask")
    assert r.status_code == 422 and "jumlah stok 'Teh' harus angka nol atau lebih" in r.json()["detail"], r.text


# ── three things no test noticed ─────────────────────────────────────────────

async def test_a_size_that_is_switched_off_is_not_in_the_download(cafe):  # noqa: F811
    await cafe.do("update item_variants set is_active = false where name = 'Jumbo'")
    book = openpyxl.load_workbook(io.BytesIO(await _download(cafe)))
    assert [r[1].value for r in book["Varian"].iter_rows(min_row=2)] == []
    assert {r[1].value for r in book["Resep"].iter_rows(min_row=2)} == {"Standar"}


async def test_two_imports_at_the_same_time_store_a_new_item_once(cafe, session_factory):  # noqa: F811
    data = _workbook(menu(items=[*ITEMS, ("Roti", 5, "pcs", 2000, 7000, 1)]))

    async def one():
        async with session_factory() as s:
            await _set_tenant(s, cafe.bid)
            r = await import_catalog(s, await s.get(Business, cafe.bid), data)
            await asyncio.sleep(0.2)        # the other one has looked by now, if it does not wait
            await s.commit()
            return r["items_created"]

    assert sorted(await asyncio.gather(one(), one())) == [0, 1]
    assert await cafe.rows("select count(*) from items where name = 'Roti'") == [(1,)]
    assert await cafe.rows("select count(*) from stock_movements where item_id = (select id from items where name = 'Roti')") == [(1,)]


async def test_a_changed_conversion_changes_its_way_back_too(cafe):  # noqa: F811
    asked, _ = await _taken(cafe, _workbook(menu() | {"Konversi": pd.DataFrame({"Dari": ["karung"], "Ke": ["kg"], "Faktor": [50]})}))
    assert _named(asked) == {("1 karung", None, "factor", "25", "50")}
    assert await cafe.rows("select f.code, c.factor from uom_conversions c join uoms f on f.id = c.from_uom_id join uoms t on t.id = c.to_uom_id"
                           " where 'karung' in (f.code, t.code) order by 1") == [("karung", 50), ("kg", D("0.02"))]
