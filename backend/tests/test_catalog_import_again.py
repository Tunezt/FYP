"""The same menu file a second time. Meanwhile dishes were sold and prices changed:
a number of something that exists is not replaced without asking, a recipe can be
corrected fully, and the menu as it is now can be downloaded and imported again.

Needs the local Postgres (roadmap §2). No skip marker: unreachable DB fails.
"""
import io
import uuid
from decimal import Decimal as D

import httpx
import openpyxl
import pandas as pd
import pytest
from sqlalchemy import text

from app.core.security import create_token
from app.main import app
from app.models import Business, Item
from app.services.catalog_import import import_catalog
from app.services.stock import set_absolute_stock

from tests.test_catalog_import import (  # noqa: F401  fixtures
    _import_over_whatsapp, _set_tenant, _workbook, empty_shop, engine, session_factory,
)

ITEMS = [("Es Kopi Susu", 0, "gelas", 9000, 32000, 0), ("Teh", 10, "gelas", 1000, 8000, 2),
         ("Gula Aren", 4, "kg", 38000, 0, 1), ("Susu", 24, "liter", 18000, 0, 6), ("Es Batu", 30, "kg", 2500, 0, 5)]
SIZES = [("Es Kopi Susu", "Jumbo", 38000, 0, "", "tidak")]
CHOICES = [("Es Kopi Susu", "Gula", "single", "ya", "Normal", 0, "ya"), ("Es Kopi Susu", "Gula", "single", "ya", "Sedikit", 0, ""),
           ("Es Kopi Susu", "Tambahan", "multi", "tidak", "Extra shot", 6000, "")]
RECIPE = [("Es Kopi Susu", "Standar", "Susu", 120, "ml"), ("Es Kopi Susu", "Standar", "Gula Aren", 25, "g"), ("Es Kopi Susu", "Standar", "Es Batu", 150, "g"),
          ("Es Kopi Susu", "Jumbo", "Susu", 180, "ml"), ("Es Kopi Susu", "Jumbo", "Gula Aren", 35, "g")]


def menu(items=ITEMS, sizes=SIZES, choices=CHOICES, recipe=RECIPE) -> dict:
    return {
        "Barang": pd.DataFrame(items, columns=["Nama Barang", "Jumlah", "Satuan", "Harga Modal", "Harga Jual", "Batas Minimum"]),
        "Varian": pd.DataFrame(sizes, columns=["Barang", "Varian", "Harga Jual", "Harga Modal", "SKU", "Utama"]),
        "Pilihan": pd.DataFrame(choices, columns=["Barang", "Kelompok", "Jenis", "Wajib", "Pilihan", "Tambahan Harga", "Default"]),
        "Satuan": pd.DataFrame({"Kode": ["karung"], "Nama": ["karung 25 kg"]}),
        "Konversi": pd.DataFrame({"Dari": ["karung"], "Ke": ["kg"], "Faktor": [25]}),
        "Resep": pd.DataFrame(recipe, columns=["Barang", "Varian", "Bahan", "Jumlah", "Satuan"]),
    }


RECIPE_ONLY = dict(items=[], sizes=[], choices=[])


class Cafe:
    def __init__(self, bid, sessions):
        self.bid, self.sessions = bid, sessions
        self.headers = {"Authorization": f"Bearer {create_token(business_id=str(bid), scope='owner')}"}

    async def ask(self, method, path, **more):
        from app.core.db import engine as app_engine

        async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url="http://test") as client:
            r = await client.request(method, path, **{**more, "headers": self.headers | more.get("headers", {})})
        await app_engine.dispose()
        return r

    async def bring(self, sheets, numbers=None, seen="", **headers):
        data = sheets if isinstance(sheets, bytes) else _workbook(sheets)
        params = ({"numbers": numbers} if numbers else {}) | ({"seen": seen} if seen else {})
        return await self.ask("POST", "/api/catalog-import", params=params, content=data, headers=headers)

    async def rows(self, sql, **values):
        async with self.sessions() as s:
            await _set_tenant(s, self.bid)
            return [tuple(r) for r in (await s.execute(text(sql), values)).all()]

    async def do(self, sql, **values):
        async with self.sessions() as s:
            await _set_tenant(s, self.bid)
            await s.execute(text(sql), values)
            await s.commit()

    async def item(self, name):
        return (await self.rows("select sell_price, cost_price, current_stock, reorder_threshold from items where name = :n", n=name))[0]

    async def recipe(self, size="Standar", dish="Es Kopi Susu"):
        return [(n, q.normalize(), u) for n, q, u in await self.rows(
            "select c.name, l.quantity, u.code from recipe_lines l join items c on c.id = l.component_item_id join item_variants v on v.id = l.variant_id"
            " left join uoms u on u.id = l.uom_id where l.is_active and v.name = :s and v.item_id = (select id from items where name = :d)"
            " order by l.created_at, l.ctid", s=size, d=dish)]

    async def everything(self) -> dict:
        """Every row an import can touch, with its times: equal means nothing was written at all."""
        return {t: await self.rows(f"select t::text from {t} t where business_id = :b order by 1", b=self.bid)
                for t in ("items", "item_variants", "modifier_groups", "modifiers", "uoms", "uom_conversions", "recipe_lines", "stock_movements", "journal_entries")}

    async def count(self, name, stock, reason="correction"):
        async with self.sessions() as s:
            await _set_tenant(s, self.bid)
            item_id = (await s.execute(text("select id from items where name = :n"), {"n": name})).scalar_one()
            await set_absolute_stock(s, await s.get(Item, item_id), D(stock), reason=reason)
            await s.commit()

    async def price(self, name, price):
        r = await self.ask("PATCH", f"/api/items/{(await self.rows('select id from items where name = :n', n=name))[0][0]}", json={"sell_price": price})
        assert r.status_code == 200, r.text


@pytest.fixture
async def cafe(empty_shop, session_factory):  # noqa: F811
    c = Cafe(empty_shop, session_factory)
    r = await c.bring(menu())
    assert r.status_code == 200, r.text
    return c


def _named(r) -> set:
    return {(d["item"], d["part"], d["field"], d["now"], d["file"]) for d in r.json()["now"]["differences"]}


# ── 1. nothing goes back by itself ───────────────────────────────────────────

async def test_an_old_file_changes_no_number_before_the_owner_chose(cafe):
    await cafe.price("Es Kopi Susu", "35000")
    await cafe.count("Gula Aren", "1.5")
    await cafe.do("update items set cost_price = 40500, reorder_threshold = 2 where name = 'Gula Aren'")
    await cafe.do("update item_variants set sell_price = 41000 where name = 'Jumbo'")
    await cafe.do("update modifiers set price_delta = 7000 where name = 'Extra shot'")
    before = await cafe.everything()
    r = await cafe.bring(menu(), "ask")
    assert r.status_code == 409, r.text
    assert _named(r) == {
        ("Es Kopi Susu", None, "sell_price", "35000", "32000"), ("Gula Aren", None, "current_stock", "1.5", "4"),
        ("Gula Aren", None, "cost_price", "40500", "38000"), ("Gula Aren", None, "reorder_threshold", "2", "1"),
        ("Es Kopi Susu", "Jumbo", "sell_price", "41000", "38000"), ("Es Kopi Susu", "Tambahan: Extra shot", "price_delta", "7000", "6000")}
    assert await cafe.everything() == before


async def test_a_page_that_does_not_know_the_choice_says_it_in_words(cafe):
    """A page from before the choice sends nothing about it and shows the sentence as it is."""
    await cafe.price("Es Kopi Susu", "35000")
    await cafe.count("Gula Aren", "1.5")
    before = await cafe.everything()
    r = await cafe.bring(menu())
    assert r.status_code == 409
    assert r.json()["detail"] == (
        "2 angka di berkas beda dengan yang sekarang. Muat ulang halaman ini, lalu impor lagi untuk memilih. Belum ada yang disimpan. "
        "Es Kopi Susu: harga jual Rp 35.000, di berkas Rp 32.000 | Gula Aren: stok 1,5 kg, di berkas 4 kg")
    assert await cafe.everything() == before


@pytest.mark.parametrize("sheet", [
    {"Nama Barang": ["Susu"], "Jumlah": [1.5]}, {"Nama Barang": ["Gula Aren", "Susu"], "Jumlah": [40_000, 7], "Satuan": ["kg", "liter"], "Harga Modal": [2000, 18000]}])
async def test_the_same_post_without_a_choice_stores_nothing(cafe, sheet):
    """The other side of two tests in test_catalog_import.py that say `numbers=file`."""
    before = await cafe.everything()
    r = await cafe.bring({"Barang": pd.DataFrame(sheet)})
    assert r.status_code == 409 and {d[0] for d in _named(r)} == set(sheet["Nama Barang"])
    assert r.json()["detail"].startswith(f"{len(_named(r))} angka di berkas beda dengan yang sekarang. ") and "Belum ada yang disimpan. " in r.json()["detail"]
    assert await cafe.everything() == before
    assert (await cafe.bring({"Barang": pd.DataFrame(sheet)}, "file")).status_code == 200


async def test_keeping_the_present_numbers_takes_what_is_new_and_the_recipes(cafe):
    await cafe.price("Es Kopi Susu", "35000")
    await cafe.count("Gula Aren", "1.5")
    kept = [await cafe.item(n) for n in ("Es Kopi Susu", "Gula Aren", "Teh")]
    sheets = menu(items=[*ITEMS, ("Kopi Tubruk", 0, "gelas", 0, 15000, 0)], sizes=[*SIZES, ("Teh", "Besar", 11000, 0, "", "ya")],
                  choices=[*CHOICES, ("Es Kopi Susu", "Gula", "single", "ya", "Tanpa", 0, "ya")],
                  recipe=[("Es Kopi Susu", "Standar", "Gula Aren", 20, "g"), ("Kopi Tubruk", "", "Es Batu", 10, "g")])
    r = await cafe.bring(sheets, "keep")
    assert r.status_code == 200, r.text
    said = r.json()
    assert said["kept"] == 3 and said["changed"]["items_new"] == 1 and said["changed"]["items"] == 0
    assert [await cafe.item(n) for n in ("Es Kopi Susu", "Gula Aren", "Teh")] == kept
    assert (await cafe.item("Kopi Tubruk"))[0] == 15000
    assert await cafe.recipe() == [("Susu", D(120), "ml"), ("Gula Aren", D(20), "g"), ("Es Batu", D(150), "g")]
    assert await cafe.recipe(dish="Kopi Tubruk") == [("Es Batu", D(10), "g")]
    # A new size or choice does not take the place of the present default, and with it the price at the till.
    assert await cafe.rows("select v.name, v.is_default from item_variants v join items i on i.id = v.item_id where i.name = 'Teh' order by 1") == [("Besar", False), ("Standar", True)]
    assert await cafe.rows("select name from modifiers where is_default") == [("Normal",)]


async def test_taking_the_file_after_seeing_it_changes_all_of_it(cafe):
    await cafe.price("Es Kopi Susu", "35000")
    await cafe.count("Gula Aren", "1.5")
    await cafe.do("update item_variants set sell_price = 41000 where name = 'Jumbo'")
    await cafe.do("update modifiers set price_delta = 7000, is_active = false where name = 'Extra shot'")
    await cafe.do("update uom_conversions set factor = 30 where factor = 25")
    asked = await cafe.bring(menu(), "ask")
    assert ("1 karung", None, "factor", "30", "25") in _named(asked)
    assert ("Es Kopi Susu", "Tambahan: Extra shot", "is_active", False, True) in _named(asked)
    r = await cafe.bring(menu(), "file", asked.json()["now"]["seen"])
    assert r.status_code == 200, r.text
    assert (await cafe.item("Es Kopi Susu"))[0] == 32000 and (await cafe.item("Gula Aren"))[2] == 4
    assert await cafe.rows("select sell_price from item_variants where name in ('Jumbo') or is_default and item_id = (select id from items where name = 'Es Kopi Susu') order by 1") == [(32000,), (38000,)]
    assert await cafe.rows("select price_delta, is_active from modifiers where name = 'Extra shot'") == [(6000, True)]
    assert (await cafe.bring(menu(), "ask")).status_code == 200                                                 # now it is the same
    assert await cafe.rows("select i.name from items i where current_stock <> (select coalesce(sum(qty_delta), 0) from stock_movements where item_id = i.id)") == []


async def test_a_default_choice_and_a_default_size_are_asked_about_too(cafe):
    await cafe.do("update modifiers set is_default = (name = 'Sedikit') where name in ('Normal', 'Sedikit')")
    asked = await cafe.bring(menu(sizes=[("Es Kopi Susu", "Jumbo", 38000, 0, "J-1", "ya")]), "ask")
    assert _named(asked) == {("Es Kopi Susu", "Gula: Normal", "is_default", False, True), ("Es Kopi Susu", "Gula: Sedikit", "is_default", True, False),
                             ("Es Kopi Susu", "Jumbo", "sku", "", "J-1"), ("Es Kopi Susu", None, "default_size", "Standar", "Jumbo")}
    r = await cafe.bring(menu(sizes=[("Es Kopi Susu", "Jumbo", 38000, 0, "J-1", "ya")]), "file", asked.json()["now"]["seen"])
    assert r.status_code == 200, r.text
    assert await cafe.rows("select name from modifiers where is_default") == [("Normal",)]
    assert (await cafe.item("Es Kopi Susu"))[0] == 38000
    assert await cafe.rows("select sku from item_variants where name = 'Jumbo' and is_default") == [("J-1",)]


async def test_a_price_of_0_in_the_file_is_no_price(cafe):
    """The template puts 0 where there is none; the owner filled it in later."""
    await cafe.do("update items set sell_price = 5000 where name = 'Es Batu'")
    r = await cafe.bring(menu(), "ask")
    assert r.status_code == 200, r.text
    assert (await cafe.item("Es Batu"))[0] == 5000
    assert "Es Batu: harga jual Rp 5.000 tetap, di berkas 0" in r.json()["notes"]


async def test_grams_in_the_file_are_not_stored_as_kilos(cafe):
    items = [i if i[0] != "Gula Aren" else ("Gula Aren", 4000, "g", 38, 0, 1000) for i in ITEMS]
    r = await cafe.bring(menu(items=items), "ask")
    assert r.status_code == 200, r.text
    assert (await cafe.item("Gula Aren"))[1:] == (38000, 4, 1)
    assert any("satuan 'Gula Aren' di berkas g, di sini kg" in w for w in r.json()["warnings"])


# ── 2. compared again at the moment of saving ────────────────────────────────

async def test_what_is_sold_while_the_owner_looks_stays_sold(cafe):
    await cafe.count("Gula Aren", "1.5")
    asked = await cafe.bring(menu(), "ask")
    await cafe.count("Gula Aren", "1.4", "sale")
    await cafe.count("Susu", "23", "sale")                  # it was equal when the owner looked
    r = await cafe.bring(menu(), "file", asked.json()["now"]["seen"])
    assert r.status_code == 200, r.text
    assert (await cafe.item("Gula Aren"))[2] == D("3.9") and (await cafe.item("Susu"))[2] == 23


@pytest.mark.parametrize("change", ["price", "count"])
async def test_what_somebody_changes_while_the_owner_looks_is_asked_again(cafe, change):
    await cafe.price("Es Kopi Susu", "35000")
    await cafe.count("Gula Aren", "1.5")
    asked = await cafe.bring(menu(), "ask")
    await (cafe.price("Es Kopi Susu", "36000") if change == "price" else cafe.count("Gula Aren", "3"))
    before = await cafe.everything()
    r = await cafe.bring(menu(), "file", asked.json()["now"]["seen"])
    assert r.status_code == 409 and r.json()["now"]["again"] is True
    assert (("Es Kopi Susu", None, "sell_price", "36000", "32000") if change == "price" else ("Gula Aren", None, "current_stock", "3", "4")) in _named(r)
    assert await cafe.everything() == before
    r = await cafe.bring(menu(), "file", r.json()["now"]["seen"])
    assert r.status_code == 200 and (await cafe.item("Es Kopi Susu"))[0] == 32000


async def test_a_price_changed_at_the_very_last_moment_is_not_lost(cafe, monkeypatch):
    """Between comparing and writing: the rows are held first and looked at again."""
    from app.services import catalog_import

    await cafe.price("Es Kopi Susu", "35000")
    asked = await cafe.bring(menu(), "ask")
    real = catalog_import._write_numbers

    async def later(*args):
        await cafe.do("update items set sell_price = 37000 where name = 'Es Kopi Susu'")
        return await real(*args)

    monkeypatch.setattr(catalog_import, "_write_numbers", later)
    r = await cafe.bring(menu(), "file", asked.json()["now"]["seen"])
    assert r.status_code == 409 and _named(r) == {("Es Kopi Susu", None, "sell_price", "37000", "32000")}
    assert (await cafe.item("Es Kopi Susu"))[0] == 37000


async def test_pressed_twice_is_stored_once(cafe):
    await cafe.count("Gula Aren", "1.5")
    data = _workbook(menu())
    asked = (await cafe.bring(data, "ask")).json()["now"]["seen"]
    ref = {"X-Client-Ref": uuid.uuid4().hex}
    first = await cafe.bring(data, "file", asked, **ref)
    assert first.status_code == 200, first.text
    stored = await cafe.everything()
    again = await cafe.bring(data, "file", asked, **ref)
    assert again.headers["X-Once"] == "replayed" and again.json() == first.json()
    assert (await cafe.bring(data, "file", asked, **{"X-Client-Ref": uuid.uuid4().hex})).status_code == 200      # and from a page that forgot
    assert await cafe.everything() == stored


async def test_a_question_is_not_remembered_as_a_save(cafe):
    """Its answer got lost: the page asks what became of it and hears that nothing was stored."""
    await cafe.price("Es Kopi Susu", "35000")
    ref = uuid.uuid4().hex
    assert (await cafe.bring(menu(), "ask", **{"X-Client-Ref": ref})).status_code == 409
    assert (await cafe.ask("POST", f"/api/once/{ref}/end")).json()["at"] is None


# ── 3. a recipe can be corrected fully ───────────────────────────────────────

async def test_0_takes_an_ingredient_out_by_name_and_left_out_stays(cafe):
    r = await cafe.bring(menu(**RECIPE_ONLY, recipe=[("Es Kopi Susu", "Standar", "Gula Aren", 0, "g"), ("Es Kopi Susu", "Jumbo", "Susu", 200, "ml"),
                                                     ("Es Kopi Susu", "", "Teh", 1, ""), ("Es Kopi Susu", "Jumbo", "Teh", 0, "")]), "ask")
    assert r.status_code == 200, r.text
    assert r.json()["recipes"] == [
        {"item": "Es Kopi Susu", "size": "Standar", "ingredient": "Gula Aren", "before": {"quantity": "25", "unit": "g"}, "after": None},
        {"item": "Es Kopi Susu", "size": "Jumbo", "ingredient": "Susu", "before": {"quantity": "180", "unit": "ml"}, "after": {"quantity": "200", "unit": "ml"}},
        {"item": "Es Kopi Susu", "size": "Standar", "ingredient": "Teh", "before": None, "after": {"quantity": "1", "unit": "gelas"}}]
    assert await cafe.recipe() == [("Susu", D(120), "ml"), ("Es Batu", D(150), "g"), ("Teh", D(1), None)]
    assert await cafe.recipe("Jumbo") == [("Susu", D(200), "ml"), ("Gula Aren", D(35), "g")]
    assert "'Teh' memang tidak ada di resep 'Es Kopi Susu (Jumbo)'" in r.json()["notes"]
    assert not [w for w in r.json()["warnings"] if "tanpa resep" in w]
    # Nothing is deleted, and it can come back.
    assert len(await cafe.rows("select 1 from recipe_lines")) == 6
    assert (await cafe.bring(menu(**RECIPE_ONLY, recipe=[("Es Kopi Susu", "Standar", "Gula Aren", 15, "g")]))).status_code == 200
    assert ("Gula Aren", D(15), "g") in await cafe.recipe()


@pytest.mark.parametrize("lang, still", [
    ("id", "'Es Kopi Susu (Standar)' masih memakai Gula Aren dan Es Batu, yang tidak ada di berkas. Mau dikeluarkan? Tulis di sheet Resep dengan jumlah 0, lalu impor lagi"),
    ("en", "'Es Kopi Susu (Standar)' still uses Gula Aren and Es Batu, not in the file. To take them out, put them in the Recipes sheet with quantity 0 and import again")])
async def test_a_name_typed_over_another_ingredient_says_that_the_old_one_is_still_in(cafe, lang, still):
    """Otherwise the next cup takes both kinds of milk and nobody knows."""
    await cafe.do("update businesses set language_preference = :l", l=lang)
    r = await cafe.bring(menu(**RECIPE_ONLY, recipe=[("Es Kopi Susu", "Standar", "Susu", 120, "ml"), ("Es Kopi Susu", "Standar", "Teh", 1, ""), *RECIPE[3:]]), "ask")
    assert r.status_code == 200, r.text
    assert [w for w in r.json()["warnings"] if "Es Batu" in w] == [still]
    assert still not in r.json()["notes"] and not [w for w in r.json()["warnings"] if "Jumbo" in w]
    assert len(await cafe.recipe()) == 4
    # Taken out as it says: nothing more to tell.
    r = await cafe.bring(menu(**RECIPE_ONLY, recipe=[*RECIPE[:1], ("Es Kopi Susu", "Standar", "Teh", 1, ""), *((*l[:3], 0, l[4]) for l in RECIPE[1:3])]), "ask")
    assert r.status_code == 200 and not [w for w in (*r.json()["warnings"], *r.json()["notes"]) if "Es Batu" in w], r.text
    assert await cafe.recipe() == [("Susu", D(120), "ml"), ("Teh", D(1), None)]


async def test_a_row_that_was_only_removed_is_named_quietly(cafe):
    r = await cafe.bring(menu(**RECIPE_ONLY, recipe=[RECIPE[0], RECIPE[2]]), "ask")
    assert r.status_code == 200, r.text
    assert [n for n in r.json()["notes"] if "masih memakai Gula Aren, yang tidak ada di berkas" in n]
    assert not [w for w in r.json()["warnings"] if "masih memakai" in w]
    assert len(await cafe.recipe()) == 3


async def test_a_dish_without_any_recipe_left_is_told(cafe):
    r = await cafe.bring(menu(**RECIPE_ONLY, recipe=[("Es Kopi Susu", "Jumbo", "Gula Aren", 0, "g"), ("Es Kopi Susu", "Jumbo", "Susu", 0, "ml")]), "ask")
    assert r.status_code == 200, r.text
    assert "'Es Kopi Susu (Jumbo)' sekarang tanpa resep. Kalau terjual, bahan tidak berkurang lagi, yang berkurang stok 'Es Kopi Susu' sendiri" in r.json()["warnings"]
    assert await cafe.recipe("Jumbo") == [] and len(await cafe.recipe()) == 3


async def test_an_item_without_any_size_can_get_a_recipe_too(cafe):
    await cafe.do("insert into items (business_id, name, unit) values (:b, 'Roti', 'pcs')", b=cafe.bid)
    r = await cafe.bring(menu(**RECIPE_ONLY, recipe=[("Roti", "", "Susu", 10, "ml")]) | {
        "Varian": pd.DataFrame({"Barang": ["Roti"], "Varian": ["Besar"], "Harga Jual": [9000]})}, "ask")
    assert r.status_code == 200, r.text
    assert await cafe.recipe(dish="Roti") == [("Susu", D(10), "ml")]


@pytest.mark.parametrize("quantity, says", [("", "Tulis 0 untuk mengeluarkannya"), (-1, "Tulis 0 untuk mengeluarkannya"), (0.0002, "terlalu kecil")])
async def test_a_quantity_that_is_no_quantity_is_refused(cafe, quantity, says):
    r = await cafe.bring(menu(**RECIPE_ONLY, recipe=[("Es Kopi Susu", "Standar", "Gula Aren", quantity, "kg")]), "ask")
    assert r.status_code == 422 and "baris 2" in r.json()["detail"] and says in r.json()["detail"], r.text
    assert len(await cafe.recipe()) == 3


async def test_a_unit_that_cannot_be_reckoned_is_told(cafe):
    """The till would refuse the dish from then on."""
    r = await cafe.bring(menu(**RECIPE_ONLY, recipe=[("Es Kopi Susu", "Standar", "Gula Aren", 15, "ml")]), "ask")
    assert r.status_code == 200 and any("'Gula Aren' dihitung per kg, dan ml" in w for w in r.json()["warnings"]), r.text


# ── 4. the menu as it is now ─────────────────────────────────────────────────

async def _download(cafe) -> bytes:
    r = await cafe.ask("GET", "/api/catalog-export")
    assert r.status_code == 200, r.text
    return r.content


async def _odd_things(cafe):
    """What a year of use leaves behind."""
    await cafe.count("Gula Aren", "1.337")
    await cafe.do("update items set cost_price = 145666.67 where name = 'Gula Aren'")
    await cafe.do("update modifiers set is_active = false where name = 'Extra shot'")
    await cafe.do("update recipe_lines set is_active = false where quantity = 35")
    await cafe.do("update recipe_lines set uom_id = null, quantity = 0.03 where quantity = 25")
    await cafe.do("update uom_conversions set factor = 0.333333 where factor = 0.04")
    await cafe.do("update uom_conversions set factor = 3 where factor = 25")
    for name, unit in (("=1+1", "pcs"), ("None", "gelas besar"), ("  Teh Panas ", "pcs"), ("100", "g"), ("Teh", "gelas")):   # the last one: a name used twice
        await cafe.do("insert into items (business_id, name, unit, current_stock, sell_price) values (:b, :n, :u, 1.5, 12.5)", b=cafe.bid, n=name, u=unit)
    await cafe.do("insert into item_variants (business_id, item_id, name, sell_price, is_default) select business_id, id, 'Panas', sell_price, true from items i"
                  " where not exists (select 1 from item_variants v where v.item_id = i.id)")
    await cafe.do("insert into modifiers (business_id, group_id, name) select business_id, id, 'None' from modifier_groups where name = 'Gula'")


@pytest.mark.parametrize("lang", ["id", "en"])
@pytest.mark.parametrize("odd", [False, True])
async def test_downloaded_and_imported_unchanged_changes_nothing_at_all(cafe, lang, odd):
    if odd:
        await _odd_things(cafe)
    await cafe.do("update businesses set language_preference = :l where id = :b", l=lang, b=cafe.bid)
    before = await cafe.everything()
    r = await cafe.bring(await _download(cafe), "ask")
    assert r.status_code == 200, r.text
    assert not any(r.json()["changed"].values()) and r.json()["recipes"] == []
    assert [w for w in r.json()["warnings"] if w not in r.json()["notes"]] == []
    assert await cafe.everything() == before


async def test_the_download_is_all_of_the_menu_with_the_recipes_in_their_order(cafe):
    book = openpyxl.load_workbook(io.BytesIO(await _download(cafe)))
    assert book.sheetnames == ["Barang", "Varian", "Pilihan", "Satuan", "Konversi", "Resep"]
    rows = {ws.title: [tuple(c.value for c in r)[:n] for r in ws.iter_rows(min_row=2)] for ws, n in zip(book, (6, 6, 7, 2, 3, 5))}
    assert sorted(rows["Barang"]) == sorted(ITEMS)
    assert rows["Varian"] == [("Es Kopi Susu", "Standar", None, None, None, "ya"), ("Es Kopi Susu", "Jumbo", 38000, 0, None, "tidak")]
    assert rows["Pilihan"] == [(*c[:6], c[6] or None) for c in CHOICES]
    assert (rows["Satuan"], rows["Konversi"]) == ([("karung", "karung 25 kg")], [("karung", "kg", 25)])
    assert rows["Resep"] == RECIPE
    assert "Tulis 0" in book["Resep"].cell(1, 7).value and "tetap ada di resep" in book["Resep"].cell(1, 7).value
    template = openpyxl.load_workbook(io.BytesIO((await cafe.ask("GET", "/api/catalog-template")).content))
    assert template["Resep"].cell(1, 7).value == book["Resep"].cell(1, 7).value


async def test_one_recipe_changed_in_the_download_changes_that_and_nothing_else(cafe):
    await cafe.price("Es Kopi Susu", "35000")
    await cafe.count("Gula Aren", "1.5")
    book = openpyxl.load_workbook(io.BytesIO(await _download(cafe)))
    next(r for r in book["Resep"].iter_rows(min_row=2) if r[2].value == "Gula Aren")[3].value = 20
    out = io.BytesIO()
    book.save(out)
    before = await cafe.everything()
    r = await cafe.bring(out.getvalue(), "ask")
    assert r.status_code == 200 and {k for k, n in r.json()["changed"].items() if n} == {"recipe_lines"}, r.text
    after = await cafe.everything()
    assert {t for t in before if before[t] != after[t]} == {"recipe_lines"}
    assert await cafe.recipe() == [("Susu", D(120), "ml"), ("Gula Aren", D(20), "g"), ("Es Batu", D(150), "g")]


async def test_a_sale_between_download_and_import_is_no_question(cafe):
    data = await _download(cafe)
    await cafe.count("Susu", "20", "sale")
    before = await cafe.everything()
    r = await cafe.bring(data, "ask")
    assert r.status_code == 200 and not any(r.json()["changed"].values()), r.text
    assert await cafe.everything() == before and (await cafe.item("Susu"))[2] == 20


async def test_without_the_time_in_the_file_a_sale_since_is_asked_about_and_only_that(cafe):
    book = openpyxl.load_workbook(io.BytesIO(await _download(cafe)))
    for c in book["Satuan"][1][2:]:
        c.value = None
    out = io.BytesIO()
    book.save(out)
    await cafe.count("Susu", "20", "sale")
    assert _named(await cafe.bring(out.getvalue(), "ask")) == {("Susu", None, "current_stock", "20", "24")}


# ── 5. what needs a look and what does not ───────────────────────────────────

async def test_what_is_there_already_is_a_note_and_a_doubt_is_not(cafe):
    r = await cafe.bring(menu(items=[*ITEMS, ("Garam", 1.5, "g", 10, 0, 0)]), "ask")
    assert r.status_code == 200, r.text
    assert r.json()["notes"] == ["Konversi karung→kg sudah ada, dilewati"]
    assert [w for w in r.json()["warnings"] if w not in r.json()["notes"]][1:] == [
        "Sheet 'Barang' baris 7: jumlah 'Garam' terbaca 1,5 g. Kalau maksudnya 1500, tulis 1500 tanpa titik atau koma lalu impor lagi"]


# ── 6. the WhatsApp stock Excel is a count, not a price list ─────────────────

@pytest.mark.parametrize("lang", ["id", "en"])
async def test_the_stock_excel_counts_and_leaves_the_prices(cafe, session_factory, lang):  # noqa: F811
    await cafe.do("update businesses set language_preference = :l where id = :b", l=lang, b=cafe.bid)
    await cafe.price("Teh", "9000")
    await cafe.count("Teh", "3")
    said = await _import_over_whatsapp(session_factory, cafe.bid, {
        "Nama Barang": ["Teh", "Susu", "Garam"], "Jumlah": [12, 20, 5], "Satuan": ["gelas", "liter", "pcs"],
        "Harga Modal": [1000, 18000, 2000], "Harga Jual": [8000, 0, 0], "Batas Minimum": [2, 6, 1]})
    assert await cafe.item("Teh") == (9000, 1000, 12, 2) and (await cafe.item("Susu"))[2] == 20
    assert (await cafe.item("Garam"))[1] == 2000                                                    # new: all of it is taken
    assert ("Teh: harga jual Rp 9.000, di berkas Rp 8.000" if lang == "id" else "Teh: sell price Rp 9,000, in the file Rp 8,000") in said, said
    assert ("Impor katalog" if lang == "id" else "Catalog import") in said
    # Nothing different in it: the answer is as it was.
    assert await _import_over_whatsapp(session_factory, cafe.bid, {"Nama Barang": ["Teh"], "Jumlah": [11], "Harga Jual": [9000]}) == "Sip"


# ── a server without the choice, and one that is told nothing ────────────────

async def test_the_service_itself_takes_the_file_when_nobody_is_asked(cafe, session_factory):  # noqa: F811
    await cafe.price("Teh", "9000")
    async with session_factory() as s:
        await _set_tenant(s, cafe.bid)
        r = await import_catalog(s, await s.get(Business, cafe.bid), _workbook(menu()))
        await s.commit()
    assert r["items_updated"] == 5 and r["changed"]["items"] == 1 and (await cafe.item("Teh"))[0] == 8000


# ── a big menu ───────────────────────────────────────────────────────────────

def _big(dishes: int, amount: int) -> dict:
    names = [f"Menu {n:02d}" for n in range(dishes)]
    return menu(
        items=[*ITEMS[2:], *((n, 0, "porsi", 5000, 20000, 0) for n in names)],
        sizes=[(n, "Besar", 25000, 0, "", "tidak") for n in names],
        choices=[(n, "Pedas", "single", "ya", c, 0, "") for n in names for c in ("Sedang", "Pedas")],
        recipe=[(n, s, i, amount, u) for n in names for s in ("Standar", "Besar") for i, u in (("Susu", "ml"), ("Gula Aren", "g"))])


async def test_a_bigger_menu_does_not_ask_the_database_for_every_row(empty_shop, engine, session_factory):  # noqa: F811
    from sqlalchemy import event

    asked, trips = [], []
    event.listen(engine.sync_engine, "before_cursor_execute", lambda *a: asked.append(a[2]))
    for dishes, amount in ((5, 10), (30, 10), (5, 20), (30, 30)):       # new, 25 more, then the recipes of 5 and of 30 dishes changed
        async with session_factory() as s:
            await _set_tenant(s, empty_shop)
            asked.clear()
            r = await import_catalog(s, await s.get(Business, empty_shop), _workbook(_big(dishes, amount)))
            trips.append(len(asked))
            await s.commit()
    assert r["changed"]["recipe_lines"] == 120
    assert trips[1] <= trips[0] + 3 and trips[3] <= trips[2] + 3, trips


async def test_recipes_from_before_keep_their_order_when_several_change_at_once(cafe):
    """Lines saved before every line had its own time share one: a changed one would move to the end."""
    await cafe.do("update recipe_lines set created_at = '2026-09-01' where business_id = :b", b=cafe.bid)
    standard, jumbo = await cafe.recipe(), await cafe.recipe("Jumbo")
    r = await cafe.bring(menu(**RECIPE_ONLY, recipe=[
        ("Es Kopi Susu", "Standar", standard[0][0], 111, standard[0][2]), ("Es Kopi Susu", "Jumbo", jumbo[0][0], 222, jumbo[0][2])]), "ask")
    assert r.status_code == 200 and r.json()["changed"]["recipe_lines"] == 2, r.text
    assert await cafe.recipe() == [(standard[0][0], D(111), standard[0][2]), *standard[1:]]
    assert await cafe.recipe("Jumbo") == [(jumbo[0][0], D(222), jumbo[0][2]), *jumbo[1:]]
