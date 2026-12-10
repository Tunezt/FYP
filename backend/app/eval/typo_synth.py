"""rag-fix-4 - synthetic typo generator for receipt name matching (no API calls).

    cd backend && ./.venv/Scripts/python.exe -m app.eval.typo_synth [--sweep]

Builds receipts from the demo cafe's seeded receipts (app.seed_data) and the ten RAG
benchmark receipts (receipt names only, never question text), misspells every
item and supplier word the way owners type on WhatsApp, and measures the name matcher
(`app.services.receipt_typos`):

  found          a misspelt word brings back a receipt that really has the word
  false (other)  a real word that is in no receipt (another product or supplier)
                 brings back any receipt
  false (chat)   an everyday chat word (greeting, time word, slang) brings back any receipt
  false (far)    a seeded word with 3 random edits brings back any receipt
  false (noise)  a random letter string brings back any receipt

The thresholds in receipt_typos were picked with `--sweep` on this set only, never on
a scored held-out set. A candidate is never an answer by itself: the judge still checks
it, so "false" here is extra work for the judge, not a wrong reply.
"""
from __future__ import annotations

import argparse
import random
from collections import defaultdict
from contextlib import contextmanager

from app.services import receipt_typos as rt
from app.services.rag import NAME_SKIP_WORDS as SKIP

_NEIGHBOURS = {k: "".join(sorted(v)) for k, v in rt.NEIGHBOURS.items()}

# Real words that are in no seeded receipt: other products and supplier-style names a
# cafe owner could ask about. Checked to share no word with any scored question set.
OTHER_WORDS = (
    "cabai garam kecap coklat vanili keripik tisu sabun kentang sosis nugget madu kacang jahe "
    "lemon alpukat stroberi semangka nanas kelapa santan agar boba tapioka kardus kantong "
    "lakban detergen lilin korek mangga sirsak bihun tahu tempe udang cumi sambal saus "
    "mayones selai meses oatmeal yogurt soda karet sendok garpu piring mangkok serbet galon "
    "tissue mitra cahaya berkah mandiri anugrah lestari bintang timur sejahtera harapan mulia utama"
).split()

# Everyday chat words that are not names (greetings, time words, verbs, slang): the
# question parser keeps some of them, so they must not pull in receipts by themselves.
CHAT_WORDS = (
    "kak mas mbak bro bos min gan sis cariin nyari liat lihatin kirimin minta mau pengen pingin "
    "tuh kok yuk kemaren minggu tahun hari pagi siang sore malam tadi barusan baru lama lalu "
    "terus trus juga semua semuanya banyak dikit murah mahal foto gambar file kertas tulisan "
    "tagihan transfer cash tunai lunas utang hutang kasih tau tahu ingat inget lupa kami cafe "
    "kafe warung dapur stok bahan distributor agen sales kurir antar datang dateng nyampe sampai "
    "senin selasa rabu kamis jumat sabtu lusa"
).split()


def seeded_receipts() -> dict[str, list[str]]:
    """Each seeded receipt as its supplier + item names (what the receipts table holds)."""
    from app.seed_data import NOTAS, RECEIPTS, STAGED_RECEIPT

    out: dict[str, list[str]] = {}
    for key, supplier, _d, _h, lines, _style in NOTAS:
        out[key] = [supplier, *(n for n, *_ in lines)]
    for i, (supplier, _days, _h, _po, lines) in enumerate(RECEIPTS):
        out[f"goods-{i}"] = [supplier, *(n for n, *_ in lines)]
    out["staged"] = [STAGED_RECEIPT["supplier"], *(it["name"] for it in STAGED_RECEIPT["items"])]
    return out


def benchmark_receipts() -> dict[str, list[str]]:
    """The ten benchmark receipts the RAG eval inserts (receipts only, no question text)."""
    from app.eval.questions import RAG_RECEIPTS

    return {f"bench-{r.key}": [r.supplier, *(n for n, *_ in r.items)] for r in RAG_RECEIPTS}


# -- typo operations: each takes a word and a Random, returns a misspelling or None --------

def _pos(word: str, rnd: random.Random, start: int = 1) -> int | None:
    return rnd.randrange(start, len(word)) if len(word) > start else None


def drop_vowel(w, rnd):
    idx = [i for i, c in enumerate(w) if i > 0 and c in rt.VOWELS]
    if not idx:
        return None
    i = rnd.choice(idx)
    return w[:i] + w[i + 1:]


def drop_all_vowels(w, rnd):
    return rt.skeleton(w)


def swap(w, rnd):
    i = _pos(w[:-1], rnd, 0)
    if i is None:
        return None
    return w[:i] + w[i + 1] + w[i] + w[i + 2:]


def double(w, rnd):
    i = rnd.randrange(len(w))
    return w[:i] + w[i] + w[i:]


def replace_letter(w, rnd):
    i = _pos(w, rnd)
    if i is None:
        return None
    return w[:i] + rnd.choice(_NEIGHBOURS.get(w[i], "a")) + w[i + 1:]


def replace_first(w, rnd):
    return rnd.choice(_NEIGHBOURS.get(w[0], "a")) + w[1:]


def drop_letter(w, rnd):
    i = _pos(w, rnd)
    return None if i is None else w[:i] + w[i + 1:]


def insert_letter(w, rnd):
    i = _pos(w, rnd)
    if i is None:
        return None
    return w[:i] + rnd.choice(_NEIGHBOURS.get(w[i], "a")) + w[i:]


def two_slips(w, rnd):
    ops = [drop_vowel, swap, double, replace_letter, drop_letter, insert_letter]
    first = rnd.choice(ops)(w, rnd)
    return rnd.choice(ops)(first, rnd) if first else None


OPS = {
    "drop a vowel": drop_vowel,
    "drop all vowels": drop_all_vowels,
    "swap two letters": swap,
    "double a letter": double,
    "wrong letter": replace_letter,
    "drop a letter": drop_letter,
    "extra letter": insert_letter,
    "wrong first letter": replace_first,
    "two slips (8+ letters)": two_slips,
}


def far_mutation(w: str, rnd: random.Random) -> str:
    for op in (replace_letter, insert_letter, replace_letter):
        w = op(w, rnd) or w
    return w


def build_cases(seed: int = 7, per_op: int = 3):
    """(typo cases, near-miss cases). A typo case is (op, typo, original word, receipt keys
    holding it); a near-miss case is (kind, word)."""
    rnd = random.Random(seed)
    receipts = {**seeded_receipts(), **benchmark_receipts()}
    vocabs = {k: rt.NameVocab.from_names(v, SKIP) for k, v in receipts.items()}
    holders: dict[str, set[str]] = defaultdict(set)
    phrases: set[str] = set()
    for k, names in receipts.items():
        for n in names:
            ws = [w for w in rt.words_of(n) if w not in SKIP]
            for w in ws:
                holders[w].add(k)
            if len(ws) >= 2:
                phrases.add(" ".join(ws))
    known = set().union(*(v.words for v in vocabs.values()))
    typos = []
    for word in sorted(holders):
        if len(word) < rt.MIN_FUZZY_VOCAB_LEN:
            continue
        for op_name, op in OPS.items():
            if op_name.startswith("two slips") and len(word) < rt.LONG_WORD:
                continue
            seen: set[str] = set()
            for _ in range(per_op * 4):
                t = op(word, rnd)
                if not t or t == word or t in known or len(t) < rt.MIN_QUERY_LEN or t in seen:
                    continue
                seen.add(t)
                typos.append((op_name, t, word, holders[word]))
                if len(seen) >= per_op:
                    break
    for phrase in sorted(phrases):  # names typed with no space
        a, b = phrase.split(" ")[:2]
        typos.append(("no space", a + b, phrase, holders[a] & holders[b]))
    near = [("other real word", w) for w in OTHER_WORDS if w not in known]
    near += [("chat word", w) for w in CHAT_WORDS if w not in known and w not in SKIP]
    for word in sorted(holders):
        if len(word) >= 5:
            for _ in range(6):
                m = far_mutation(word, rnd)
                if rt.osa_distance(m, word) >= 3:
                    near.append(("seeded word, 3 edits", m))
    for _ in range(60):
        n = rnd.randint(4, 9)
        near.append(("random letters", "".join(rnd.choice("abcdefghijklmnopqrstuvwxyz") for _ in range(n))))
    return typos, near, vocabs


def measure(typos, near, vocabs) -> dict:
    found = defaultdict(lambda: [0, 0])
    for op_name, t, _w, keys in typos:
        best = set(rt.best_matches(rt.match_receipts([t], vocabs)))
        found[op_name][1] += 1
        if best & keys:
            found[op_name][0] += 1
    false = defaultdict(lambda: [0, 0, []])
    for kind, w in near:
        hit = rt.best_matches(rt.match_receipts([w], vocabs))
        false[kind][1] += 1
        if hit:
            false[kind][0] += 1
            false[kind][2].append(w)
    return {"found": dict(found), "false": dict(false)}


def report(m: dict) -> str:
    out = ["| typo kind | found | rate |", "|---|---|---|"]
    tf = tt = 0
    for k, (f, t) in m["found"].items():
        out.append(f"| {k} | {f} / {t} | {f / t:.0%} |")
        tf, tt = tf + f, tt + t
    out.append(f"| **all typos** | **{tf} / {tt}** | **{tf / tt:.0%}** |")
    out += ["", "| near-miss kind | brings back a receipt | rate | examples |", "|---|---|---|---|"]
    for k, (f, t, ex) in m["false"].items():
        out.append(f"| {k} | {f} / {t} | {f / t:.0%} | {', '.join(ex[:6])} |")
    return "\n".join(out)


@contextmanager
def _settings(**kw):
    old = {k: getattr(rt, k) for k in kw}
    for k, v in kw.items():
        setattr(rt, k, v)
    try:
        yield
    finally:
        for k, v in old.items():
            setattr(rt, k, v)


def sweep(typos, near, vocabs) -> str:
    out = ["| LONG_WORD | MIN_SKELETON_COVER | MIN_FUZZY_VOCAB_LEN | found | false other | false far | false noise |",
           "|---|---|---|---|---|---|---|"]
    for long_word in (6, 7, 8, 10):
        for cover in (0.5, 0.75, 1.0):
            for vmin in (4, 5):
                with _settings(LONG_WORD=long_word, MIN_SKELETON_COVER=cover, MIN_FUZZY_VOCAB_LEN=vmin):
                    m = measure(typos, near, vocabs)
                f = sum(a for a, _ in m["found"].values()) / sum(b for _, b in m["found"].values())
                rate = lambda k: m["false"][k][0] / m["false"][k][1] if k in m["false"] else 0.0  # noqa: E731
                out.append(f"| {long_word} | {cover} | {vmin} | {f:.0%} | {rate('other real word'):.0%} | "
                           f"{rate('seeded word, 3 edits'):.0%} | {rate('random letters'):.0%} |")
    return "\n".join(out)


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("--sweep", action="store_true")
    ap.add_argument("--seed", type=int, default=7)
    args = ap.parse_args()
    typos, near, vocabs = build_cases(seed=args.seed)
    print(f"{len(vocabs)} seeded receipts, {len(typos)} typo cases, {len(near)} near-miss cases (seed {args.seed})\n")
    if args.sweep:
        print(sweep(typos, near, vocabs) + "\n")
    print(report(measure(typos, near, vocabs)))


if __name__ == "__main__":
    main()
