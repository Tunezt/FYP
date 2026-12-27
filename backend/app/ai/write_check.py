"""Before a chat message changes stock or the books: did the owner really say that?

A model picks the function and its numbers. For an answer a wrong pick is a wrong
answer; for `correct_stock` and `record_expense` it is a wrong row in the books. So
the number has to stand in the owner's own words (this message, or the ones it
follows up), and a question never writes."""
import re
from decimal import Decimal
from itertools import combinations

_TIMES = {"rb": 1000, "ribu": 1000, "k": 1000, "jt": 1_000_000, "juta": 1_000_000, "lusin": 12, "dozen": 12, "kodi": 20}
_NUMBER = re.compile(r"(\d+(?:[.,]\d+)*)\s*(?:(rb|ribu|k|jt|juta|lusin|dozen|kodi)\b)?(?![a-z]*\d)", re.I)
_WORDS = re.compile(
    r"\b(?:nol|kosong|habis|abis|setengah|se(?:puluh|belas|ratus|ribu|juta|lusin)|satu|dua|tiga|empat|lima|enam|tujuh"
    r"|delapan|lapan|sembilan|zero|empty|gone|half|one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve"
    r"|twenty|thirty|forty|fifty|hundred|thousand)\b", re.I)
_ASKS = re.compile(r"\?|^\s*(?:berapa|brp|apa(?:kah)?|kapan|kenapa|how|what|when|why|is|are|do|does|did)\b", re.I)


def _readings(raw: str, times: int) -> set[Decimal]:
    """12.500 is 12500 on a nota and 12,5 may be typed 12.5: every sensible reading counts."""
    out = set()
    if re.fullmatch(r"\d{1,3}(?:[.,]\d{3})+", raw):
        out.add(Decimal(re.sub(r"[.,]", "", raw)))
    if raw.count(".") + raw.count(",") <= 1:
        out.add(Decimal(raw.replace(",", ".")))
    return {v * times for v in out}


def said_it(number, texts: list[str]) -> bool:
    try:
        want = Decimal(str(number))
    except ArithmeticError:
        return False
    for text in texts:
        found = [_readings(m[1], _TIMES.get((m[2] or "").lower(), 1)) for m in _NUMBER.finditer(text)]
        if any(want in r for r in found):
            return True
        # "2 tabung 88rb" is 176rb, "sayur 15rb sama tempe 10rb" is 25rb.
        for a, b in combinations(found, 2):
            if any(want in (x * y, x + y) for x in a for y in b):
                return True
        if found and want == sum(max(r) for r in found):
            return True
        if not found and _WORDS.search(text):
            return True  # written in words: the model reads those, we only know a number was said
    return False


def asks(text: str) -> bool:
    return bool(_ASKS.search(text))


def each_said(numbers: list, text: str) -> bool:
    """Several changes in one message: every one has a figure of its own. No adding up here,
    or "gas 88rb, telur 50rb" could be booked a third time as 138rb."""
    left = [_readings(m[1], _TIMES.get((m[2] or "").lower(), 1)) for m in _NUMBER.finditer(text)]
    for number in numbers:
        try:
            want = Decimal(str(number))
        except ArithmeticError:
            return False
        mine = next((r for r in left if want in r), None)
        if mine is None:
            return False
        left.remove(mine)
    return True
