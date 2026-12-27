"""Numbers as people write them in a spreadsheet: "12.500", "12,500", "Rp 12.500,50".

One reader for every import. It is certain or it raises `UnclearNumber`; nothing
is guessed and nothing unreadable becomes zero. A cell that already is a number
is taken as it is.

A single mark with three digits behind it is the hard case. In a price it groups
thousands: nobody writes a price in thousandths of a rupiah. In a quantity both
readings are normal ("1.500" is 1500 g or 1,5 kg), so the person has to say.
"""
from __future__ import annotations

import numbers
import re
from decimal import Decimal
from typing import Literal

import pandas as pd

Kind = Literal["price", "quantity"]

_MONEY_WORDS = re.compile(r"^(?:rp|idr)\.?\s*|(?:,|\.)-+$", re.I)
_GROUPED = {mark: re.compile(rf"\d{{1,3}}(?:{re.escape(mark)}\d{{3}})+") for mark in ".,"}


class UnclearNumber(ValueError):
    """The text has no single meaning as a number. `both` holds the two readings
    when there are exactly two."""

    def __init__(self, text: str, both: tuple[str, str] | None = None):
        self.text, self.both = text, both
        super().__init__(text)


def read_number(value, kind: Kind) -> Decimal | None:
    """The number in a cell, or None when the cell is blank."""
    if value is None or (isinstance(value, str) and not value.strip()):
        return None
    if isinstance(value, numbers.Number) and not isinstance(value, bool):
        return None if pd.isna(value) else Decimal(str(value))
    if not isinstance(value, str):
        if pd.isna(value):
            return None
        raise UnclearNumber(str(value))  # Excel turned "12.5" into a date, or a yes/no

    text = value.strip()
    s = _MONEY_WORDS.sub("", text.replace("\u2212", "-").replace("\u00a0", " ")).strip()
    sign, s = (-1, s[1:].strip()) if s.startswith("-") else (1, s)
    if re.fullmatch(r"\d{1,3}(?: \d{3})+", s):
        s = s.replace(" ", "")
    if not re.fullmatch(r"[\d.,]*\d[\d.,]*", s):
        raise UnclearNumber(text)

    marks = [c for c in s if c in ".,"]
    if not marks:
        return sign * Decimal(s)
    last = marks[-1]
    head, tail = s.rsplit(last, 1)
    if len(set(marks)) == 2:
        # "1.250.000,50": the last mark is the decimal one, the other groups.
        other = "," if last == "." else "."
        if marks.count(last) > 1 or not tail or not _GROUPED[other].fullmatch(head):
            raise UnclearNumber(text)
        return sign * Decimal(f"{head.replace(other, '')}.{tail}")
    if len(marks) > 1:
        if not _GROUPED[last].fullmatch(s):
            raise UnclearNumber(text)
        return sign * Decimal(s.replace(last, ""))
    if _GROUPED[last].fullmatch(s) and not s.startswith("0"):
        if kind == "price":
            return sign * Decimal(head + tail)
        raise UnclearNumber(text, both=(head + tail, f"{head},{tail}".rstrip("0").rstrip(",")))
    return sign * Decimal(f"{head or '0'}.{tail or '0'}")


def unclear_text(exc: UnclearNumber, lang: str = "id") -> str:
    """Why the number was not taken and what to write instead."""
    if exc.both:
        a, b = exc.both
        return f"'{exc.text}' can be {a} or {b.replace(',', '.')}, write it without a thousands mark" if lang == "en" else \
            f"'{exc.text}' bisa {a} atau {b}, tulis tanpa titik ribuan"
    return f"'{exc.text}' is not a clear number" if lang == "en" else f"'{exc.text}' angkanya kurang jelas"


def suspiciously_low(value: Decimal | None, field: str, unit: str = "") -> bool:
    """A price that lost its thousands before it reached us: an English Excel
    turns a typed "12.500" into the number 12.5. It is told, not changed: the
    file does hold 12.5, and a gram of sugar may really cost Rp 17."""
    if value is None or value <= 0:
        return False
    if field != "cost_price":
        return value < 500
    unit = unit.strip().lower()
    if unit in {"g", "gr", "gram", "ml", "cc", "mg"}:
        return False
    return value < (1000 if unit in {"kg", "kilo", "kilogram", "l", "lt", "ltr", "liter", "litre"} else 100)
