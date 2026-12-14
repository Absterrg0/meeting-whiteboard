"""
The tables of LIVEDOC-BATCH.md from the replays (livedoc.ts runs, graded by livedoc_grade.py and
livedoc_eval_grade.ts). No model.

  python3 -I livedoc_batch_report.py ~/bake/livedoc/runs > results/livedoc-batch.json

Live cost: every call made while the call ran (scribe, editor, consolidation), from calls.jsonl.
End cost: the calls after it (the session's finish and the final correction). Per call-hour: the
live cost over the call's length. Time to the finished doc: from the last word of the call to the
end of the last end-of-call pass (summary.json's toFinishedDocSec; for runs made before that field
existed, the last turn's end plus the end-of-call calls' own time).
"""
import json
import sys
from pathlib import Path

RUNS = {
    # setup, run dir
    "0.6 (today)": ["c2-groq-b0.6-m1", "c2-groq-b0.6-m2", "base-b0.6-flipflop", "base-b0.6-m3", "base-b0.6-interleaved"],
    "plain 120": ["s1-b120-m1", "s1-b120-m2"],
    "E1: 120 + batch prompt + batched tool": ["e1-m1", "e1-m2", "e1-flipflop"],
    "E2: E1 at 100 s (recommended)": ["e2-m12", "e2-flipflop", "e2-heldout-m34", "e2-heldout-eval"],
}
DEV = {"m1-standup", "m2-planning", "adv-flipflop"}


def main() -> None:
    root = Path(sys.argv[1]).expanduser()
    rows = []
    for setup, runs in RUNS.items():
        for run in runs:
            calls = [json.loads(l) for l in (root / run / "calls.jsonl").read_text().splitlines() if l.strip()]
            for d in sorted(p for p in (root / run).iterdir() if (p / "summary.json").exists()):
                s = json.loads((d / "summary.json").read_text())
                mine = [c for c in calls if c["call"] == d.name]
                live = sum(c["costUsd"] for c in mine if c.get("phase") == "live")
                end = sum(c["costUsd"] for c in mine if c.get("phase") == "end")
                g = json.loads((d / ("grade-eval.json" if (d / "grade-eval.json").exists() else "grade.json")).read_text())
                if "toFinishedDocSec" in s:
                    fin = s["toFinishedDocSec"]
                else:
                    last = max(t["start"] + t["sec"] for t in s["turns"])
                    fin = round(max(last, s["callSec"]) - s["callSec"] + sum(c["ms"] for c in mine if c.get("phase") == "end") / 1000, 1)
                gap = s.get("maxUpdateGapSec")
                if gap is None:
                    # Same definition as livedoc.ts: per turn, end minus the later of the previous end and the first line's arrival.
                    ends = [t["start"] + t["sec"] for t in s["turns"]]
                    gap = None if "firstArrive" not in s["turns"][0] else max(e - max(ends[k - 1] if k else 0, t["firstArrive"]) for k, (e, t) in enumerate(zip(ends, s["turns"])))
                rows.append({
                    "setup": setup, "run": run, "call": d.name, "set": "dev" if d.name in DEV else "held-out",
                    "callMin": round(s["callSec"] / 60, 1), "turns": s["scribeTurns"],
                    "liveUsd": round(live, 4), "endUsd": round(end, 4), "livePerCallHour": round(live / s["callSec"] * 3600, 2),
                    "checks": g["checks"], "checksOf": g["checks_of"], "facts": g.get("facts"), "factsOf": g.get("facts_of"),
                    "lagP50": s["docLag"]["p50"], "lagP90": s["docLag"]["p90"], "lagMax": s["docLag"].get("max", max(s["docLagSamples"])),
                    "maxUpdateGap": gap, "toFinishedDoc": fin, "items": g["items"], "failed": g["failed"],
                })
    json.dump(rows, sys.stdout, indent=1)


if __name__ == "__main__":
    main()
