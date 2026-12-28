"""The menu downloaded in the morning, sent to the bot in the afternoon. The bot takes a count
at once, without a question: only what was typed in that file may change.

Needs the local Postgres (roadmap §2). No skip marker: unreachable DB fails.
"""
import io
from unittest.mock import AsyncMock, patch

import openpyxl
import pytest

from app.models import Business
from app.whatsapp import processor

from tests.test_catalog_import import empty_shop, engine, session_factory  # noqa: F401  fixtures
from tests.test_catalog_import_again import _download, _named, cafe  # noqa: F401
from tests.test_catalog_import_download import restamped, typed

REST = {"id": "_Stok yang tidak kamu ubah di berkas tetap seperti sekarang._", "en": "_Stock you did not change in the file stays as it is now._"}


async def send(cafe, data) -> str:  # noqa: F811
    async with cafe.sessions() as s:
        business = await s.get(Business, cafe.bid)
    with (patch("app.whatsapp.client.download_media", new=AsyncMock(return_value=(data, "x"))),
          patch("app.ai.composer.compose_reply", new=AsyncMock(return_value="Sip"))):
        return (await processor._handle_document(business, {"document": {"id": "m", "filename": "menu-sekarang.xlsx"}}))[1]


async def test_a_file_nobody_changed_undoes_no_sale_delivery_or_count(cafe):  # noqa: F811
    data = await _download(cafe)
    await cafe.count("Susu", "20", "sale")
    await cafe.count("Es Batu", "42", "purchase")
    await cafe.count("Gula Aren", "3.5")
    await cafe.price("Teh", "9000")
    before = await cafe.everything()
    assert await send(cafe, data) == "*Tidak ada stok yang berubah*\n\n" + REST["id"]
    assert await cafe.everything() == before


@pytest.mark.parametrize("lang, says", [
    ("id", "✅ *Stok dari Excel sudah tersimpan*\n- Teh: 10 gelas jadi 12 gelas\n- Susu: 20 liter jadi 26 liter\n\n_Yang terjual dan masuk sejak diunduh sudah dihitung._\n"),
    ("en", "✅ *Stock from Excel saved*\n- Teh: 10 gelas becomes 12 gelas\n- Susu: 20 liter becomes 26 liter\n\n_What was sold and received since the download is counted in._\n")])
async def test_a_typed_stock_changes_less_what_was_sold_since_and_the_rest_stays(cafe, lang, says):  # noqa: F811
    await cafe.do("update businesses set language_preference = :l", l=lang)
    data = await _download(cafe)
    book = openpyxl.load_workbook(io.BytesIO(data))
    for row in book.worksheets[0].iter_rows(min_row=2):
        if row[0].value in ("Susu", "Teh"):
            row[1].value = {"Susu": 30, "Teh": 12}[row[0].value]
    out = io.BytesIO()
    book.save(out)
    await cafe.count("Susu", "20", "sale")
    await cafe.count("Es Batu", "25", "sale")
    assert sorted((await send(cafe, out.getvalue())).split("\n")) == sorted((says + REST[lang]).split("\n"))       # items made at one moment have no fixed order
    assert [(await cafe.item(n))[2] for n in ("Susu", "Teh", "Es Batu", "Gula Aren")] == [26, 12, 25, 4]
    assert await cafe.rows("select i.name from items i where current_stock <> (select coalesce(sum(qty_delta), 0) from stock_movements where item_id = i.id)") == []
    assert await cafe.rows("select count(*) from stock_movements where source_type = 'stock_import' and item_id = (select id from items where name = 'Es Batu')") == [(1,)]     # only the opening one


async def test_the_same_file_sent_twice_changes_nothing_the_second_time(cafe):  # noqa: F811
    book = openpyxl.load_workbook(io.BytesIO(typed(await _download(cafe), ("Susu", "Jumlah", 30))))
    book["Barang"].append(["Roti", 40, "pcs", 2000, 7000, 5])
    out = io.BytesIO()
    book.save(out)
    assert "- Susu: 24 liter jadi 30 liter\n- 1 barang baru" in await send(cafe, out.getvalue())
    assert await cafe.item("Roti") == (7000, 2000, 40, 5)
    await cafe.count("Susu", "28", "sale")
    await cafe.count("Roti", "33", "sale")
    await cafe.count("Susu", "27")                          # counted in the app after the first time
    before = await cafe.everything()
    assert (await send(cafe, out.getvalue())).startswith("*Tidak ada stok yang berubah*")
    assert await cafe.everything() == before
    r = await cafe.bring(out.getvalue(), "ask")             # and the dashboard knows what the bot took
    assert r.status_code == 200, r.text
    assert await cafe.everything() == before


async def test_a_stock_typed_back_is_taken_by_the_bot_too(cafe):  # noqa: F811
    data = await _download(cafe)
    await send(cafe, typed(data, ("Susu", "Jumlah", 30)))
    assert "- Susu: 30 liter jadi 24 liter" in await send(cafe, data)
    assert (await cafe.item("Susu"))[2] == 24


async def test_a_typed_price_is_named_and_stays_and_an_old_one_is_not_mentioned(cafe):  # noqa: F811
    data = typed(await _download(cafe), ("Es Kopi Susu", "Harga Jual", 33000))
    await cafe.price("Teh", "9000")
    before = await cafe.everything()
    said = await send(cafe, data)
    assert "Es Kopi Susu: harga jual Rp 32.000, di berkas Rp 33.000" in said and "Teh" not in said
    assert "Pengaturan › Impor katalog" in said and "Yang diubah cuma stoknya" not in said
    assert await cafe.everything() == before
    assert _named(await cafe.bring(data, "ask")) == {("Es Kopi Susu", None, "sell_price", "32000", "33000")}


async def test_another_unit_typed_is_not_stored_as_the_old_one(cafe):  # noqa: F811
    book = openpyxl.load_workbook(io.BytesIO(typed(await _download(cafe), ("Gula Aren", "Jumlah", 4000))))
    next(r for r in book["Barang"].iter_rows(min_row=2) if r[0].value == "Gula Aren")[2].value = "g"
    out = io.BytesIO()
    book.save(out)
    assert "satuan 'Gula Aren' di berkas g, di sini kg, jadi angkanya tidak diubah" in await send(cafe, out.getvalue())
    assert (await cafe.item("Gula Aren"))[2] == 4


async def test_an_empty_stock_in_the_download_is_not_zero(cafe):  # noqa: F811
    assert (await send(cafe, typed(await _download(cafe), ("Susu", "Jumlah", None)))).startswith("*Tidak ada stok yang berubah*")
    assert (await cafe.item("Susu"))[2] == 24


@pytest.mark.parametrize("how", ["no time", "another cafe"])
async def test_a_file_without_its_time_is_the_count_it_always_was(cafe, how):  # noqa: F811
    data = await _download(cafe)
    if how == "no time":
        book = openpyxl.load_workbook(io.BytesIO(data))
        for c in book["Satuan"][1][2:]:
            c.value = None
        out = io.BytesIO()
        book.save(out)
        data = out.getvalue()
    else:
        data = restamped(data, cafe="00000000-0000-0000-0000-000000000000")
    await cafe.count("Susu", "20", "sale")
    assert await send(cafe, data) == "Sip"
    assert (await cafe.item("Susu"))[2] == 24
