"""
Part 1: real human code-mixed speech. A fixed subset of the MUCS 2021 Hindi-English test set
(OpenSLR 104, CC BY-SA 4.0): from each of its 30 lecture recordings, a run of consecutive
segments of about 70 s, starting at a seeded random point. That is about 35 minutes, 30 speakers.

  python -I part1.py prepare --mucs ~/bake/raw/mucs/test --out ~/bake/part1/subset.jsonl
  python -I part1.py run --subset ... --candidate today --mode live|final --out hyps.jsonl
  python -I part1.py score hyps/*.jsonl > part1.json

live:  each segment is one utterance, through Engine.transcribe_utterance with the LIVE preset.
final: each recording's run of segments is one speaker's track, through Engine.transcribe_track
       with the FINAL preset (what the notes are written from after a call).
"""
from __future__ import annotations

import argparse
import json
import random
import resource
import sys
import time
from pathlib import Path

import numpy as np

sys.path.insert(0, str(Path(__file__).resolve().parent))

import score  # noqa: E402

SR = 16000


def prepare(a) -> None:
    root = Path(a.mucs)
    tr = root / "transcripts"
    text = dict(l.rstrip("\n").split(" ", 1) for l in (tr / "text").open(encoding="utf-8") if " " in l)
    segs = {}
    for l in (tr / "segments").open():
        uid, rec, s, e = l.split()
        segs.setdefault(rec, []).append((uid, float(s), float(e)))
    rng = random.Random(a.seed)
    out = []
    for rec in sorted(segs):
        lst = sorted(segs[rec], key=lambda x: x[1])
        i = rng.randrange(0, max(1, len(lst) - 12))
        total = 0.0
        while i < len(lst) and total < a.per_rec:
            uid, s, e = lst[i]
            if uid in text and text[uid].strip():
                out.append({"id": uid, "rec": rec, "wav": str(root / f"{rec}.wav"), "start": s, "end": e, "ref": text[uid].strip()})
                total += e - s
            i += 1
    Path(a.out).parent.mkdir(parents=True, exist_ok=True)
    Path(a.out).write_text("".join(json.dumps(x, ensure_ascii=False) + "\n" for x in out), encoding="utf-8")
    print(json.dumps({"segments": len(out), "recordings": len({x["rec"] for x in out}), "minutes": round(sum(x["end"] - x["start"] for x in out) / 60, 1)}))


def split(a) -> None:
    items = [json.loads(l) for l in open(a.subset, encoding="utf-8")]
    recs = sorted({x["rec"] for x in items})
    for k, part in enumerate("abc"):
        mine = set(recs[k * 10 : (k + 1) * 10])
        out = [x for x in items if x["rec"] in mine]
        Path(a.subset.replace(".jsonl", f"-{part}.jsonl")).write_text("".join(json.dumps(x, ensure_ascii=False) + "\n" for x in out), encoding="utf-8")
        print(part, len(out), round(sum(x["end"] - x["start"] for x in out) / 60, 1), "min")


def load_audio(subset):
    import soundfile as sf

    cache = {}
    for x in subset:
        if x["wav"] not in cache:
            a, sr = sf.read(x["wav"], dtype="float32")
            assert sr == SR, sr
            cache[x["wav"]] = a if a.ndim == 1 else a.mean(axis=1)
        x["audio"] = cache[x["wav"]][int(x["start"] * SR) : int(x["end"] * SR)]


def run(a) -> None:
    import engines
    from meeting_asr.presets import FINAL, LIVE

    subset = [json.loads(l) for l in open(a.subset, encoding="utf-8")]
    if a.limit:
        subset = subset[: a.limit]
    load_audio(subset)
    eng = engines.build(a.candidate, a.models, a.threads, a.vocab)
    ru0 = resource.getrusage(resource.RUSAGE_SELF)
    t0 = time.time()
    hyps = {}
    if a.mode == "live":
        for x in subset:
            r = eng.transcribe_utterance(x["audio"], LIVE)
            hyps[x["id"]] = {"hyp": r["text"], "lang": r["language"], "proc": r.get("proc_sec")}
    else:
        recs = {}
        for x in subset:
            recs.setdefault(x["rec"], []).append(x)
        for rec, xs in recs.items():
            lines = eng.transcribe_track([(x["start"], x["audio"]) for x in xs], FINAL)
            for k, x in enumerate(xs):
                got = [l for l in lines if l["utt"] == k]
                hyps[x["id"]] = {"hyp": " ".join(l["text"] for l in got), "lang": got[0]["language"] if got else None, "proc": None}
    wall = time.time() - t0
    ru1 = resource.getrusage(resource.RUSAGE_SELF)
    audio = sum(x["end"] - x["start"] for x in subset)
    meta = {
        "candidate": a.candidate,
        "mode": a.mode,
        "threads": a.threads,
        "audio_sec": round(audio, 1),
        "wall_sec": round(wall, 1),
        "rtf": round(wall / audio, 3),
        "cpu_per_audio_sec": round((ru1.ru_utime + ru1.ru_stime - ru0.ru_utime - ru0.ru_stime) / audio, 3),
        "load_sec": round(eng.load_sec, 1),
        "peak_rss_mb": round(ru1.ru_maxrss / 1024),
        "languages_seen": eng.languages_seen,
    }
    Path(a.out).parent.mkdir(parents=True, exist_ok=True)
    with open(a.out, "w", encoding="utf-8") as f:
        f.write(json.dumps({"meta": meta}) + "\n")
        for x in subset:
            f.write(json.dumps({"id": x["id"], "rec": x["rec"], "ref": x["ref"], **hyps[x["id"]]}, ensure_ascii=False) + "\n")
    print(json.dumps(meta))


def score_files(a) -> None:
    """Scores each candidate and mode; files of the same candidate and mode (parts a, b, c) are merged."""
    groups: dict = {}
    for p in a.files:
        lines = [json.loads(l) for l in open(p, encoding="utf-8")]
        meta, items = lines[0]["meta"], lines[1:]
        g = groups.setdefault((meta["candidate"], meta["mode"]), {"metas": [], "items": []})
        g["metas"].append(meta)
        g["items"] += items
    rows = []
    for (cand, mode), g in groups.items():
        items, metas = g["items"], g["metas"]
        refs, hyps = [x["ref"] for x in items], [x["hyp"] or "" for x in items]
        if mode == "final":
            # The final pass glues a recording's segments into chunks and gives a chunk's text to
            # one of them, so a final run is scored per recording: all its references against all
            # its output, in order.
            recs: dict = {}
            for x in items:
                r = recs.setdefault(x["rec"], [[], []])
                r[0].append(x["ref"])
                r[1].append(x["hyp"] or "")
            refs = [" ".join(v[0]) for v in recs.values()]
            hyps = [" ".join(h for h in v[1] if h) for v in recs.values()]
        langs: dict = {}
        for x in items:
            langs[x["lang"] or "none"] = langs.get(x["lang"] or "none", 0) + 1
        audio = sum(m["audio_sec"] for m in metas)
        rows.append(
            {
                "candidate": cand,
                "mode": mode,
                "parts": len(metas),
                "segments": len(items),
                "recordings": len({x["rec"] for x in items}),
                "audio_min": round(audio / 60, 1),
                "rtf": round(sum(m["wall_sec"] for m in metas) / audio, 3),
                "cpu_per_audio_sec": round(sum(m["cpu_per_audio_sec"] * m["audio_sec"] for m in metas) / audio, 3),
                "threads": sorted({m["threads"] for m in metas}),
                "peak_rss_mb": max(m["peak_rss_mb"] for m in metas),
                "wer": round(score.wer([score.basic(r) for r in refs], [score.basic(h) for h in hyps]), 4),
                "cer": round(score.cer([score.basic(r) for r in refs], [score.basic(h) for h in hyps]), 4),
                "wer_translit": round(score.wer([score.translit(r) for r in refs], [score.translit(h) for h in hyps]), 4),
                "wer_key": round(score.wer([score.key(r) for r in refs], [score.key(h) for h in hyps]), 4),
                "terms": score.term_recall(refs, hyps),
                "scripts": score.scripts(hyps),
                "ref_scripts": score.scripts(refs),
                "langs": langs,
                "empty": sum(1 for h in hyps if not h.strip()),
                "ids": sorted(x["id"] for x in items),
            }
        )
    print(json.dumps(rows, ensure_ascii=False, indent=1))


def main() -> None:
    ap = argparse.ArgumentParser()
    sub = ap.add_subparsers(dest="cmd", required=True)
    p = sub.add_parser("prepare")
    p.add_argument("--mucs", required=True)
    p.add_argument("--out", required=True)
    p.add_argument("--per-rec", type=float, default=70.0)
    p.add_argument("--seed", type=int, default=104)
    r = sub.add_parser("run")
    r.add_argument("--subset", required=True)
    r.add_argument("--candidate", required=True)
    r.add_argument("--mode", choices=["live", "final"], required=True)
    r.add_argument("--models", required=True)
    r.add_argument("--vocab", default=str(Path(__file__).resolve().parents[3] / "config" / "vocabulary.txt"))
    r.add_argument("--threads", type=int, default=8)
    r.add_argument("--limit", type=int, default=0)
    r.add_argument("--out", required=True)
    sp = sub.add_parser("split", help="cut the subset into parts a, b, c of 10 recordings each")
    sp.add_argument("--subset", required=True)
    s = sub.add_parser("score")
    s.add_argument("files", nargs="+")
    a = ap.parse_args()
    {"prepare": prepare, "run": run, "score": score_files, "split": split}[a.cmd](a)


if __name__ == "__main__":
    main()
