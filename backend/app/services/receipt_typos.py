"""Typo-tolerant name matching for receipt search (rag-fix-4).

Owners type item and supplier names fast on WhatsApp: vowels dropped, letters swapped,
doubled or replaced, words run together. The meaning search alone misses a short,
misspelt question when its distance lands past the cut-off. This module finds the
receipts whose own item/supplier words are a plausible misspelling of a question word.

The vocabulary is whatever is in the business's receipts at query time, never a list
written here. A typo candidate is only a candidate: `rag.verify` still sends it to the
judge, so a word close to nothing real returns nothing and a word that merely looks
like a real name is still checked against the whole question.

Thresholds were picked on the synthetic typo generator `app.eval.typo_synth` (drop,
swap, double, replace letters over seeded names) and its near-miss set, never on a
scored held-out set. Results: docs/evaluation.md "Typo tolerance (rag-fix-4)".
"""
from __future__ import annotations

import re
import unicodedata
from dataclasses import dataclass

VOWELS = frozenset("aeiou")
MIN_QUERY_LEN = 3      # shorter words ("es", "uk") carry too little to guess from
MIN_FUZZY_VOCAB_LEN = 4  # 3-letter names (teh, tea) only match exactly
LONG_WORD = 8          # from this length two slips are allowed, below it one
SHORT_WORD = 5         # below this length only swap / extra letter / neighbour key count
MIN_SKELETON_COVER = 0.75  # an abbreviation keeps at least 3/4 of the name's consonants


def fold(text: str) -> str:
    return unicodedata.normalize("NFKD", text).encode("ascii", "ignore").decode().lower()


def words_of(text: str) -> list[str]:
    return re.findall(r"[a-z]+", fold(text))


def squeeze(word: str) -> str:
    """Collapse doubled letters: 'kopii' -> 'kopi', 'mentegaa' -> 'mentega'."""
    return re.sub(r"(.)\1+", r"\1", word)


def skeleton(word: str) -> str:
    """First letter plus every later consonant: what is left when vowels are dropped."""
    return word[:1] + "".join(c for c in word[1:] if c not in VOWELS)


def _is_subsequence(short: str, long: str) -> bool:
    it = iter(long)
    return all(c in it for c in short)


def osa_distance(a: str, b: str) -> int:
    """Edit distance with adjacent swaps counted as one edit (optimal string alignment)."""
    prev2: list[int] = []
    prev = list(range(len(b) + 1))
    for i in range(1, len(a) + 1):
        cur = [i] + [0] * len(b)
        for j in range(1, len(b) + 1):
            cost = 0 if a[i - 1] == b[j - 1] else 1
            cur[j] = min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + cost)
            if i > 1 and j > 1 and a[i - 1] == b[j - 2] and a[i - 2] == b[j - 1]:
                cur[j] = min(cur[j], prev2[j - 2] + 1)
        prev2, prev = prev, cur
    return prev[len(b)]


KEYBOARD_ROWS = ("qwertyuiop", "asdfghjkl", "zxcvbnm")


def _keyboard_neighbours() -> dict[str, frozenset[str]]:
    out: dict[str, frozenset[str]] = {}
    for r, row in enumerate(KEYBOARD_ROWS):
        for c, ch in enumerate(row):
            near = {row[i] for i in (c - 1, c + 1) if 0 <= i < len(row)}
            for rr in (r - 1, r + 1):
                if 0 <= rr < len(KEYBOARD_ROWS):
                    near |= {KEYBOARD_ROWS[rr][i] for i in (c - 1, c, c + 1) if 0 <= i < len(KEYBOARD_ROWS[rr])}
            out[ch] = frozenset(near)
    return out


NEIGHBOURS = _keyboard_neighbours()


def _vowels_dropped(a: str, b: str) -> bool:
    """`a` is `b` written short: same first letter, letters in order, and either every
    consonant kept (only vowels dropped) or the same last letter with most consonants kept."""
    if a[0] != b[0] or len(a) >= len(b) or not _is_subsequence(a, b):
        return False
    sk_a, sk_b = squeeze(skeleton(a)), squeeze(skeleton(b))
    if len(sk_a) < 2:
        return False
    if sk_a == sk_b:
        return True
    return a[-1] == b[-1] and len(sk_a) / len(sk_b) >= MIN_SKELETON_COVER


def typo_score(q: str, v: str) -> float:
    """How plausibly question word `q` is the owner's spelling of receipt word `v`.
    1.0 = same word; 0 = not a typo of it. Ranks matches; any score > 0 is a candidate."""
    if q == v:
        return 1.0
    if len(q) < MIN_QUERY_LEN or len(v) < MIN_FUZZY_VOCAB_LEN:
        return 0.0
    a, b = squeeze(q), squeeze(v)
    if a == b:
        return 0.95  # doubled or missing double letter
    if _vowels_dropped(a, b) or _vowels_dropped(q, v):
        return 0.9
    allowed = 2 if len(v) >= LONG_WORD else 1
    if abs(len(q) - len(v)) > allowed and abs(len(a) - len(b)) > allowed:
        return 0.0  # the distance is at least the length gap: skip computing it
    # The first letter is the one people rarely get wrong: a slip there counts only as a
    # swap of the first two letters, or a neighbouring key on a word of 5+ letters.
    if q[0] != v[0]:
        swapped = len(q) > 1 and q[:2] == v[1::-1]
        fat_finger = len(v) >= 5 and q[1:] == v[1:] and q[0] in NEIGHBOURS.get(v[0], ())
        if not (swapped or fat_finger):
            return 0.0
    d = min(osa_distance(q, v), osa_distance(a, b))
    if d > allowed:
        return 0.0
    if len(v) < SHORT_WORD and not _plausible_short_slip(q, v):
        return 0.0
    return 0.85 if d == 1 else 0.75


def _plausible_short_slip(q: str, v: str) -> bool:
    """On a 4-letter name one edit often lands on another real word (a dropped or
    changed consonant: a different product or name), so only the slips a thumb really
    makes count there: two letters swapped, one extra letter inside the word, a dropped
    vowel, a neighbouring key."""
    if len(q) == len(v) + 1:  # extra letter inside the word; one added at the end is
        return q[-1] == v[-1]  # usually a suffix or another word (gula/gulai, susu/susun)
    if len(q) == len(v) - 1:  # one letter dropped: only a vowel ("sus" is susu, "mau" is not maju)
        i = next((i for i in range(len(q)) if q[i] != v[i]), len(q))
        return v[i] in VOWELS and q[i:] == v[i + 1:]
    if len(q) != len(v):
        return False
    diff = [i for i in range(len(v)) if q[i] != v[i]]
    if len(diff) == 2 and diff[1] == diff[0] + 1 and q[diff[0]] == v[diff[1]] and q[diff[1]] == v[diff[0]]:
        return True  # swap
    return len(diff) == 1 and q[diff[0]] in NEIGHBOURS.get(v[diff[0]], ())


@dataclass(frozen=True)
class NameVocab:
    """Words (and run-together word pairs) of one receipt's supplier and item names."""
    words: frozenset[str]

    @classmethod
    def from_names(cls, names: list[str], skip: frozenset[str] = frozenset()) -> NameVocab:
        """`skip`: generic words (toko, pt, cv) that name no particular supplier or item."""
        out: set[str] = set()
        for name in names:
            ws = [w for w in words_of(name) if w not in skip]
            out.update(ws)
            out.update(x + y for x, y in zip(ws, ws[1:]))  # "susu uht" typed as one word
            if len(ws) > 2:
                out.add("".join(ws))
        return cls(frozenset(out))


def match_receipts(
    content_words: list[str],
    vocabs: dict[object, NameVocab],
) -> dict[object, tuple[int, float]]:
    """For each receipt key whose names match at least one question term (exactly or as a
    typo), return (terms matched, summed score). Terms are the question words plus each
    adjacent pair joined (a name split by a stray space).

    A term that is itself a word in some receipt is taken as typed: it only matches
    exactly, never as a typo of another name (kopi never becomes kopia)."""
    terms = [w for w in content_words if len(w) >= MIN_QUERY_LEN]
    terms += [x + y for x, y in zip(content_words, content_words[1:])]
    if not terms or not vocabs:
        return {}
    known = set().union(*(v.words for v in vocabs.values()))
    # Receipts share most of their words (same suppliers, same items): score each distinct
    # receipt word once per term, keep only the words that are a typo of it.
    near = {t: {} if t in known else {v: s for v in known if (s := typo_score(t, v)) > 0} for t in terms}
    hits: dict[object, tuple[int, float]] = {}
    for key, vocab in vocabs.items():
        n, total = 0, 0.0
        for t in terms:
            s = 1.0 if t in vocab.words else max((near[t][v] for v in vocab.words & near[t].keys()), default=0.0)
            if s > 0:
                n, total = n + 1, total + s
        if n:
            hits[key] = (n, total)
    return hits


def best_matches(hits: dict[object, tuple[int, float]]) -> list[object]:
    """Keys with the most terms matched, best score first: a half-right name never
    outranks a whole-name match."""
    if not hits:
        return []
    top = max(n for n, _ in hits.values())
    return sorted((k for k, (n, _) in hits.items() if n == top), key=lambda k: -hits[k][1])
