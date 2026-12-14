"""
Tables for the live-doc cost test from livedoc.ts runs (calls.jsonl, summary.json), the
model-free dry runs (--dry) and livedoc_grade.py's grades. No model calls.

  python -I livedoc_report.py --runs ~/bake/livedoc/runs --dry ~/bake/livedoc/dry > results/livedoc.json
"""
from __future__ import annotations

import argparse
import json
import statistics
from pathlib import Path

CONFIGS = {
    "1. Groq packed clips, LIVE_BATCH_SECONDS=5": {"runs": ["c1-groq-b5", "c1-groq-b5-m2"], "dry": "groq-b5-t2.5"},
    "2. Groq packed clips, LIVE_BATCH_SECONDS=0.6": {"runs": ["c2-groq-b0.6-m1", "c2-groq-b0.6-m2"], "dry": "groq-b0.6-t2.5"},
    "3. Local per-utterance lines, 0.6 (today; estimate)": {"runs": [], "dry": "groq-b0.6-t2.5", "dry_self": "local-b0.6-t2.5"},
    "Local per-utterance lines, 5 (estimate)": {"runs": [], "dry": "groq-b0.6-t2.5", "dry_self": "local-b5-t2.5"},
}


def load(p: Path):
    return [json.loads(l) for l in p.read_text().split("\n") if l.strip()]


def q(xs, p):
    if not xs:
        return None
    s = sorted(xs)
    return round(s[min(len(s) - 1, int(p / 100 * len(s)))], 2)


def dry_rate(d: Path):
    turns = mins = 0.0
    for s in sorted(d.glob("*/summary.json")):
        j = json.loads(s.read_text())
        turns += j["scribeTurns"]
        mins += j["callSec"] / 60
    return turns, mins


def measure(runs_dir: Path, runs):
    calls, sums, grades = [], [], []
    for r in runs:
        calls += load(runs_dir / r / "calls.jsonl")
        for s in sorted((runs_dir / r).glob("*/summary.json")):
            sums.append(json.loads(s.read_text()))
            g = s.parent / "grade.json"
            grades.append(json.loads(g.read_text()) if g.exists() else None)
    hours = sum(s["callSec"] for s in sums) / 3600
    turns = sum(s["scribeTurns"] for s in sums)
    cost = lambda f: sum(c["costUsd"] for c in calls if f(c))  # noqa: E731
    scribe = [c for c in calls if c["role"] == "scribe" and c["phase"] == "live"]
    tot_in = lambda c: c["input"] + c["cacheRead"] + c["cacheWrite"]  # noqa: E731
    shares = [c["cacheRead"] / tot_in(c) for c in scribe]
    restarts = [c for i, c in enumerate(scribe) if c["messages"] == 1 and i > 0 and scribe[i - 1]["call"] == c["call"]]
    tok = lambda k: sum(c[k] for c in scribe)  # noqa: E731
    out = {
        "calls": [s["call"] for s in sums],
        "call_min": round(hours * 60, 1),
        "scribe_turns": turns,
        "scribe_api_calls": len(scribe),
        "turns_per_min": round(turns / (hours * 60), 2),
        "lines_per_turn": round(sum(s["lines"] for s in sums) / turns, 2),
        "cost_per_turn": round(cost(lambda c: c["role"] == "scribe" and c["phase"] == "live") / turns, 5),
        "per_hour": {
            "scribe": round(cost(lambda c: c["role"] == "scribe" and c["phase"] == "live") / hours, 3),
            "editor": round(cost(lambda c: c["role"] == "editor" and c["phase"] == "live") / hours, 3),
            "consolidation": round(cost(lambda c: c["role"] == "consolidation") / hours, 3),
        },
        "editor_runs_per_min": round(sum(1 for c in calls if c["role"] == "editor" and c["phase"] == "live") / (hours * 60), 2),
        "end_of_call": {
            "usd_per_call": round(cost(lambda c: c["phase"] == "end") / len(sums), 4),
            "final_correction_usd": round(cost(lambda c: c["role"] == "final-correction"), 4),
            "final_correction_calls": sum(1 for c in calls if c["role"] == "final-correction"),
            "final_correction_uncached_in_per_call_min": round(sum(c["input"] for c in calls if c["role"] == "final-correction") / (hours * 60) / max(1, sum(1 for c in calls if c["role"] == "final-correction") / len(sums)), 0),
            "editor_usd": round(cost(lambda c: c["role"] == "editor" and c["phase"] == "end"), 4),
            "scribe_usd": round(cost(lambda c: c["role"] == "scribe" and c["phase"] == "end"), 4),
        },
        "total_usd": round(cost(lambda c: True), 4),
        "scribe_tokens_per_turn": {k: round(tok(k) / len(scribe)) for k in ("input", "cacheRead", "cacheWrite", "output")},
        "scribe_usd_per_turn_by_part": {
            "cache_read": round(tok("cacheRead") * 0.1e-6 / len(scribe), 5),
            "cache_write": round(tok("cacheWrite") * 2.5e-6 / len(scribe), 5),
            "input": round(tok("input") * 2e-6 / len(scribe), 6),
            "output": round(tok("output") * 10e-6 / len(scribe), 5),
        },
        "cache_read_share": {"mean": round(statistics.mean(shares), 3), "min": round(min(shares), 3), "token_weighted": round(tok("cacheRead") / sum(tot_in(c) for c in scribe), 3)},
        "restarts": [{"call": c["call"], "cacheRead": c["cacheRead"], "cacheWrite": c["cacheWrite"], "usd": round(c["costUsd"], 4)} for c in restarts],
        "cold_first_turns": [{"call": c["call"], "cacheWrite": c["cacheWrite"], "usd": round(c["costUsd"], 4)} for i, c in enumerate(scribe) if (i == 0 or scribe[i - 1]["call"] != c["call"]) and c["cacheRead"] == 0],
        "doc_lag": {"p50": q([x for s in sums for x in s["docLagSamples"]], 50), "p90": q([x for s in sums for x in s["docLagSamples"]], 90)},
        "speech_end_to_doc": {"p50": q([x for s in sums for x in s["speechLagSamples"]], 50), "p90": q([x for s in sums for x in s["speechLagSamples"]], 90)},
        "agent_errors": sum(len(s["agentErrors"]) for s in sums),
    }
    if all(grades):
        out["checks"] = f"{sum(g['checks'] for g in grades)}/{sum(g['checks_of'] for g in grades)}"
        out["facts"] = f"{sum(g['facts'] for g in grades)}/{sum(g['facts_of'] for g in grades)}"
        out["facts_doc"] = f"{sum(g['facts_doc'] for g in grades)}/{sum(g['facts_of'] for g in grades)}"
        out["failed"] = {s["call"]: g["failed"] for s, g in zip(sums, grades)}
    return out


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("--runs", required=True)
    ap.add_argument("--dry", required=True)
    a = ap.parse_args()
    runs_dir, dry_dir = Path(a.runs).expanduser(), Path(a.dry).expanduser()
    res = {}
    for name, c in CONFIGS.items():
        r = measure(runs_dir, c["runs"]) if c["runs"] else {}
        t, m = dry_rate(dry_dir / c.get("dry_self", c["dry"]))
        r["m1_m4_dry_turns"] = int(t)
        r["m1_m4_turns_per_min"] = round(t / m, 2)
        res[name] = r
    # Projections to m1-m4 (51.4 min): dry-run turn rate x the measured cost per turn.
    # Config 3 has no paid run: it takes config 2's cost per turn, editor and end-of-call.
    base = res["2. Groq packed clips, LIVE_BATCH_SECONDS=0.6"]
    for name, r in res.items():
        src = r if "cost_per_turn" in r else base
        r["projected_scribe_per_hour_m1_m4"] = round(r["m1_m4_turns_per_min"] * 60 * src["cost_per_turn"], 3)
        if "cost_per_turn" not in r:
            r["estimate_from"] = "config 2's measured cost per turn, editor and end-of-call"
    print(json.dumps(res, indent=1))


if __name__ == "__main__":
    main()
