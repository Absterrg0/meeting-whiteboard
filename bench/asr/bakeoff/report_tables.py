"""
The report's tables, in markdown, from what table.py, part1.py score and speed.sh wrote.

  python -I report_tables.py --part2 results/part2.json --part1 results/part1.json \
      --speed ~/bake/results/speed/speed.jsonl --groq-runs ~/bake/runs-groq --requests ~/bake/groq/requests.jsonl
"""
from __future__ import annotations

import argparse
import json
from collections import defaultdict
from pathlib import Path

CALLS = ["m1-standup", "m2-planning", "m3-customer", "m4-technical"]
SHORT = {c: c.split("-")[0] for c in CALLS}


def pct(x):
    return "" if x is None else f"{100 * x:.1f}"


def part2_table(rows, setups):
    out = [
        "| Setup | Call | Final facts | Final WER | Final WER, script-neutral | Final CER | Final CER, script-neutral | Final Hindi CER | Live facts | Live WER | Live WER, script-neutral | Live Hindi CER | Notes checks |",
        "|---|---|---|---|---|---|---|---|---|---|---|---|---|",
    ]
    by = {(r["setup"], r["call"]): r for r in rows}
    for s in setups:
        for c in CALLS:
            r = by.get((s, c))
            if not r:
                continue
            f, l, n = r.get("final") or {}, r.get("live") or {}, r.get("notes")
            out.append(
                f"| {s} | {SHORT[c]} | {f.get('facts_kept', '')}/{f.get('facts', '')} | {pct(f.get('wer'))} | {pct(f.get('wer_key'))} | {pct(f.get('cer'))} | {pct(f.get('cer_translit'))} | {pct(f.get('cer_hindi'))} | "
                f"{l.get('facts_kept', '')}{'/' + str(l.get('facts')) if l else ''} | {pct(l.get('wer'))} | {pct(l.get('wer_key'))} | {pct(l.get('cer_hindi'))} | {f'{n['passed']}/{n['checks']}' if n else ''} |"
            )
    return "\n".join(out)


def totals_table(rows, setups, calls=CALLS):
    """Sums over the calls each setup finished: facts, notes checks, and word-weighted WERs are not
    available here, so the mean of the per-call rates is shown."""
    out = ["| Setup | Calls | Final facts | Mean final WER | Mean final WER, script-neutral | Mean final Hindi CER (not m3) | Live facts | Mean live WER | Mean live WER, script-neutral | Notes checks |", "|---|---|---|---|---|---|---|---|---|---|"]
    for s in setups:
        rs = [r for r in rows if r["setup"] == s and r.get("final") and r["call"] in calls]
        if not rs:
            continue
        f = [r["final"] for r in rs]
        l = [r["live"] for r in rs if r.get("live")]
        n = [r["notes"] for r in rs if r.get("notes")]
        mean = lambda xs: sum(xs) / len(xs) if xs else None  # noqa: E731
        out.append(
            f"| {s} | {', '.join(SHORT[r['call']] for r in rs)} | {sum(x['facts_kept'] for x in f)}/{sum(x['facts'] for x in f)} | {pct(mean([x['wer'] for x in f]))} | {pct(mean([x['wer_key'] for x in f]))} | {pct(mean([r['final']['cer_hindi'] for r in rs if r['call'] != 'm3-customer']))} | "
            f"{sum(x['facts_kept'] for x in l)}/{sum(x['facts'] for x in l)} | {pct(mean([x['wer'] for x in l]))} | {pct(mean([x['wer_key'] for x in l]))} | {f'{sum(x['passed'] for x in n)}/{sum(x['checks'] for x in n)} ({len(n)} calls)' if n else ''} |"
        )
    return "\n".join(out)


def part1_table(rows):
    out = ["| Setup | Mode | Segments | WER | CER | WER, translit | WER, script-neutral | English terms kept (any script) | Empty |", "|---|---|---|---|---|---|---|---|---|"]
    for r in sorted(rows, key=lambda r: (r["mode"], r["candidate"])):
        out.append(f"| {r['candidate']} | {r['mode']} | {r['segments']} | {pct(r['wer'])} | {pct(r['cer'])} | {pct(r['wer_translit'])} | {pct(r['wer_key'])} | {pct(r['terms']['any'])} | {r['empty']} |")
    return "\n".join(out)


def speed_table(lines):
    out = ["| Setup | Mode | Threads | Audio s | Wall s | RTF | CPU-s per audio-s | Effective CPUs (8 busy procs) before / after | Mean steal % | Peak RSS MB |", "|---|---|---|---|---|---|---|---|---|---|"]
    for x in lines:
        r = x["run"]["meta"] if "meta" in x["run"] else x["run"]
        vm = x.get("vmstat") or {}
        out.append(f"| {x['setup']} | {x['mode']} | {r['threads']} | {r['audio_sec']} | {r['wall_sec']} | {r['rtf']} | {r['cpu_per_audio_sec']} | {x['cpus_before']} / {x['cpus_after']} | {vm.get('steal', '')} | {r['peak_rss_mb']} |")
    return "\n".join(out)


def groq_live_table(groq_runs: Path, rows):
    """Live clip sizes: lag, accuracy and use per hour of call, summed over the four calls."""
    out = [
        "| Clip size | Calls | Requests | Requests per call-hour | Billed s per call-hour | Request latency p50 / p90 s | Lag per second of speech p50 / p90 s | Lag of a clip's last words p50 / p90 s | Live facts | Mean live WER | Mean live WER, script-neutral |",
        "|---|---|---|---|---|---|---|---|---|---|---|",
    ]
    by = {(r["setup"], r["call"]): r for r in rows}
    for name, cs in (("turbo-en-vocab-clip10", 10), ("turbo-en-vocab-clip20", 20), ("turbo-en-vocab", 30)):
        ts = [json.loads((groq_runs / name / c / "live-timing.json").read_text()) for c in CALLS if (groq_runs / name / c / "live-timing.json").exists()]
        if not ts:
            continue
        dur = sum(t["audioSec"] for t in ts)
        req = sum(t["requests"] for t in ts)
        billed = sum(t["billed_sec"] for t in ts)
        g = [by[(f"groq-{name}", t["call"])]["live"] for t in ts if (f"groq-{name}", t["call"]) in by]
        mean = lambda xs: sum(xs) / len(xs) if xs else None  # noqa: E731
        lat = f"{mean([t['latency']['p50'] for t in ts]):.2f} / {mean([t['latency']['p90'] for t in ts]):.2f}"
        lw = [t.get("lag_per_speech_sec") for t in ts]
        lag = f"{mean([x['p50'] for x in lw]):.1f} / {mean([x['p90'] for x in lw]):.1f}" if all(lw) else "see text"
        le = f"{mean([t['lag_end_of_clip']['p50'] for t in ts]):.1f} / {mean([t['lag_end_of_clip']['p90'] for t in ts]):.1f}"
        out.append(
            f"| {cs} s | {len(ts)} | {req} | {req / dur * 3600:.0f} | {billed / dur * 3600:.0f} | {lat} | {lag} | {le} | {sum(x['facts_kept'] for x in g)}/{sum(x['facts'] for x in g)} | {pct(mean([x['wer'] for x in g]))} | {pct(mean([x['wer_key'] for x in g]))} |"
        )
    return "\n".join(out)


def groq_usage(path: Path):
    agg = defaultdict(lambda: [0, 0.0, 0.0, 0])
    for l in path.read_text().split("\n"):
        if not l.strip():
            continue
        r = json.loads(l)
        k = (r["model"], r["tag"].split(":")[0])
        agg[k][0] += 1
        agg[k][1] += r["audio_sec"]
        agg[k][2] += r["billed_sec"]
        agg[k][3] += r["status"] == 429
    out = ["| Model | Phase | Requests | Audio s sent | Billed s | 429s |", "|---|---|---|---|---|---|"]
    tot = defaultdict(lambda: [0, 0.0, 0.0, 0])
    for (m, ph), v in sorted(agg.items()):
        out.append(f"| {m} | {ph} | {v[0]} | {v[1]:.0f} | {v[2]:.0f} | {v[3]} |")
        for i in range(4):
            tot[m][i] += v[i]
    for m, v in tot.items():
        out.append(f"| {m} | **all** | {v[0]} | {v[1]:.0f} | {v[2]:.0f} | {v[3]} |")
    return "\n".join(out)


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("--part2", required=True)
    ap.add_argument("--part1")
    ap.add_argument("--speed")
    ap.add_argument("--groq-runs")
    ap.add_argument("--requests")
    ap.add_argument("--setups", nargs="*")
    a = ap.parse_args()
    rows = json.loads(Path(a.part2).read_text())
    setups = a.setups or sorted({r["setup"] for r in rows})
    print("## Part 2 per call\n\n" + part2_table(rows, setups) + "\n")
    print("## Part 2 totals, every call each setup finished\n\n" + totals_table(rows, setups) + "\n")
    print("## Part 2 totals, m1 to m3 only (the calls every setup finished)\n\n" + totals_table(rows, setups, CALLS[:3]) + "\n")
    if a.part1:
        print("## Part 1\n\n" + part1_table(json.loads(Path(a.part1).read_text())) + "\n")
    if a.speed and Path(a.speed).exists():
        print("## Speed\n\n" + speed_table([json.loads(l) for l in Path(a.speed).read_text().split("\n") if l.strip()]) + "\n")
    if a.groq_runs:
        print("## Groq live clip sizes\n\n" + groq_live_table(Path(a.groq_runs), rows) + "\n")
    if a.requests:
        print("## Groq usage\n\n" + groq_usage(Path(a.requests)) + "\n")


if __name__ == "__main__":
    main()
