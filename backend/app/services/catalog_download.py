"""When a menu file was downloaded and what it said then, kept inside the file.

A downloaded file is changed by hand and comes back hours later. Meanwhile dishes
were sold and prices changed in the app. Only with what it said at first can the
import tell a number the owner typed from one that merely grew old.

It is text in a hidden column of the sheet with units, beside the table: that
survives saving in Excel, LibreOffice and Google Sheets, and a server that does
not know it leaves the column alone. A file without it (the template, one typed
from nothing, one from before this) is compared with the café as it is now.
"""
from __future__ import annotations

import base64
import io
import json
import uuid
import zlib
from dataclasses import dataclass, field
from datetime import datetime
from decimal import Decimal

import openpyxl
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from app.models import RequestLog

SIGN = "poernama1"
CELL = 30_000                   # Excel holds 32,767 characters in one cell
MOST = 20 * 1024 * 1024         # unpacked
TEXTS = ("sku", "default_size")
CHANNEL = "catalog-import"      # in request_logs: what a downloaded file brought in earlier


@dataclass
class Download:
    at: datetime
    cafe: str
    file: str                                               # every download has its own
    values: dict[str, object] = field(default_factory=dict)         # "row id|column" -> what the file said
    recipes: dict[str, dict[str, list]] = field(default_factory=dict)      # size id -> ingredient id -> [quantity, unit]
    stock: dict[str, str] = field(default_factory=dict)     # what the café had, also after the file was imported once
    moved: dict[uuid.UUID, tuple] = field(default_factory=dict)     # filled in by the import: stock moves since the download
    later: dict[uuid.UUID, tuple] = field(default_factory=dict)     # and those since the owner looked at the list

    def said(self, row_id, column: str):
        """What the file said when it was downloaded or last imported. None: not in it."""
        v = self.values.get(key(row_id, column))
        return Decimal(v) if isinstance(v, str) and column not in TEXTS else v

    def untouched(self, row_id, column: str, value) -> bool:
        said = self.said(row_id, column)
        return said is not None and said == value


def key(row_id, column: str) -> str:
    return f"{row_id}|{column}"


def plain(v):
    return f"{v:f}" if isinstance(v, Decimal) else v


def pack(d: Download) -> list[str]:
    """As the texts of a few cells."""
    raw = json.dumps({"at": d.at.isoformat(), "cafe": d.cafe, "file": d.file, "values": d.values, "recipes": d.recipes, "stock": d.stock}, separators=(",", ":"))
    text = base64.b64encode(zlib.compress(raw.encode(), 6)).decode()
    parts = [text[n:n + CELL] for n in range(0, len(text), CELL)]
    return [f"{SIGN}:{n}/{len(parts)}:{part}" for n, part in enumerate(parts)]


def unpack(cells) -> Download | None:
    """None for anything that is not whole: then the file is one without it."""
    parts: dict[int, str] = {}
    total = None
    for c in cells:
        if isinstance(c, str) and c.startswith(f"{SIGN}:"):
            try:
                _, place, part = c.split(":", 2)
                n, of = map(int, place.split("/"))
            except ValueError:
                return None
            parts[n], total = part, of
    if not parts or sorted(parts) != list(range(total)):
        return None
    try:
        unzip = zlib.decompressobj()
        raw = unzip.decompress(base64.b64decode("".join(parts[n] for n in range(total)), validate=True), MOST)
        if not unzip.eof:
            return None
        d = Download(**json.loads(raw))
        d.at = datetime.fromisoformat(d.at)
        numbers = [*d.stock.values(), *(v for k, v in d.values.items() if isinstance(v, str) and k.split("|")[1] not in TEXTS),
                   *(line[0] for lines in d.recipes.values() for line in lines.values())]
        return d if d.at.tzinfo is not None and all(Decimal(v).is_finite() for v in numbers) else None
    except (ValueError, TypeError, ArithmeticError, AttributeError, LookupError, zlib.error):
        return None


def read(data: bytes) -> Download | None:
    """From a whole workbook, for the bot, which reads no more than its first sheet."""
    try:
        book = openpyxl.load_workbook(io.BytesIO(data), read_only=True, data_only=True)
        for sheet in book.worksheets:
            if found := unpack(next(sheet.iter_rows(max_row=1, values_only=True), ())):
                return found
    except Exception:       # whatever is wrong with the file, its own reader says so
        pass
    return None


async def add_earlier(session: AsyncSession, business_id: uuid.UUID, d: Download) -> None:
    """The same file imported before: what it brought in then is what it says now.
    Without this, a number typed back to what it was would pass for one that nobody touched."""
    for raw in (await session.execute(
        select(RequestLog.raw_query).where(RequestLog.business_id == business_id, RequestLog.channel == CHANNEL, RequestLog.path == f"file/{d.file}",
                                           RequestLog.created_at >= d.at).order_by(RequestLog.id))).scalars():
        before = json.loads(raw)
        d.values |= before["values"]
        for size, lines in before["recipes"].items():
            d.recipes.setdefault(size, {}).update(lines)


def remember(session: AsyncSession, business_id: uuid.UUID, d: Download, values: dict, recipes: dict) -> None:
    if values or recipes:
        session.add(RequestLog(business_id=business_id, channel=CHANNEL, path=f"file/{d.file}", latency_ms=0, status="ok",
                               raw_query=json.dumps({"values": values, "recipes": recipes}, separators=(",", ":"))))
