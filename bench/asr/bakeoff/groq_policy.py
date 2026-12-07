"""
Clip policies for live transcription on Groq's free tier: how a call's speech is cut into
requests, and what that does to requests and billed seconds per call-hour, lag, and accuracy.

The unit is the utterance as Node's segmenter makes it (a speaker's speech until 0.8 s of
silence, at most 28 s), rebuilt here from each speaker's Silero VAD spans (groq_asr.py: the
Discord bursts, 16 kHz, the service's live VAD). Node gets an utterance 0.8 s after it ends.

A policy (the same rules as src/voice/clipper.ts):
  spk   one clip per speaker at a time.
  pack  one clip for everyone: all pending speech in one request, each speaker's speech together,
        speakers 1 s apart, split back by word timestamps.
  max=S   close when the clip has S s of audio (at most 30 s: hard)
  wait=W  close W s after the clip's first word
  pause=P close after P s of silence (in pack mode: nobody speaking), if the clip has min s
  min=M   a clip with less than M s of speech does not close at a pause; it waits for more,
          up to tw s after its first word
  tw=T    (see min)
  over=0  never past max (the report's clips); default 1: up to 30 s if it arrives in time
  ctx=1   prompt = vocabulary prompt + the end of the previous text (same speaker; pack: the
          previous request)
  e.g. "spk:max=10,wait=10"  (the report's 10 s clips), "pack:max=28,wait=10,pause=1,min=3,tw=20"

  plan   no requests: requests and billed s per call-hour, lag p50/p90 (0.35 s latency assumed)
  run    sends the clips: live.jsonl, requests.jsonl, live-timing.json
  grade  facts, WER, script-neutral WER, Hindi CER, attribution errors

  python -I groq_policy.py plan --policy "pack:max=28,wait=10" ~/bake/calls/m*
  GROQ_API_KEY=... python -I groq_policy.py run --policy ... --model turbo --call ~/bake/calls/m1-standup --out ~/bake/runs-policy/<name>/m1-standup
  python -I groq_policy.py grade ~/bake/runs-policy/<name> [...]
"""
from __future__ import annotations

import argparse
import difflib
import json
import os
import sys
import time
from dataclasses import dataclass
from pathlib import Path
from typing import Dict, List, Optional

import numpy as np

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE.parents[2] / "asr"))
sys.path.insert(0, str(HERE))

import groq_asr  # noqa: E402
from groq_asr import LIVE_VAD, SR, speaker_tracks, vad_spans  # noqa: E402

DET = 0.8  # Node's segmenter: an utterance ends after 0.8 s of silence
HARD = 30.0
CALLS = ["m1-standup", "m2-planning", "m3-customer", "m4-technical"]
LATENCY = 0.35


@dataclass
class Policy:
    mode: str = "spk"
    max: float = 10.0
    wait: float = 10.0
    pause: Optional[float] = None
    min: float = 0.0
    tw: float = 10.0
    ctx: bool = False
    gap: float = 1.0
    # over=0: a clip never goes past max (the report's clips); over=1: an utterance that
    # arrives before the clip is due may take it past max, up to 30 s
    over: bool = True

    @staticmethod
    def parse(s: str) -> "Policy":
        mode, _, rest = s.partition(":")
        p = Policy(mode=mode)
        for kv in filter(None, rest.split(",")):
            k, v = kv.split("=")
            setattr(p, k, bool(int(v)) if k in ("ctx", "over") else float(v))
        if p.tw < p.wait:
            p.tw = p.wait
        return p


def utterances(spans, uid: str, name: str) -> List[dict]:
    """VAD spans grouped as Node's segmenter would: a gap under 0.8 s keeps the utterance open."""
    out: List[dict] = []
    for s, e in spans:
        # a span longer than 28 s is cut, as the segmenter's hard limit does
        for a in range(s, e, int(28 * SR)):
            b = min(e, a + int(28 * SR))
            u = out[-1] if out else None
            if u and u["uid"] == uid and (a - u["spans"][-1][1]) / SR < DET and u["speech"] + (b - a) / SR <= 28:
                u["spans"].append((a, b))
                u["end"] = b / SR
                u["speech"] += (b - a) / SR
            else:
                out.append({"uid": uid, "name": name, "spans": [(a, b)], "start": a / SR, "end": b / SR, "speech": (b - a) / SR})
    for u in out:
        u["avail"] = u["end"] + DET
    return out


def audio_len(items: List[dict], gap: float) -> float:
    by: Dict[str, List[dict]] = {}
    for u in items:
        by.setdefault(u["uid"], []).append(u)
    total = 0.0
    for us in by.values():
        n = sum(len(u["spans"]) for u in us)
        total += sum(u["speech"] for u in us) + 0.3 * (n - 1)
    return total + gap * (len(by) - 1)


def batch(utts: List[dict], p: Policy) -> List[dict]:
    """Clips with the time they could be sent (`ready`)."""
    if p.mode == "spk":
        out = []
        for uid in sorted({u["uid"] for u in utts}):
            out += batch_stream([u for u in utts if u["uid"] == uid], p)
        return sorted(out, key=lambda c: c["ready"])
    return batch_stream(utts, p)


def batch_stream(utts: List[dict], p: Policy) -> List[dict]:
    clips: List[dict] = []
    cur: List[dict] = []

    def close(ready: float):
        clips.append({"items": list(cur), "ready": ready})
        cur.clear()

    def due(next_start: float, next_avail: float) -> Optional[float]:
        first = min(x["start"] for x in cur)
        last_end = max(x["end"] for x in cur)
        last_avail = max(x["avail"] for x in cur)
        tiny = sum(x["speech"] for x in cur) < p.min
        if p.pause is not None and not tiny and next_start >= last_end + p.pause:
            return max(last_avail, last_end + p.pause)
        deadline = first + (p.tw if tiny else p.wait)
        if deadline < next_avail:
            return max(last_avail, deadline)
        return None

    for u in sorted(utts, key=lambda x: x["avail"]):
        if cur:
            t = due(u["start"], u["avail"])
            if t is not None:
                close(t)
            elif audio_len(cur + [u], p.gap) > (HARD if p.over else min(HARD, p.max)):
                close(max(x["avail"] for x in cur))
        cur.append(u)
        if audio_len(cur, p.gap) >= p.max:
            close(u["avail"])
    if cur:
        close(due(float("inf"), float("inf")))
    return clips


def parts_of(clip: dict) -> List[dict]:
    """The clip's speakers, each with their spans, in order of their first word."""
    by: Dict[str, dict] = {}
    for u in sorted(clip["items"], key=lambda x: x["start"]):
        d = by.setdefault(u["uid"], {"uid": u["uid"], "name": u["name"], "spans": []})
        d["spans"] += u["spans"]
    return list(by.values())


def schedule(clips: List[dict], latency: List[float]) -> List[float]:
    """Arrival of each clip's text: sent when ready, at least 3.1 s after the one before and
    within 20 a minute (the ledger's pacing), answered after its latency."""
    sent: List[float] = []
    out = []
    for c, lat in zip(clips, latency):
        t = c["ready"]
        if sent:
            t = max(t, sent[-1] + 3.1)
        window = [x for x in sent if x > t - 60]
        if len(window) >= 20:
            t = window[-20] + 60.5
        sent.append(t)
        out.append(t + lat)
    return out


def lags(clips: List[dict], arrive: List[float]) -> List[float]:
    out = []
    for t, c in zip(arrive, clips):
        for u in c["items"]:
            for s, e in u["spans"]:
                k = s / SR + 1.0
                while k < e / SR:
                    out.append(t - k)
                    k += 1.0
                out.append(t - e / SR)
    return out


_UTTS: Dict[str, tuple] = {}


def call_utts(call: Path):
    """The call's speaker tracks, utterances and length, loaded once per process."""
    k = str(call)
    if k not in _UTTS:
        tracks = speaker_tracks(call)
        utts = []
        for uid, (name, track) in tracks.items():
            utts += utterances(vad_spans(track, LIVE_VAD), uid, name)
        _UTTS[k] = (tracks, utts, max(t.size for _n, t in tracks.values()) / SR)
    return _UTTS[k]


def call_clips(call: Path, p: Policy):
    tracks, utts, dur = call_utts(call)
    return tracks, batch([dict(u) for u in utts], p), dur


def billed(clips, p: Policy) -> List[float]:
    return [max(10.0, audio_len(c["items"], p.gap)) for c in clips]


def summary(clips, dur, p: Policy, latency: Optional[List[float]] = None) -> dict:
    lat = latency or [LATENCY] * len(clips)
    lg = lags(clips, schedule(clips, lat))
    b = billed(clips, p)
    q = lambda xs, k: round(float(np.percentile(xs, k)), 2)  # noqa: E731
    return {
        "requests": len(clips), "billed_sec": round(sum(b), 1), "audio_sec": round(sum(audio_len(c["items"], p.gap) for c in clips), 1), "call_sec": round(dur, 1),
        "lag_p50": q(lg, 50), "lag_p90": q(lg, 90), "lag_n": len(lg), "lag_sum": round(float(np.sum(lg)), 1),
        "multi_speaker_clips": sum(1 for c in clips if len({u["uid"] for u in c["items"]}) > 1),
    }


def totals(rows: List[dict]) -> dict:
    hours = sum(r["call_sec"] for r in rows) / 3600
    req = sum(r["requests"] for r in rows) / hours
    bil = sum(r["billed_sec"] for r in rows) / hours
    return {
        "req_per_call_hour": round(req), "billed_per_call_hour": round(bil),
        "call_hours_per_day": round(min(2000 / req, 28800 / bil), 2), "binds": "requests" if 2000 / req < 28800 / bil else "audio",
        "fits_hourly_cap": bil <= 7200,
    }


def run_plan(a) -> None:
    for spec in a.policy:
        p = Policy.parse(spec)
        rows = []
        for c in a.calls:
            _t, clips, dur = call_clips(Path(c), p)
            rows.append({"call": Path(c).name, **summary(clips, dur, p)})
        pooled = []
        for c in a.calls:
            _t, clips, _d = call_clips(Path(c), p)
            pooled += lags(clips, schedule(clips, [LATENCY] * len(clips)))
        out = {"policy": spec, **totals(rows), "lag_p50": round(float(np.percentile(pooled, 50)), 2), "lag_p90": round(float(np.percentile(pooled, 90)), 2), "calls": rows}
        print(json.dumps(out) if a.json else f"{spec:55s} req/h {out['req_per_call_hour']:4d}  billed/h {out['billed_per_call_hour']:5d}  call-h/day {out['call_hours_per_day']:5.2f} ({out['binds']})  lag p50 {out['lag_p50']:5.2f} p90 {out['lag_p90']:5.2f}", flush=True)


# ---------- sending ----------


def run_live(a) -> None:
    from meeting_asr.groq import GroqClient, RateLedger, pack, prompt_with_context, split_words

    p = Policy.parse(a.policy)
    call = Path(a.call)
    out = Path(a.out)
    out.mkdir(parents=True, exist_ok=True)
    ledger = RateLedger(str(groq_asr.GROQ_DIR / "bucket.json"))
    client = GroqClient(ledger)
    log = open(groq_asr.GROQ_DIR / "requests.jsonl", "a")
    tag = {"t": ""}
    client.on_reply = lambda rec: (log.write(json.dumps({"ts": round(time.time(), 3), "time": time.strftime("%H:%M:%S"), "tag": tag["t"], **rec}) + "\n"), log.flush())
    base = groq_asr.prompt_text("vocab")
    tracks, clips, dur = call_clips(call, p)
    lines, lat, recs = [], [], []
    context: Dict[str, str] = {}
    done = out / "partial.jsonl"
    cached = {}
    if done.exists():  # resume after an interruption
        for l in done.read_text().split("\n"):
            if l.strip():
                r = json.loads(l)
                cached[r["i"]] = r
    for i, c in enumerate(clips):
        parts = parts_of(c)
        if i in cached:
            r = cached[i]
        else:
            pieces = [(d["uid"], [tracks[d["uid"]][1][s:e] for s, e in d["spans"]]) for d in parts]
            audio, layout = pack(pieces, join_gap=0.3, speaker_gap=p.gap)
            ckey = parts[0]["uid"] if p.mode == "spk" else "*"
            prompt = prompt_with_context(base, context.get(ckey, "")) if p.ctx else base
            tag["t"] = f"policy:{call.name}:{i}"
            reply = client.transcribe(audio, a.model, a.language, prompt, words=len(layout) > 1, max_wait=3600)
            texts = split_words(reply.body, layout)
            raw = {k: reply.body.get(k) for k in ("text", "language", "segments", "words")}
            r = {"i": i, "texts": texts, "layout": [[x.key, x.c0, x.c1] for x in layout], "raw": raw, "latency": round(reply.latency, 3), "billed": reply.billed_sec, "waited": round(reply.waited, 1), "language": reply.body.get("language"), "prompt_len": len(prompt or "")}
            with open(done, "a") as f:
                f.write(json.dumps(r, ensure_ascii=False) + "\n")
        texts = r["texts"]
        ckey = parts[0]["uid"] if p.mode == "spk" else "*"
        context[ckey] = " ".join(texts.get(d["uid"], "") for d in parts).strip() or context.get(ckey, "")
        lat.append(r["latency"])
        recs.append(r)
        for d in parts:
            lines.append({"t": round(d["spans"][0][0] / SR, 2), "end": round(d["spans"][-1][1] / SR, 2), "speaker": d["name"], "name": d["name"], "text": texts.get(d["uid"], ""), "language": r.get("language"), "clip": i})
        print(f"{i + 1}/{len(clips)} {'+'.join(d['name'] for d in parts)} {audio_len(c['items'], p.gap):.1f}s -> {r['latency']:.2f}s {' | '.join(texts.values())[:80]}", flush=True)
    s = summary(clips, dur, p, lat)
    lat_arr = np.array(lat)
    timing = {"policy": a.policy, "model": a.model, "language": a.language, "call": call.name, **s,
              "latency": {"p50": round(float(np.percentile(lat_arr, 50)), 3), "p90": round(float(np.percentile(lat_arr, 90)), 3), "max": round(float(lat_arr.max()), 3)},
              "req_per_call_hour": round(len(clips) / dur * 3600, 1), "billed_per_call_hour": round(s["billed_sec"] / dur * 3600, 1)}
    (out / "live.jsonl").write_text("".join(json.dumps(l, ensure_ascii=False) + "\n" for l in lines), encoding="utf-8")
    (out / "live-timing.json").write_text(json.dumps(timing, indent=1))
    print(json.dumps(timing))


# ---------- grading ----------


def attribution(ref: List[dict], hyp: List[dict]) -> dict:
    """Words in the right place but under the wrong speaker: the script and the transcript, all
    speakers in time order, aligned word by word (consonant keys); a matched word whose speakers
    differ is misattributed."""
    import score

    rw = [(r["speaker"], w) for r in sorted(ref, key=lambda r: r["start"]) for w in score.key(r["text"]).split()]
    hw = [(h["speaker"], w) for h in sorted(hyp, key=lambda h: h["start"]) for w in score.key(h["text"]).split()]
    sm = difflib.SequenceMatcher(None, [w for _s, w in rw], [w for _s, w in hw], autojunk=False)
    matched = wrong = 0
    for blk in sm.get_matching_blocks():
        for k in range(blk.size):
            matched += 1
            wrong += rw[blk.a + k][0] != hw[blk.b + k][0]
    return {"matched": matched, "misattributed": wrong}


def run_grade(a) -> None:
    import grade

    for d in a.runs:
        d = Path(d)
        rows = []
        for call in CALLS:
            f = d / call / "live.jsonl"
            if not f.exists():
                continue
            key = json.loads((HERE / "keys" / f"{call}.json").read_text(encoding="utf-8"))
            ref = grade.load_jsonl(Path(a.calls) / call / "lines.jsonl")
            hyp = grade.hyp_lines(f)
            g = grade.grade_transcript(key, ref, hyp)
            att = attribution(ref, hyp)
            t = json.loads((d / call / "live-timing.json").read_text()) if (d / call / "live-timing.json").exists() else {}
            rows.append({"call": call, "facts": g["facts_kept"], "of": g["facts"], "wer": g["wer"], "wer_key": g["wer_key"], "cer_hindi": g["cer_hindi"], "lost": g["lost"], **att, **{k: t.get(k) for k in ("requests", "billed_sec", "call_sec", "lag_p50", "lag_p90", "lag_n", "lag_sum")}})
        if not rows:
            continue
        hi = [r["cer_hindi"] for r in rows if r["call"] != "m3-customer"]
        agg = {
            "run": d.name, "calls": len(rows), "facts": sum(r["facts"] for r in rows), "of": sum(r["of"] for r in rows),
            "wer": round(100 * float(np.mean([r["wer"] for r in rows])), 1), "wer_key": round(100 * float(np.mean([r["wer_key"] for r in rows])), 1),
            "cer_hindi": round(100 * float(np.mean(hi)), 1) if hi else None,
            "misattributed": sum(r["misattributed"] for r in rows), "matched": sum(r["matched"] for r in rows),
        }
        if all(r.get("requests") and r.get("call_sec") for r in rows):
            agg.update(totals(rows))
        print(json.dumps({**agg, "per_call": rows}, ensure_ascii=False) if a.json else json.dumps(agg))


def scaled(p: Policy, f: float) -> Policy:
    """The policy with its waits and minimum speech stretched by f (src/voice/clipper.ts)."""
    from dataclasses import replace

    return replace(p, wait=p.wait * f, tw=p.tw * f, min=min(p.min * f, p.max * 0.75))


def run_day(a) -> None:
    """
    Whole days of calls against the free tier's buckets (refilling continuously): for each number
    of call-hours a day, run 7 days of back-to-back one-hour calls from 09:00, with the clip
    policy stretched by the budget left (ASR_GROQ_STRETCH) and the model chain (turbo, then
    large-v3). Reports, over days 3 to 7, the minutes that would go to the local fallback and the
    share of call time at each stretch. Rates per stretch come from the plan of the given calls.
    """
    base = Policy.parse(a.policy)
    table = sorted(((float(x.split(":")[0]), float(x.split(":")[1])) for x in a.stretch.split(",")), reverse=True)
    rates = {}
    for _lvl, f in table:
        if f in rates:
            continue
        p = scaled(base, f)
        rows, pooled = [], []
        for c in a.calls:
            _t, clips, dur = call_clips(Path(c), p)
            rows.append({"call": Path(c).name, **summary(clips, dur, p)})
            pooled += lags(clips, schedule(clips, [LATENCY] * len(clips)))
        t = totals(rows)
        rates[f] = (t["req_per_call_hour"], t["billed_per_call_hour"], round(float(np.percentile(pooled, 50)), 1), round(float(np.percentile(pooled, 90)), 1))
        print(json.dumps({"stretch": f, "req_per_call_hour": rates[f][0], "billed_per_call_hour": rates[f][1], "lag_p50": rates[f][2], "lag_p90": rates[f][3]}), flush=True)
    for chain in (["turbo"], ["turbo", "large-v3"]):
        for fixed in (None, 1.0):
            for hours in range(3, 25):
                if fixed and len(chain) > 1:
                    continue
                b = {m: {"rpd": 2000.0, "asd": 28800.0} for m in chain}
                local = 0
                at: Dict[float, int] = {}
                served: Dict[str, int] = {}
                for day in range(7):
                    for minute in range(24 * 60):
                        for m in chain:
                            b[m]["rpd"] = min(2000.0, b[m]["rpd"] + 2000 / 1440)
                            b[m]["asd"] = min(28800.0, b[m]["asd"] + 28800 / 1440)
                        t = (minute - 9 * 60) % (24 * 60)
                        if t >= hours * 60:
                            continue
                        lvl = sum(min(b[m]["rpd"] / 2000, b[m]["asd"] / 28800) for m in chain) / len(chain)
                        f = fixed or next((f for at_lvl, f in table if lvl >= at_lvl), table[-1][1])
                        r, s = rates[f][0] / 60, rates[f][1] / 60
                        for m in chain:
                            if b[m]["rpd"] - r >= 40 and b[m]["asd"] - s >= 576:
                                b[m]["rpd"] -= r
                                b[m]["asd"] -= s
                                if day >= 2:
                                    served[m] = served.get(m, 0) + 1
                                break
                        else:
                            if day >= 2:
                                local += 1
                        if day >= 2:
                            at[f] = at.get(f, 0) + 1
                tot = sum(at.values())
                print(json.dumps({"chain": "+".join(chain), "clips": "fixed" if fixed else "adaptive", "call_hours_per_day": hours, "local_min_per_day": round(local / 5, 1), "share_by_stretch": {str(k): round(v / tot, 2) for k, v in sorted(at.items())}, "share_by_model": {k: round(v / tot, 2) for k, v in served.items()}}), flush=True)
                if local / 5 > 30:
                    break


def run_table(a) -> None:
    """One row per run: name=dir=policy. Requests and billed seconds from the policy's clips on
    the four calls, lag pooled over every second of speech with each clip's measured latency
    (partial.jsonl; 0.35 s where a run has none), and the grades."""
    import grade

    for item in a.runs:
        name, d, spec = item.split("=", 2)
        p = Policy.parse(spec)
        rows, pooled = [], []
        facts = of = mis = matched = 0
        wer, wkey, hi = [], [], []
        for call in CALLS:
            cdir = Path(d) / call
            _t, clips, dur = call_clips(Path(a.calls) / call, p)
            lat = [LATENCY] * len(clips)
            part = cdir / "partial.jsonl"
            if part.exists():
                got = {json.loads(l)["i"]: json.loads(l)["latency"] for l in part.read_text().split("\n") if l.strip()}
                if len(got) == len(clips):
                    lat = [got[i] for i in range(len(clips))]
            rows.append({"call": call, **summary(clips, dur, p, lat)})
            pooled += lags(clips, schedule(clips, lat))
            hyp = cdir / "live.jsonl"
            if hyp.exists():
                key = json.loads((HERE / "keys" / f"{call}.json").read_text(encoding="utf-8"))
                ref = grade.load_jsonl(Path(a.calls) / call / "lines.jsonl")
                h = grade.hyp_lines(hyp)
                g = grade.grade_transcript(key, ref, h)
                at = attribution(ref, h)
                facts += g["facts_kept"]
                of += g["facts"]
                mis += at["misattributed"]
                matched += at["matched"]
                wer.append(g["wer"])
                wkey.append(g["wer_key"])
                if call != "m3-customer":
                    hi.append(g["cer_hindi"])
        t = totals(rows)
        out = {"run": name, "policy": spec, **t, "lag_p50": round(float(np.percentile(pooled, 50)), 1), "lag_p90": round(float(np.percentile(pooled, 90)), 1),
               "facts": f"{facts}/{of}" if of else None, "wer": round(100 * float(np.mean(wer)), 1) if wer else None, "wer_key": round(100 * float(np.mean(wkey)), 1) if wkey else None,
               "cer_hindi": round(100 * float(np.mean(hi)), 1) if hi else None, "misattributed": f"{mis}/{matched}" if matched else None, "graded_calls": len(wer)}
        print(json.dumps(out), flush=True)


def main() -> None:
    ap = argparse.ArgumentParser()
    sub = ap.add_subparsers(dest="cmd", required=True)
    pl = sub.add_parser("plan")
    pl.add_argument("--policy", action="append", required=True)
    pl.add_argument("--json", action="store_true")
    pl.add_argument("calls", nargs="+")
    r = sub.add_parser("run")
    r.add_argument("--policy", required=True)
    r.add_argument("--model", default="turbo", choices=["turbo", "large-v3"])
    r.add_argument("--language", default="en")
    r.add_argument("--call", required=True)
    r.add_argument("--out", required=True)
    d = sub.add_parser("day")
    d.add_argument("--policy", required=True)
    d.add_argument("--stretch", default="0.5:1,0.25:1.5,0:2")
    d.add_argument("calls", nargs="+")
    tb = sub.add_parser("table")
    tb.add_argument("--calls", default=str(Path.home() / "bake" / "calls"))
    tb.add_argument("runs", nargs="+", help="name=dir=policy")
    g = sub.add_parser("grade")
    g.add_argument("--calls", default=str(Path.home() / "bake" / "calls"))
    g.add_argument("--json", action="store_true")
    g.add_argument("runs", nargs="+")
    a = ap.parse_args()
    {"plan": run_plan, "run": run_live, "grade": run_grade, "day": run_day, "table": run_table}[a.cmd](a)


if __name__ == "__main__":
    main()
