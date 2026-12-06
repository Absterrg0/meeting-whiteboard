"""
Collects the Part 2 results into one table: for each run directory (runs/<setup>/<call>), the
live and final transcripts graded against the call's script and answer key (grade.py), the notes
checks (notes/<setup>/<call>/summary.json), and the speed from timing.json.

  python -I table.py --runs ~/bake/runs --calls ~/bake/calls --notes out/bakeoff/notes > out/bakeoff/part2.json

Live and final are scored separately: the final pass glues a speaker's utterances (trap 3 in the
handover), so its lines differ from the live lines even when the words agree.
"""
from __future__ import annotations

import argparse
import json
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))

import grade  # noqa: E402

HERE = Path(__file__).resolve().parent
CALLS = ["m1-standup", "m2-planning", "m3-customer", "m4-technical"]
KEEP = ("facts_kept", "facts", "terms_kept", "terms_said", "wer", "wer_translit", "wer_key", "cer", "cer_translit", "cer_hindi", "lost")


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("--runs", required=True)
    ap.add_argument("--calls", required=True)
    ap.add_argument("--notes", default=None)
    ap.add_argument("--groq", default=None, help="Groq batch runs (groq_asr.py): <dir>/<variant>/<call>")
    a = ap.parse_args()
    rows = []
    if a.groq:
        rows += groq_rows(a)
    for setup_dir in sorted(Path(a.runs).iterdir()):
        if not setup_dir.is_dir():
            continue
        for call in CALLS:
            d = setup_dir / call
            if not (d / "timing.json").exists():
                continue
            key = json.loads((HERE / "keys" / f"{call}.json").read_text(encoding="utf-8"))
            ref = grade.load_jsonl(Path(a.calls) / call / "lines.jsonl")
            t = json.loads((d / "timing.json").read_text())
            row = {"setup": setup_dir.name, "call": call, "audio_sec": t["audioSec"], "threads": t["threads"], "final_asr": t["finalAsr"]}
            for kind in ("live", "final"):
                g = grade.grade_transcript(key, ref, grade.hyp_lines(d / f"{kind}.jsonl"))
                row[kind] = {k: g[k] for k in KEEP}
            lv, fn = t["live"], t["final"]
            row["speed"] = {
                "live_rtf": round(lv["procSec"] / lv["utteranceAudioSec"], 3) if lv["utteranceAudioSec"] else None,
                "live_p50": lv["p50"],
                "live_p90": lv["p90"],
                "live_cpu_per_audio_sec": round(lv["cpuSec"] / lv["utteranceAudioSec"], 3) if lv["utteranceAudioSec"] else None,
                "final_wall_sec": fn["wallSec"],
                "final_rtf": round(fn["wallSec"] / t["audioSec"], 3) if fn["wallSec"] is not None else None,
                "final_cpu_sec": fn["cpuSec"],
                "peak_rss_mb": t["worker"]["peakRssMb"],
                "languages": lv["languages"],
            }
            add_notes(row, a, setup_dir.name, call, key)
            rows.append(row)
    print(json.dumps(rows, ensure_ascii=False, indent=1))


def add_notes(row: dict, a, setup: str, call: str, key: dict) -> None:
    for label, root in (("notes", a.notes),):
        n = Path(root) / setup / call if root else None
        if n is None or not (n / "summary.json").exists():
            continue
        md = (n / "summary.md").read_text(encoding="utf-8") if (n / "summary.md").exists() else ""
        g = grade.grade_notes(key, json.loads((n / "summary.json").read_text(encoding="utf-8")), md)
        usage = json.loads((n / "usage.json").read_text()) if (n / "usage.json").exists() else None
        tot = (usage or {}).get("total", {})
        row[label] = {**g, "cost_usd": tot.get("costUsd"), "tokens": (tot.get("inputTokens") or 0) + (tot.get("outputTokens") or 0)}


def groq_rows(a) -> list:
    rows = []
    for vdir in sorted(Path(a.groq).iterdir()):
        if not vdir.is_dir() or vdir.name == "sweep":
            continue
        for call in CALLS:
            d = vdir / call
            if not d.exists():
                continue
            key = json.loads((HERE / "keys" / f"{call}.json").read_text(encoding="utf-8"))
            ref = grade.load_jsonl(Path(a.calls) / call / "lines.jsonl")
            setup = f"groq-{vdir.name}"
            row = {"setup": setup, "call": call, "final_asr": "groq batch"}
            for kind in ("live", "final"):
                if (d / f"{kind}.jsonl").exists():
                    g = grade.grade_transcript(key, ref, grade.hyp_lines(d / f"{kind}.jsonl"))
                    row[kind] = {k: g[k] for k in KEEP}
                if (d / f"{kind}-timing.json").exists():
                    row[f"{kind}_timing"] = json.loads((d / f"{kind}-timing.json").read_text())
            add_notes(row, a, setup, call, key)
            rows.append(row)
    return rows


if __name__ == "__main__":
    main()
