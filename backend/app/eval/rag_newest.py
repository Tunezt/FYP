"""A small question set for the receipt search with known answers (siap-wa2, review finding 7).

Written for "kapan terakhir beli ...": the closed sets (rag_heldout*) were looked at and are
used up. 226 notas of one cafe, most items bought 10 to 60 times, and questions with a time
word, a price word, "bukan"/"tanpa", a typo or a brand. Each has one right nota (its date),
or none. Plain data and stand-ins, no app import, so the same file scores an older version too.

No real AI: `fake_embed` puts every nota at a distance of 0.2 to 0.4 from a question, as the
real one does, with the older notas of an item a little closer. The judge is either `perfect`
(says yes to exactly the notas that fit) or `refusing` (says no to all): what is right with
the refusing one does not depend on the AI.
"""
import hashlib
import math
import re
from collections.abc import Awaitable, Callable
from datetime import date, datetime, timedelta, timezone

DIM = 768

# name, supplier, last bought, days between, times, quantity, unit, unit price
ITEMS = [
    ("Susu UHT", "Toko Supply", date(2026, 12, 20), 4, 40, 12, "liter", 17000),
    ("Susu UHT Diamond", "Toko Makmur", date(2026, 12, 10), 9, 12, 6, "liter", 19500),
    ("Susu Kental Manis", "Toko Supply", date(2026, 12, 24), 11, 10, 10, "kaleng", 12000),
    ("Gula Aren", "Toko Supply", date(2026, 12, 18), 6, 20, 5, "kg", 38000),
    ("Gula Pasir", "Pasar Induk", date(2026, 12, 22), 8, 15, 10, "kg", 17500),
    ("Biji Kopi Arabica Gayo", "Roast Supply Co", date(2026, 12, 15), 10, 14, 3, "kg", 145000),
    ("Biji Kopi Robusta", "Roast Supply Co", date(2026, 12, 21), 12, 10, 4, "kg", 82000),
    ("Gelas Plastik", "Kemasan Jaya", date(2026, 12, 12), 7, 18, 100, "pcs", 450),
    ("Sirup Monin Vanilla", "Toko Makmur", date(2026, 11, 28), 15, 9, 2, "botol", 135000),
    ("Keju Kraft Cheddar", "Toko Makmur", date(2026, 12, 5), 14, 9, 3, "pack", 52000),
    ("Telur Ayam", "Pasar Induk", date(2026, 12, 25), 2, 60, 3, "kg", 28000),
    ("Teh Hijau", "Toko Supply", date(2026, 12, 1), 30, 4, 2, "pack", 24000),
    ("Teh Hitam", "Toko Supply", date(2026, 12, 17), 25, 5, 2, "pack", 21000),
]
# One nota of an item with another price: the cheapest or the dearest one.
ODD_PRICE = {("Gula Aren", date(2026, 11, 6)): 31000, ("Telur Ayam", date(2026, 10, 14)): 35000}


def notas() -> list[dict]:
    out = []
    for name, supplier, last, step, times, qty, unit, price in ITEMS:
        for i in range(times):
            day = last - timedelta(days=i * step)
            each = ODD_PRICE.get((name, day), price)
            out.append({
                "supplier": supplier, "total_amount": qty * each, "day": day,
                "occurred_at": datetime(day.year, day.month, day.day, 3, tzinfo=timezone.utc),
                "parsed_data": {"supplier": supplier, "total_amount": qty * each, "items": [
                    {"name": name, "quantity": qty, "unit": unit, "unit_price": each, "line_total": qty * each}]},
            })
    return out


# question, kind, the names that fit it, the date of the one right nota (None: there is none)
QUESTIONS = [
    ("kapan terakhir beli susu uht", "time", ["Susu UHT", "Susu UHT Diamond"], date(2026, 12, 20)),
    ("kapan beli telur ayam", "time", ["Telur Ayam"], date(2026, 12, 25)),
    ("terakhir kali beli gelas plastik di mana", "time", ["Gelas Plastik"], date(2026, 12, 12)),
    ("nota gula pasir yang paling baru", "time", ["Gula Pasir"], date(2026, 12, 22)),
    ("nota terbaru teh hijau", "time", ["Teh Hijau"], date(2026, 12, 1)),
    ("when did i last buy eggs", "time", ["Telur Ayam"], date(2026, 12, 25)),
    ("latest receipt for gula aren", "time", ["Gula Aren"], date(2026, 12, 18)),
    ("harga terakhir gula aren berapa", "price", ["Gula Aren"], date(2026, 12, 18)),
    ("beli biji kopi robusta terakhir harganya brp", "price", ["Biji Kopi Robusta"], date(2026, 12, 21)),
    ("gula aren paling murah kapan", "price", ["Gula Aren"], date(2026, 11, 6)),
    ("telur ayam termahal", "price", ["Telur Ayam"], date(2026, 10, 14)),
    ("kapan terakhir beli gula bukan gula aren", "not", ["Gula Pasir"], date(2026, 12, 22)),
    ("terakhir beli teh selain teh hitam", "not", ["Teh Hijau"], date(2026, 12, 1)),
    ("kapan terakhir beli susu uht tanpa merek diamond", "not", ["Susu UHT"], date(2026, 12, 20)),
    ("kapan trakhir beli susu uth", "typo", ["Susu UHT", "Susu UHT Diamond"], date(2026, 12, 20)),
    ("kpn terakhir beli gla aren", "typo", ["Gula Aren"], date(2026, 12, 18)),
    ("terakhir beli glas plastk", "typo", ["Gelas Plastik"], date(2026, 12, 12)),
    ("kapan terakhir beli kopi arabika", "typo", ["Biji Kopi Arabica Gayo"], date(2026, 12, 15)),
    ("kapan terakhir beli monin", "brand", ["Sirup Monin Vanilla"], date(2026, 11, 28)),
    ("terakhir beli keju kraft kapan", "brand", ["Keju Kraft Cheddar"], date(2026, 12, 5)),
    ("kapan terakhir beli susu diamond", "brand", ["Susu UHT Diamond"], date(2026, 12, 10)),
    ("kapan terakhir belanja di roast supply", "brand", ["Biji Kopi Arabica Gayo", "Biji Kopi Robusta"], date(2026, 12, 21)),
    ("kapan terakhir beli oatly", "none", [], None),
    ("kapan terakhir beli gula batu", "none", [], None),
]


def _hash_vector(word: str) -> list[float]:
    raw = b"".join(hashlib.sha256(f"{word}:{i}".encode()).digest() for i in range(DIM // 32))
    return [b / 127.5 - 1 for b in raw]


def _unit(v: list[float]) -> list[float]:
    n = math.sqrt(sum(x * x for x in v)) or 1.0
    return [x / n for x in v]


_BASE = _unit(_hash_vector("nota"))


def fake_embed(text: str, nearer: float = 0.0) -> list[float]:
    words = re.findall(r"[a-z]+", text.lower())
    own = _unit([sum(col) for col in zip(*(_hash_vector(w) for w in words))]) if words else _BASE
    weight = 0.62 - nearer
    return [a + weight * b for a, b in zip(_BASE, own)]


def nota_vector(nota: dict, newest: date) -> list[float]:
    """Older notas a little nearer to every question: what the meaning search sees is not the date."""
    item = nota["parsed_data"]["items"][0]["name"]
    return fake_embed(f"{item} {nota['supplier']}", nearer=min((newest - nota["day"]).days, 200) * 0.0005)


def fits(names: list[str], answer: date | None, kind: str, question: str, text: str) -> bool:
    """What a perfect judge says about one nota text."""
    named = any(re.search(rf"\b{re.escape(n)}(?: Rp|$)", text, re.M) for n in names)
    cheapest_or_dearest = "murah" in question or "mahal" in question
    return named and (not cheapest_or_dearest or f"tanggal {answer}" in text)


async def score(search: Callable[[str], Awaitable[list]], use_judge: Callable) -> dict[str, dict[str, str]]:
    """{judge: {question: date named first, or '-'}} for `search`; `use_judge` installs a stand-in judge."""
    out: dict[str, dict[str, str]] = {}
    for judge in ("perfect", "refusing"):
        out[judge] = {}
        for question, kind, names, answer in QUESTIONS:
            async def verdicts(_query, texts, _q=question, _k=kind, _n=names, _a=answer):
                return [judge == "perfect" and fits(_n, _a, _k, _q, t) for t in texts]  # noqa: B023
            use_judge(verdicts)
            docs = await search(question)
            out[judge][question] = docs[0].metadata["occurred_at"][:10] if docs else "-"
    return out


def right(answers: dict[str, str]) -> list[str]:
    return [q for q, _k, _n, a in QUESTIONS if answers[q] == (str(a) if a else "-")]
