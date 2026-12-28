"""An answer to a part of the open question: "yang telur jangan", "telur jadi 60rb", "1 dan 3 jangan".

No model reads these. A message is taken as such an answer only when every word of it is known and
it can mean one thing only; the list is then shown again, so nothing here ever writes to the books.
When it is about the list but not certainly about one line, the caller asks which. A no to something
that is not on the list touches nothing."""
import re
from dataclasses import dataclass, field
from decimal import Decimal

from app.ai.write_check import _FIX, _NO, _NO_PAIRS, _QUESTION, _QUESTION_START, _plain, asks, figures, in_unit, words_of

_PLACE = {"pertama": 0, "first": 0, "kedua": 1, "second": 1, "ketiga": 2, "third": 2, "keempat": 3, "kelima": 4, "terakhir": -1, "last": -1}
_POINTS = {"yang", "yg", "itu", "ini", "that", "this", "one"}
_ONLY = {"aja", "saja", "doang", "cuma", "hanya", "only", "just"}
_EXCEPT = {"kecuali", "except", "selain", "skip", "tolak", "coret", "buang", "lewati", "lewatin", "no", "not", "without", "tanpa", "drop", "off", "x"}
_YES = {"ya", "yah", "yaa", "iya", "yes", "ok", "oke", "okay"}
_NUMBER = {"nomor", "no", "nmr", "nomer", "number", "baris", "line"}
_BECOMES = {"jadi", "jd", "jdi"}
_POLITE = _POINTS | _ONLY | _YES | _NUMBER | _BECOMES | _FIX | set("""benar betul bener betulnya dong deh deng kak bos min eh oh tapi tp but
    sisanya lainnya lain the rest semua semuanya all stok stock stoknya pengeluaran expense nota tadi barusan dulu catat dicatat disimpan
    be i please tolong ke to is it its make nya harga harganya nominal nominalnya angka angkanya jumlah jumlahnya price rp
    di masukin masukkan dimasukin dimasukkan tulis ditulis simpan everything take dengan dgn with""".split())
_NOT_A_NAME = {"beli", "bayar", "buat", "untuk", "nota", "dan", "sama"}
_BARE_NO = {"nggak", "ngga", "enggak", "engga", "tidak", "tdk", "ndak"}
_AND = re.compile(r"\b(?:sama|dan|and)\b|[&]")
_PARTS = re.compile(r"[;\n]|[,.](?!\d)|\b(?:terus|trus|lalu|plus|eh|tapi|tp|but)\b")
# The old figure of a line: "60rb bukan 55rb", "dari 55rb ke 60rb".
_WAS = re.compile(r"\b(?:bukan|bkn|not|dari|from|instead of)\s+(?=(?:rp\.?\s*)?\d)")
_NOT_BUT = re.compile(r"\b(bukan (?:rp\.?\s*)?\d[\d.,]*\s*[a-z]*)\s*,?\s*(?:tapi|tp|but|melainkan)\b")
_RIGHT = _FIX | {"benar", "betul", "bener", "betulnya", "correct"}


@dataclass
class Edit:
    drop: set = field(default_factory=set)      # places in the list
    amounts: dict = field(default_factory=dict)  # place -> its new amount, in the unit of that line
    totals: set = field(default_factory=set)    # places of which the new amount is what there is, not what came in
    unsure: bool = False                        # about the list, but not certainly about one line
    not_there: bool = False                     # a no to something that is not on the list
    named: int | None = None                    # the line the part before was about
    lost: bool = False                          # and that part held words that are not understood


def _names(change: dict) -> set[str]:
    name = change["item"] if change["type"] == "stock" else change.get("description") or ""
    return {w for w in words_of(name) if len(w) > 1 and not w[0].isdigit()} - _NOT_A_NAME


def read_edit(text: str, changes: list[dict], *, plain_answer: bool, just_asked: bool, off: list[str] = ()) -> Edit | None:
    """None: this message is not about a part of the list. `plain_answer`: the whole message is a yes
    or a no by itself. `just_asked`: nothing else was said since the question. `off`: what was taken
    off this list already."""
    every = set().union(*map(_names, changes))
    words = words_of(text)
    if len(words) > 1 and words[-1] in _BARE_NO and (set(words[:-1]) & every and not figures(words) or words[:-1] == [words[0]] and words[0].isdigit()) and not (set(words) & _QUESTION or words[0] in _QUESTION_START):
        text = " ".join([*words[:-1], "jangan"])                 # "telur nggak", "2 tidak"
    if asks(text):
        return None
    for c in changes:                           # "cup plastik 16oz": the 16 is no figure
        if c["type"] == "stock":
            text = re.sub(re.escape(c["item"]), " ".join(sorted(_names(c))), text, flags=re.I)
    text = _WAS.sub("bukan ", _plain(text.lower())).replace(",-", "")
    text = re.sub(r"\b(?:(?:yang|yg|nomor|no)\s+ke[- ]?|ke-)(\d{1,2})\b", r"nomor \1", text)          # "yang ke-2"
    text = re.sub(r"^\s*(\d{1,2})\s*(?:[.):]\s+|[=→–-]>?\s*(?=\d+\s*(?:rb|ribu|k|jt)\b))", r"\1 ", text)     # "2. 60rb", "2 = 60rb"
    text = re.sub(r"\b(\d{1,2}),\s+(?=\d{1,2}\b)", r"\1 ", _NOT_BUT.sub(r"\1", text))      # "1, 3 jangan"
    if plain_answer:
        said = set(words_of(text))
        if said & every and not said & (_NO | _EXCEPT - {"no"}):
            return Edit(unsure=True) if len(changes) > 1 else None              # "gas" is a yes, and it is on the list
        if said & {w for name in off for w in words_of(name)} - every:
            return Edit(not_there=True)
    edit = Edit()
    parts = []
    for part in filter(str.strip, _PARTS.split(text)):
        parts += [True] if _all_off(part, changes, edit) else [_read_part(p, changes, edit, just_asked) for p in filter(str.strip, _AND.split(part))]
    if plain_answer and not edit.drop and not edit.amounts:      # "batal" is about all of them; "yang itu jangan" is not
        words = set(words_of(text))
        return Edit(unsure=True) if len(changes) > 1 and words & {"yang", "yg"} and not words & {"semua", "semuanya", "all"} else None
    if edit.not_there and not edit.drop and not edit.amounts:
        return Edit(not_there=True)
    if edit.unsure or edit.not_there or edit.drop & set(edit.amounts):
        return Edit(unsure=True)
    if edit.lost:
        parts.append(None)
    if None in parts or edit.named is not None:
        return Edit(unsure=True) if True in parts or edit.named is not None and None not in parts and set(words_of(text)) & (_FIX | _YES) else None
    if not (edit.drop or edit.amounts):
        return Edit(unsure=True) if set(words_of(text)) & {"salah", "keliru", "wrong"} and False in parts else None
    return edit


def _is_no(words: list[str], text: str) -> bool:
    return bool(_NO_PAIRS.search(text) or set(words) & (_NO | _EXCEPT) - {"no"} or words[-1:] == ["no"]
                or len(words) > 1 and words[0] == "no" and not words[1][0].isdigit())


def _all_off(part: str, changes: list[dict], edit: Edit) -> bool:
    """"1 dan 3 jangan", "hapus 2", "telur dan susu jangan": one no to every line that is named."""
    said = words_of(re.sub(r"(?<=\d)\s*[,.&+]\s*(?=\d)", " ", part))
    if not _is_no(said, part):
        return False
    words = words_of(_NO_PAIRS.sub(" jangan ", " ".join(said)))
    at = [i for i, w in enumerate(words) if re.fullmatch(r"\d{1,2}", w)]
    if at and {w for i, w in enumerate(words) if i not in at} <= _POLITE | _NO | _EXCEPT | {"dan", "sama", "and"}:
        places = {int(words[i]) - 1 for i in at}
        if set(words[at[0]:at[-1]]) & (_YES | _NO | _EXCEPT) - {"no"} or not places <= set(range(len(changes))):
            edit.unsure = True                  # "1 ya 3 jangan", and a number that is not there
        else:
            edit.drop |= places
        return True
    several = [words_of(_NO_PAIRS.sub(" ", p)) for p in _AND.split(part) if p.strip()]
    while several and several[0] and several[0][0] in _YES:     # "ya semuanya kecuali telur dan lampu"
        several[0].pop(0)
    if len(several) < 2:
        return False
    lines = []
    for one in several:
        one = [w for w in one if w not in _NO | _EXCEPT]
        fits = _fitting(one, changes)
        if len(fits) != 1 or figures(one) or set(_bare(one, changes)) - _POLITE - _names(changes[min(fits)]) or set(one) & _YES:
            return False
        lines += fits
    edit.drop |= set(lines)
    return True


def _bare(words: list[str], changes: list[dict]) -> list[str]:
    every = set().union(*map(_names, changes))
    return [w[:-3] if w.endswith("nya") and w[:-3] in every else w for w in words]


def _fitting(words: list[str], changes: list[dict]) -> set[int]:
    said = [len(_names(c) & set(_bare(words, changes))) for c in changes]
    return {i for i, n in enumerate(said) if n == max(said)} if max(said) else set()


def _read_part(part: str, changes: list[dict], edit: Edit, just_asked: bool) -> bool | None:
    """Puts what this part says into `edit`. True: it is about the list. False: it says nothing
    ("ya"). None: it is about something else."""
    no = bool(_NO_PAIRS.search(part))
    words = _bare(words_of(_NO_PAIRS.sub(" ", part)), changes)
    every = set().union(*map(_names, changes))
    no = no or _is_no(words, "")
    figs = figures(words)

    # which line
    lines = _fitting(words, changes)
    places = {_PLACE[w] % len(changes) for w in words if w in _PLACE and _PLACE[w] < len(changes)}
    number = next((f for f in figs if not f.unit and not f.big and (
        f.at and words[f.at - 1] in ("yang", "yg", *_NUMBER) or (f.at == 0 or words[f.at - 1] in _FIX | {"make"}) and (no or len(figs) > 1 or set(words) & {"salah", "keliru", "wrong"}))), None)
    if number is not None and not lines:
        figs.remove(number)
        n = min(number.values)
        if n not in range(1, len(changes) + 1):
            edit.unsure = True
            return True
        places.add(int(n) - 1)
    lines = lines or places
    by_amount = {i: f for i, c in enumerate(changes) if c["type"] == "expense" for f in figs if f.big and Decimal(c["amount"]) in f.values}
    if not lines and len(by_amount) == 1 and (no or len(figs) == 2):
        lines = set(by_amount)                  # "yang 55rb jangan", "55rb jadi 60rb"
        figs = figs if no else [f for f in figs if f not in by_amount.values()]
    before, edit.named = edit.named, None
    if lines and before is not None and not lines & {before}:
        edit.unsure = True                      # "gas sama telur 60rb"
        return True
    if not lines and before is not None and figs and not no:
        if edit.lost and not set(words) & _RIGHT:
            return None
        lines, edit.lost = {before}, False      # "telur salah, harusnya 60rb", "telur kemahalan, yang bener 60rb"

    rest = [w for i, w in enumerate(words) if not any(f.at <= i <= f.end for f in (*figs, *by_amount.values(), *([number] if number else [])))]
    strange = set(rest) - _POLITE - _NO - _EXCEPT - set(_PLACE) - every
    if not no and not figs:
        if not lines:
            return None if strange else False
        if strange:
            if len(lines) != 1:
                return None
            edit.named, edit.lost = next(iter(lines)), True
            return False
        if len(lines) == 1 and not set(words) & (_ONLY | _POINTS):
            edit.named = next(iter(lines))      # "telur salah": what follows says how much; "gula aren" alone is no answer
            return False
        edit.unsure = True                      # "yang gula aren aja": and the others?
        return True
    if strange:
        if no and lines:
            edit.unsure = True
            return True
        if no and not figs and just_asked and len(strange) <= 3:
            edit.not_there = True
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
        was = Decimal(change["amount"])         # "telur 60": 60 ribu; "telur 2": two eggs?
        amounts = {v if v >= 500 else v * 1000 for v in fig.values if v >= 500 or v == int(v) and was / 10 <= v * 1000 <= was * 10} if not fig.unit or fig.big else set()
    else:
        amounts = set() if fig.big else {in_unit(v, fig.unit, unit) for v in fig.values} - {None}
        becomes = change["mode"] == "total" or bool(set(words) & _BECOMES)
        if becomes:
            edit.totals.add(line)
        elif Decimal(0) in amounts:
            amounts = set()                     # "gula aren 0 kg" to "+5 kg": nothing came in, or nothing is left?
    if len(amounts) != 1 or line in edit.amounts:
        edit.unsure = True
        return True
    edit.amounts[line] = next(iter(amounts))
    return True
