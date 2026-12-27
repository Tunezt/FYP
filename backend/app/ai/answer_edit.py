"""An answer to a part of the open question: "yang telur jangan", "gula aren 6 kg", "2 jangan".

No model reads these. A message is taken as such an answer only when every word of it is known and
it can mean one line only; the list is then shown again, so nothing here ever writes to the books.
When it is about the list but not certainly about one line, the caller asks which."""
import re
from dataclasses import dataclass, field
from decimal import Decimal

from app.ai.write_check import _NO, _NO_PAIRS, _plain, asks, figures, in_unit, segments, words_of

_PLACE = {"pertama": 0, "first": 0, "kedua": 1, "second": 1, "ketiga": 2, "third": 2, "keempat": 3, "kelima": 4, "terakhir": -1, "last": -1}
_POINTS = {"yang", "yg", "itu", "ini", "that", "this", "one"}
_ONLY = {"aja", "saja", "doang", "cuma", "hanya", "only", "just"}
_EXCEPT = {"kecuali", "except", "skip", "tolak", "no", "not", "without", "tanpa"}
_POLITE = _POINTS | _ONLY | set("""ya yah yaa iya yes ok oke okay benar betul bener dong deh kak bos min eh oh tapi tp but nomor no nmr nomer number
    sisanya lainnya lain the rest semua semuanya all stok stock stoknya pengeluaran expense nota tadi barusan dulu catat dicatat disimpan
    harusnya seharusnya mestinya maksudku maksudnya salah bukan should be i mean please tolong""".split())
_NOT_A_NAME = {"beli", "bayar", "buat", "untuk", "nota", "dan", "sama"}


@dataclass
class Edit:
    drop: set = field(default_factory=set)      # places in the list
    amounts: dict = field(default_factory=dict)  # place -> its new amount, in the unit of that line
    unsure: bool = False                        # about the list, but not certainly about one line


def _names(change: dict) -> set[str]:
    name = change["item"] if change["type"] == "stock" else change.get("description") or ""
    return {w for w in words_of(name) if len(w) > 1 and not w[0].isdigit()} - _NOT_A_NAME


def read_edit(text: str, changes: list[dict], *, plain_answer: bool, just_asked: bool) -> Edit | None:
    """None: this message is not about a part of the list. `plain_answer`: the whole message is a yes
    or a no by itself. `just_asked`: nothing else was said since the question."""
    if asks(text):
        return None
    for c in changes:                           # "cup plastik 16oz": the 16 is no figure
        if c["type"] == "stock":
            text = re.sub(re.escape(c["item"]), " ".join(sorted(_names(c))), text, flags=re.I)
    edit = Edit()
    parts = [_read_part(part, changes, edit, just_asked) for part in segments(_plain(text))]
    if plain_answer and not edit.drop and not edit.amounts:      # "batal" is about all of them; "yang itu jangan" is not
        words = set(words_of(text))
        return Edit(unsure=True) if len(changes) > 1 and words & {"yang", "yg"} and not words & {"semua", "semuanya", "all"} else None
    if None in parts:
        return Edit(unsure=True) if True in parts else None
    if edit.unsure or edit.drop & set(edit.amounts):
        return Edit(unsure=True)
    return edit if edit.drop or edit.amounts else None


def _read_part(part: str, changes: list[dict], edit: Edit, just_asked: bool) -> bool | None:
    """Puts what this part says into `edit`. True: it is about the list. False: it says nothing
    ("ya"). None: it is about something else."""
    no = bool(_NO_PAIRS.search(part))
    words = words_of(_NO_PAIRS.sub(" ", part))
    every = set().union(*map(_names, changes))
    words = [w[:-3] if w.endswith("nya") and w[:-3] in every else w for w in words]
    no = no or bool(set(words) & (_NO | _EXCEPT) - {"no"}) or words[-1:] == ["no"]
    figs = figures(words)

    # which line
    said = [len(_names(c) & set(words)) for c in changes]
    most = max(said)
    lines = {i for i, n in enumerate(said) if n == most} if most else set()
    places = {_PLACE[w] % len(changes) for w in words if w in _PLACE and _PLACE[w] < len(changes)}
    number = next((f for f in figs if not f.unit and not f.big and (
        f.at and words[f.at - 1] in ("yang", "yg", "nomor", "nomer", "no", "nmr", "number") or f.at == 0 and (no or len(figs) > 1))), None)
    if number is not None and not lines:
        figs.remove(number)
        n = min(number.values)
        if n not in range(1, len(changes) + 1):
            edit.unsure = True
            return True
        places.add(int(n) - 1)
    lines = lines or places
    by_amount = {i for i, c in enumerate(changes) if c["type"] == "expense" and any(f.big and Decimal(c["amount"]) in f.values for f in figs)}
    if no and not lines and by_amount:
        lines = by_amount

    rest = [w for i, w in enumerate(words) if not any(f.at <= i <= f.end for f in (*figs, *([number] if number else [])))]
    strange = set(rest) - _POLITE - _NO - _EXCEPT - set(_PLACE) - every
    if not no and not figs:
        if not lines:
            return None if strange else False
        if strange or not set(words) & (_ONLY | _POINTS):
            return None                         # "gula aren", "gula aren nambah": not an answer to the list
        edit.unsure = True                      # "yang gula aren aja": and the others?
        return True
    if strange:
        if no and lines:
            edit.unsure = True
            return True
        return None
    if not lines:
        if not just_asked:
            return None                         # "9 kg" answers what was said after the question
        if len(changes) > 1:
            edit.unsure = True
            return True
        lines = {0}
    if len(lines) != 1:
        edit.unsure = True
        return True
    line = next(iter(lines))
    change = changes[line]

    # what about it
    figs = [f for f in figs if not (f.at and words[f.at - 1] == "bukan")]           # "6 kg bukan 5 kg"
    if no:
        if any(Decimal(change["amount"]) not in f.values or f.at and words[f.at - 1] in _NO for f in figs):
            edit.unsure = True                  # "telur jangan 2 kg": how much then?
        edit.drop.add(line)
        return True
    if len(figs) != 1:
        edit.unsure = True
        return True
    fig, unit = figs[0], change.get("unit", "")
    if change["type"] == "expense":
        amounts = {v for v in fig.values if v >= 500} if not fig.unit or fig.big else set()
    else:
        amounts = set() if fig.big else {in_unit(v, fig.unit, unit) for v in fig.values} - {None}
    if len(amounts) != 1 or line in edit.amounts:
        edit.unsure = True
        return True
    edit.amounts[line] = next(iter(amounts))
    return True
