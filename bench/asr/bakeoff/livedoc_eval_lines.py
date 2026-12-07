"""
Live lines for the README's eval meetings (transcripts/<name>.jsonl), in livedoc.ts's format, so
they replay on the same simulated clock as the Groq packed-clip lines of m1 to m4.

  python3 -I livedoc_eval_lines.py <repo>/transcripts ~/bake/livedoc/lines-eval adv-flipflop adv-interleaved long-60

These meetings are text only: each line has a start time and nothing else. A line is taken to
last as long as its words take at 2.6 words a second (at least 1.5 s), cut 0.3 s before the next
line starts, and to reach the service 3 s after it ends (about what a packed Groq clip takes from
the end of speech to text, LIVEDOC-COST.md). All of it is an assumption; it only sets when each
line arrives.
"""
import json
import sys
from pathlib import Path


def ts(s: str) -> float:
    h, m, sec = (int(x) for x in s.split(":"))
    return h * 3600 + m * 60 + sec


def main() -> None:
    src, out = Path(sys.argv[1]), Path(sys.argv[2]).expanduser()
    out.mkdir(parents=True, exist_ok=True)
    for name in sys.argv[3:]:
        rows = [json.loads(l) for l in (src / f"{name}.jsonl").read_text(encoding="utf-8").splitlines() if l.strip()]
        lines = []
        for i, r in enumerate(rows):
            t = float(ts(r["time"]))
            end = t + max(1.5, len(r["text"].split()) / 2.6)
            if i + 1 < len(rows):
                end = min(end, ts(rows[i + 1]["time"]) - 0.3)
            lines.append({"t": t, "end": round(end, 2), "arrive": round(end + 3.0, 2), "speaker": r["speaker"], "text": r["text"]})
        (out / f"{name}.jsonl").write_text("".join(json.dumps(l, ensure_ascii=False) + "\n" for l in lines), encoding="utf-8")
        meta = {"call": name, "call_sec": round(lines[-1]["end"] + 2, 1), "lines": len(lines)}
        (out / f"{name}.meta.json").write_text(json.dumps(meta), encoding="utf-8")
        print(meta)


if __name__ == "__main__":
    main()
