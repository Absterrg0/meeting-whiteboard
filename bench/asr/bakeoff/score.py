"""
Text normalisation and matching for the bake-off, shared by Part 1 (part1.py) and Part 2 (grade.py).

Three levels, from strict to loose:

  basic     lowercase, Unicode punctuation and symbols removed, Devanagari vowel signs kept
            (the repo benchmark's normalisation, bench/asr/run.py).
  translit  basic, then every Devanagari word transliterated to Latin with indic-transliteration
            (sanscript, Devanagari -> ISO 15919), diacritics folded to ASCII, and the inherent
            final "a" dropped (Hindi does not pronounce it: "sistama" -> "sistam"). Hindi words
            now compare letter by letter in one script, but an English word written in
            Devanagari still differs from its English spelling (ऑपरेटिंग against "operating").
  key       translit, then each word cut to a consonant skeleton: vowels and "h" dropped, a few
            sounds merged (v/w, c/k/q, z/s), doubled letters collapsed. "operating" and
            "ऑपरेटिंग" both give "prtng"; "deploy" and "डिप्लॉय" both give "dply". This is
            what says whether a word survived in either script. It also merges some different
            short words, so it is only used for words of three or more letters in term recall,
            and as a looser WER next to the other two. Matching a phrase also lets a word
            carry up to two extra letters at its end ("minute" finds "minutes").
"""
from __future__ import annotations

import re
import unicodedata
from functools import lru_cache
from typing import Iterable, List, Sequence

from indic_transliteration import sanscript
from indic_transliteration.sanscript import transliterate

DEVANAGARI = re.compile(r"[ऀ-ॿ]")
LATIN = re.compile(r"[A-Za-z]")
VOWELS = set("aeiouy")


def basic(text: str) -> str:
    text = unicodedata.normalize("NFC", text.lower())
    text = "".join(" " if unicodedata.category(c)[0] in "PS" else c for c in text)
    return " ".join(text.split())


def _fold(s: str) -> str:
    s = unicodedata.normalize("NFKD", s)
    return "".join(c for c in s if not unicodedata.combining(c)).lower()


@lru_cache(maxsize=200000)
def translit_word(w: str) -> str:
    if not DEVANAGARI.search(w):
        return _fold(w)
    t = transliterate(w, sanscript.DEVANAGARI, sanscript.ISO)
    # Anusvara and chandrabindu are nasals: "ऑपरेटिंग" is "operating", not "oparetimg".
    t = _fold(t.replace("ṁ", "n").replace("m̐", "n"))
    t = re.sub(r"[^a-z0-9]", "", t)
    # Schwa deletion at the end of the word: "kama" -> "kam", but keep "a" after a vowel ("aa").
    if len(t) > 2 and t.endswith("a") and t[-2] not in VOWELS:
        t = t[:-1]
    return t


def translit(text: str) -> str:
    return " ".join(translit_word(w) for w in basic(text).split())


_MERGE = str.maketrans({"v": "w", "c": "k", "q": "k", "z": "s"})


@lru_cache(maxsize=200000)
def key_word(w: str) -> str:
    t = translit_word(w).translate(_MERGE)
    if t.isdigit():
        return t
    k = "".join(ch for ch in t if ch not in VOWELS and ch != "h")
    # "w" after a consonant is a glide Devanagari often drops: "two" and "टू", "twenty" and "ट्वेंटी".
    k = re.sub(r"(?<=[^w])w", "", k)
    k = re.sub(r"(.)\1+", r"\1", k)
    return k or t[:1]


def key(text: str) -> str:
    return " ".join(key_word(w) for w in basic(text).split())


def words(text: str) -> List[str]:
    return basic(text).split()


def wer(refs: Sequence[str], hyps: Sequence[str]) -> float:
    import jiwer

    pairs = [(r, h) for r, h in zip(refs, hyps) if r.strip()]
    return jiwer.wer([r for r, _ in pairs], [h if h.strip() else "<empty>" for _, h in pairs])


def cer(refs: Sequence[str], hyps: Sequence[str]) -> float:
    import jiwer

    pairs = [(r, h) for r, h in zip(refs, hyps) if r.strip()]
    return jiwer.cer([r for r, _ in pairs], [h if h.strip() else " " for _, h in pairs])


def english_terms(ref: str) -> List[str]:
    """The reference's Latin-script words of three or more letters (the repo benchmark's definition)."""
    return [w for w in words(ref) if LATIN.search(w) and not DEVANAGARI.search(w) and len(w) >= 3]


def term_recall(refs: Iterable[str], hyps: Iterable[str]) -> dict:
    """
    Of the reference's English terms, the share found in the same utterance's output:
    as written in Latin script (latin), and in either script by consonant skeleton (any).
    """
    n = latin = anyscript = 0
    for r, h in zip(refs, hyps):
        hw = words(h)
        hset = set(hw)
        hkeys = {key_word(w) for w in hw}
        for t in english_terms(r):
            n += 1
            latin += t in hset
            anyscript += t in hset or key_word(t) in hkeys
    return {"terms": n, "latin": latin / n if n else None, "any": anyscript / n if n else None}


def scripts(texts: Iterable[str]) -> dict:
    c = {"latin": 0, "devanagari": 0, "other": 0}
    for t in texts:
        for w in words(t):
            c["devanagari" if DEVANAGARI.search(w) else "latin" if LATIN.search(w) else "other"] += 1
    total = sum(c.values()) or 1
    return {k: round(v / total, 3) for k, v in c.items()}


def contains(hay_keys: List[str], needle: str) -> bool:
    """Whether the phrase `needle` (any script) occurs in the key sequence `hay_keys`, word for word."""
    nk = key(needle).split()
    if not nk:
        return False
    n = len(nk)

    def same(h: str, k: str) -> bool:
        # "minute" also matches "minutes", "Wednesday" matches "Wednesday's".
        return h == k or (len(k) >= 3 and h.startswith(k) and len(h) - len(k) <= 2)

    return any(all(same(hay_keys[i + j], nk[j]) for j in range(n)) for i in range(len(hay_keys) - n + 1))
