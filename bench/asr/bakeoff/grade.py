"""
Part 2 grading, all in code: how much of a fabricated call's answer key (keys/<id>.json) survives
in a transcript, and in the notes written from it.

  python -I grade.py transcript --key keys/m1-standup.json --ref calls/m1-standup/lines.jsonl --hyp runs/today/m1-standup/final.jsonl
  python -I grade.py notes --key keys/m1-standup.json --summary notes/today/m1-standup/summary.json [--markdown notes.md]
  python -I grade.py check-keys          (every "at" snippet and every term is in the script)

Transcript facts. Each fact lists the script lines that state it ("at": a snippet of each line)
and the words that carry it ("evidence": groups; every group needs one of its alternatives). A
fact is kept when, for at least one of its lines, the transcript words aligned to that line (see
Aligner) have every group. Words match in either script through the
consonant skeleton in score.py, so "Wednesday", "वेडनेसडे" and "wednesday's" all count.

Key terms. Every occurrence of a term in the script is checked the same way, against the
transcript around the line it was said in. The score is the share of occurrences kept.

Notes. The answer key's "notes" checks, against the summary.json the notes call wrote:
  kind          the notes were written as this kind of call
  action        an action item whose task matches `task` (regex), with this owner, and dueDate
                (or no resolved date, and the due date as said names that day)
  declined      a declined task by `by` matching `task`
  decision      a decision whose text matches every regex in `all`
  no_decision   no decision matches every regex in `all` unless it also matches `unless`
  no_action     no action item matches `task`
  notes_includes  a regex over the notes (summary.json as text, plus the markdown if given)
"""
from __future__ import annotations

import argparse
import json
import re
import sys
from pathlib import Path
from typing import Dict, List

sys.path.insert(0, str(Path(__file__).resolve().parent))

import score  # noqa: E402

HERE = Path(__file__).resolve().parent


def load_jsonl(p) -> List[dict]:
    return [json.loads(l) for l in open(p, encoding="utf-8") if l.strip()]


def script_lines(meeting: str) -> List[dict]:
    """The script's dialogue lines, in order (speaker, text), as make_audio.py reads them."""
    import make_audio

    _meta, _people, lines = make_audio.parse(HERE / "meetings" / f"{meeting}.txt")
    return [{"speaker": l.speaker, "text": l.text} for l in lines]


def find(lines: List[dict], snippet: str) -> List[int]:
    return [i for i, l in enumerate(lines) if snippet in l["text"]]


def hyp_lines(path) -> List[dict]:
    out = []
    for l in load_jsonl(path):
        start = l.get("t", l.get("start"))
        end = l.get("end", start)
        out.append({"speaker": l.get("name") or l.get("speaker"), "start": float(start), "end": float(end), "text": l.get("text") or ""})
    return out


class Aligner:
    """
    Where each script line's words ended up in the transcript, per speaker, by word alignment
    and not by time. The final pass can glue a speaker's utterances from minutes apart into one
    line with the first one's time, so a time window would miss text that is there. Each
    speaker's script words and transcript words (both as consonant keys, in time order) are
    aligned with difflib; a script line's span is the transcript words aligned to its words,
    plus three words on each side.
    """

    def __init__(self, ref: List[dict], hyp: List[dict]):
        import difflib

        self.ref = ref
        self.spans: Dict[int, List[str]] = {}
        for spk in {r["speaker"] for r in ref}:
            rk: List[str] = []
            owner: List[int] = []
            for i, r in enumerate(ref):
                if r["speaker"] == spk:
                    ks = score.key(r["text"]).split()
                    rk += ks
                    owner += [i] * len(ks)
            hk = score.key(" ".join(h["text"] for h in sorted(hyp, key=lambda h: h["start"]) if h["speaker"] == spk)).split()
            pos = [0] * len(rk)
            for tag, i1, i2, j1, j2 in difflib.SequenceMatcher(None, rk, hk, autojunk=False).get_opcodes():
                for k in range(i1, i2):
                    pos[k] = j1 + (k - i1) * (j2 - j1) // max(1, i2 - i1)
            for i in sorted(set(owner)):
                ps = [pos[k] for k in range(len(rk)) if owner[k] == i]
                self.spans[i] = hk[max(0, min(ps) - 3) : max(ps) + 4]

    def keys(self, i: int) -> List[str]:
        return self.spans.get(i, [])


def has(keys: List[str], alts: List[str]) -> bool:
    return any(score.contains(keys, a) for a in alts)


def deva(text: str) -> str:
    return " ".join(w for w in score.words(text) if score.DEVANAGARI.search(w))


def grade_transcript(key: dict, ref: List[dict], hyp: List[dict]) -> dict:
    al = Aligner(ref, hyp)
    facts = []
    for f in key["facts"]:
        kept = False
        for snip in f["at"]:
            for i in find(ref, snip):
                keys = al.keys(i)
                if all(has(keys, g) for g in f["evidence"]):
                    kept = True
        facts.append({"id": f["id"], "kind": f["kind"], "kept": kept})
    terms = {}
    for t in key["terms"]:
        occ = [i for i, r in enumerate(ref) if t.lower() in r["text"].lower()]
        terms[t] = {"said": len(occ), "kept": sum(1 for i in occ if score.contains(al.keys(i), t))}
    said = sum(v["said"] for v in terms.values())
    kept = sum(v["kept"] for v in terms.values())
    by_kind: Dict[str, List[int]] = {}
    for f in facts:
        by_kind.setdefault(f["kind"], [0, 0])
        by_kind[f["kind"]][0] += f["kept"]
        by_kind[f["kind"]][1] += 1
    # Whole-call error rates, each speaker's text in time order.
    spk = sorted({r["speaker"] for r in ref})
    rtext = [" ".join(r["text"] for r in ref if r["speaker"] == s) for s in spk]
    htext = [" ".join(h["text"] for h in sorted(hyp, key=lambda h: h["start"]) if h["speaker"] == s) for s in spk]
    return {
        "facts_kept": sum(f["kept"] for f in facts),
        "facts": len(facts),
        "by_kind": by_kind,
        "terms_kept": kept,
        "terms_said": said,
        "wer": round(score.wer([score.basic(x) for x in rtext], [score.basic(x) for x in htext]), 4),
        "wer_translit": round(score.wer([score.translit(x) for x in rtext], [score.translit(x) for x in htext]), 4),
        "wer_key": round(score.wer([score.key(x) for x in rtext], [score.key(x) for x in htext]), 4),
        "cer": round(score.cer([score.basic(x) for x in rtext], [score.basic(x) for x in htext]), 4),
        "cer_translit": round(score.cer([score.translit(x) for x in rtext], [score.translit(x) for x in htext]), 4),
        # Hindi only: the Devanagari words of the script against the Devanagari words of the
        # transcript, per speaker. Hindi written in Latin script counts as lost here.
        "cer_hindi": round(score.cer([deva(x) for x in rtext], [deva(x) for x in htext]), 4),
        "lost": [f["id"] for f in facts if not f["kept"]],
        "terms": terms,
    }


ORD = {1: "first", 2: "second", 3: "third", 4: "fourth", 5: "fifth", 6: "sixth", 7: "seventh", 8: "eighth", 9: "ninth", 10: "tenth", 11: "eleventh", 12: "twelfth", 13: "thirteenth", 14: "fourteenth", 15: "fifteenth", 16: "sixteenth", 17: "seventeenth", 18: "eighteenth", 19: "nineteenth", 20: "twentieth", 21: "twenty-first", 22: "twenty-second", 23: "twenty-third"}


def due_ok(a: dict, want: str) -> bool:
    """The resolved date matches; or none was resolved and the date as said names that day ("Friday, 11 December")."""
    if a.get("dueDate") == want:
        return True
    if a.get("dueDate") or not a.get("due"):
        return False
    import datetime

    d = datetime.date.fromisoformat(want)
    return re.search(rf"\b({d.day}(st|nd|rd|th)?|{ORD.get(d.day, '-')})\b", a["due"], re.I) is not None or (
        d.strftime("%A").lower() in a["due"].lower() and not re.search(r"\d", a["due"])
    )


def grade_notes(key: dict, summary: dict, markdown: str = "") -> dict:
    text = (json.dumps(summary, ensure_ascii=False) + "\n" + markdown).lower()
    acts = summary.get("actionItems") or []
    decs = [d.get("text", "") for d in summary.get("decisionDetails") or []] or list(summary.get("decisions") or [])
    rx = lambda p, s: re.search(p, s or "", re.I) is not None  # noqa: E731
    out = []
    for c in key["notes"]:
        t = c["type"]
        if t == "kind":
            ok = summary.get("kind") == c["kind"]
        elif t == "action":
            ok = any(
                rx(c["task"], a.get("task"))
                and ("owner" not in c or (a.get("owner") or "").lower() == (c["owner"] or "").lower())
                and ("dueDate" not in c or due_ok(a, c["dueDate"]))
                for a in acts
            )
        elif t == "declined":
            ok = any(rx(c["task"], d.get("task")) and (d.get("by") or "").lower() == c["by"].lower() for d in summary.get("declined") or [])
        elif t == "decision":
            ok = any(all(rx(p, d) for p in c["all"]) for d in decs)
        elif t == "no_decision":
            ok = not any(all(rx(p, d) for p in c["all"]) and not rx(c.get("unless", "$^"), d) for d in decs)
        elif t == "no_action":
            ok = not any(rx(c["task"], a.get("task")) for a in acts)
        elif t in ("notes_includes", "notes_excludes"):
            ok = rx(c["pattern"], text) == (t == "notes_includes")
        else:
            raise ValueError(f"unknown check type {t}")
        out.append({"id": c["id"], "ok": ok})
    return {"passed": sum(o["ok"] for o in out), "checks": len(out), "failed": [o["id"] for o in out if not o["ok"]]}


def check_keys() -> None:
    bad = 0
    for kp in sorted((HERE / "keys").glob("*.json")):
        key = json.loads(kp.read_text(encoding="utf-8"))
        lines = script_lines(key["meeting"])
        for f in key["facts"]:
            for s in f["at"]:
                n = len(find(lines, s))
                if n == 0:
                    bad += 1
                    print(f"{kp.name} {f['id']}: '{s}' matches {n} lines")
        for t in key["terms"]:
            if not any(t.lower() in l["text"].lower() for l in lines):
                bad += 1
                print(f"{kp.name}: term '{t}' is never said")
        print(f"{kp.name}: {len(key['facts'])} facts, {len(key['terms'])} terms, {len(key['notes'])} notes checks, {len(lines)} lines")
    sys.exit(1 if bad else 0)


def main() -> None:
    ap = argparse.ArgumentParser()
    sub = ap.add_subparsers(dest="cmd", required=True)
    t = sub.add_parser("transcript")
    t.add_argument("--key", required=True)
    t.add_argument("--ref", required=True)
    t.add_argument("--hyp", required=True)
    n = sub.add_parser("notes")
    n.add_argument("--key", required=True)
    n.add_argument("--summary", required=True)
    n.add_argument("--markdown", default=None)
    sub.add_parser("check-keys")
    a = ap.parse_args()
    if a.cmd == "check-keys":
        return check_keys()
    key = json.loads(Path(a.key).read_text(encoding="utf-8"))
    if a.cmd == "transcript":
        print(json.dumps(grade_transcript(key, load_jsonl(a.ref), hyp_lines(a.hyp)), ensure_ascii=False))
    else:
        md = Path(a.markdown).read_text(encoding="utf-8") if a.markdown else ""
        print(json.dumps(grade_notes(key, json.loads(Path(a.summary).read_text(encoding="utf-8")), md), ensure_ascii=False))


if __name__ == "__main__":
    main()
