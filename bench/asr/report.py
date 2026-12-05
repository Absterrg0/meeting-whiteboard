"""
Markdown tables from bench/asr/run_all.sh results (pasted into docs/asr-benchmark.md).

  python -I bench/asr/report.py results/results.jsonl
"""
import json
import os
import sys
from collections import Counter

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from run import normalize, script_of  # noqa: E402


def terms_kept(hyps_file):
    """English (Latin-script) reference terms kept in Latin script, over the whole set."""
    rows = [json.loads(l) for l in open(hyps_file, encoding="utf-8")]
    hyp = Counter(w for r in rows for w in normalize(r["hyp"]).split())
    ref = Counter(w for r in rows for w in normalize(r["ref"]).split() if script_of(w) == "latin" and len(w) >= 3)
    total = sum(ref.values())
    return sum(min(n, hyp[w]) for w, n in ref.items()) / total if total else None


def pct(x):
    return "" if x is None else f"{x * 100:.1f}%"


def main():
    rows = [json.loads(l) for l in open(sys.argv[1], encoding="utf-8") if l.strip()]
    by = {r["label"]: r for r in rows}
    hyps_dir = os.path.join(os.path.dirname(sys.argv[1]), "hyps")
    for r in rows:
        f = os.path.join(hyps_dir, r["label"] + ".jsonl")
        if os.path.exists(f):
            r["english_terms_kept"] = terms_kept(f)
    print("| Model | Set | Pass | Audio | RTF (6 threads) | Per-utterance time p50 / max | WER | CER | English terms kept | Script of output words | Peak RSS |")
    print("|---|---|---|---|---|---|---|---|---|---|---|")
    for model in ["large-v3-turbo", "small"]:
        for s in ["english", "hindi", "mixed"]:
            for p in ["live", "final"]:
                r = by.get(f"{model}-{s}-{p}")
                if not r:
                    continue
                lat = f"{r['live_latency_p50']} s / {r['live_latency_max']} s" if r["live_latency_p50"] is not None else ""
                scripts = ", ".join(f"{k} {v * 100:.0f}%" for k, v in sorted(r["scripts"].items(), key=lambda kv: -kv[1]) if v >= 0.005)
                print(f"| {model} | {s} | {p} | {r['audio_sec'] / 60:.1f} min | {r['rtf']:.2f} | {lat} | {pct(r['wer'])} | {pct(r['cer'])} | {pct(r['english_terms_kept']) if s == 'mixed' else ''} | {scripts} | {r['peak_rss_mb'] / 1024:.2f} GB |")
    print()
    print("| Variant (turbo) | Set | RTF | WER | CER | English terms kept | Script of output words | Detected |")
    print("|---|---|---|---|---|---|---|---|")
    for label, r in by.items():
        if not label.startswith("large-v3-turbo") or label.endswith("-live") or label.endswith("-final"):
            continue
        p = r["preset"]
        base = by.get(f"large-v3-turbo-{r['set']}-{p}")
        variant = p + ": " + label.split(f"-{p}-", 1)[1]
        scripts = ", ".join(f"{k} {v * 100:.0f}%" for k, v in sorted(r["scripts"].items(), key=lambda kv: -kv[1]) if v >= 0.005)
        for name, x in ((p + ": default", base), (variant, r)):
            if x is None:
                continue
            det = ", ".join(f"{k} {v}" for k, v in sorted(x["detected"].items(), key=lambda kv: -kv[1]))
            sc = ", ".join(f"{k} {v * 100:.0f}%" for k, v in sorted(x["scripts"].items(), key=lambda kv: -kv[1]) if v >= 0.005)
            print(f"| {name} | {x['set']} | {x['rtf']:.2f} | {pct(x['wer'])} | {pct(x['cer'])} | {pct(x['english_terms_kept']) if x['set'] == 'mixed' else ''} | {sc} | {det} |")


if __name__ == "__main__":
    main()
