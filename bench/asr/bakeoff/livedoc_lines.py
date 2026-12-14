"""
Live transcripts for the live-doc cost replay (livedoc.ts), with the time each line reaches the
service (`arrive`, seconds since the call started). No model calls and no Groq requests.

  groq  the packed Groq clip lines (runs-policy/<run>/<call>/live.jsonl). The clips are rebuilt
        with the same policy (groq_policy.call_clips), sent on the ledger's pacing
        (groq_policy.schedule) and answered after each clip's measured latency
        (partial.jsonl); every line of a clip arrives with it.
  local today's local per-utterance lines (runs/today/<call>/live.jsonl): each utterance
        arrives 0.8 s after it ends (Node's segmenter) plus the local model's time, taken as
        1.5 s (REPORT.md, per utterance on a quiet host). Lines with no text are dropped, as
        the service drops them.

  python -I livedoc_lines.py groq  --run ~/bake/runs-policy/packp-w10-ctx --policy "pack:..." --out DIR
  python -I livedoc_lines.py local --run ~/bake/runs/today --out DIR
"""
from __future__ import annotations

import argparse
import json
from pathlib import Path

import groq_policy as gp

CALLS = gp.CALLS
BAKE = Path.home() / "bake"
LOCAL_ASR_SEC = 1.5


def load(p: Path):
    return [json.loads(l) for l in p.read_text(encoding="utf-8").split("\n") if l.strip()]


def groq(run: Path, policy: str, out: Path) -> None:
    p = gp.Policy.parse(policy)
    for call in CALLS:
        _tracks, clips, dur = gp.call_clips(BAKE / "calls" / call, p)
        part = {r["i"]: r for r in load(run / call / "partial.jsonl")}
        assert len(part) == len(clips), f"{call}: {len(part)} clips sent, {len(clips)} rebuilt"
        arrive = gp.schedule(clips, [part[i].get("latency", gp.LATENCY) for i in range(len(clips))])
        lines = []
        for l in load(run / call / "live.jsonl"):
            if not (l.get("text") or "").strip():
                continue
            lines.append({"t": l["t"], "end": l["end"], "arrive": round(arrive[l["clip"]], 2), "speaker": l["name"], "text": l["text"].strip()})
        write(out, call, lines, dur)


def local(run: Path, out: Path) -> None:
    for call in CALLS:
        lines = []
        for l in load(run / call / "live.jsonl"):
            if not (l.get("text") or "").strip():
                continue
            lines.append({"t": l["t"], "end": l["end"], "arrive": round(l["end"] + gp.DET + LOCAL_ASR_SEC, 2), "speaker": l.get("name") or l["speaker"], "text": l["text"].strip()})
        timing = json.loads((run / call / "timing.json").read_text())
        write(out, call, lines, float(timing["audioSec"]))


def write(out: Path, call: str, lines, dur: float) -> None:
    lines.sort(key=lambda l: (l["arrive"], l["t"]))
    out.mkdir(parents=True, exist_ok=True)
    (out / f"{call}.jsonl").write_text("".join(json.dumps(l, ensure_ascii=False) + "\n" for l in lines), encoding="utf-8")
    (out / f"{call}.meta.json").write_text(json.dumps({"call": call, "call_sec": round(dur, 1), "lines": len(lines)}))
    print(f"{call}: {len(lines)} lines, {dur / 60:.1f} min, {len(lines) / dur * 60:.1f} lines a minute")


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("kind", choices=["groq", "local"])
    ap.add_argument("--run", required=True)
    ap.add_argument("--policy", default="pack:max=28,wait=10,pause=1,min=5,tw=20,ctx=1")
    ap.add_argument("--out", required=True)
    a = ap.parse_args()
    if a.kind == "groq":
        groq(Path(a.run), a.policy, Path(a.out))
    else:
        local(Path(a.run), Path(a.out))


if __name__ == "__main__":
    main()
