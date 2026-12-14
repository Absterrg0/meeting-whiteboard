"""
Groq's hosted Whisper (whisper-large-v3-turbo, whisper-large-v3) as a bake-off candidate.

The key is read from GROQ_API_KEY in the environment and never written anywhere. Every request is
logged (time, model, billed audio seconds, latency, status, x-ratelimit-* headers) to
$BAKE/groq/requests.jsonl, and goes through a per-model ledger that keeps the free tier's limits
(per model: 20 requests a minute, 2,000 a day, 7,200 audio seconds an hour, 28,800 a day, each
request billed as at least 10 s) with a margin, across processes. A 429 waits and resumes.

Audio: each speaker's track rebuilt at 16 kHz from the call's Discord bursts (audio/<id>/0.pcm48,
48 kHz stereo s16le, resampled by ffmpeg) and cut by Silero VAD with the service's presets.

  live   per speaker, VAD segments batched into clips of up to 30 s of speech; a clip also closes
         30 s (call time) after its first segment starts, so no speech waits longer than that.
         Clips go out in the order they would be ready in a real call. Writes live.jsonl (one
         line per clip) and the latency, lag and request numbers in timing.json.
  final  after the call: per speaker, the VAD speech joined with 0.5 s gaps (the service's final
         pass also drops silence), cut into chunks of at most 15 min (under 25 MB as FLAC), sent
         with verbose_json; each returned segment goes back to its call time. Writes final.jsonl.
  plan   no requests: the clips, chunks and billed seconds each mode would use.

  GROQ_API_KEY=... python -I groq_asr.py final --call ~/bake/calls/m1-standup --model turbo \
      --language hi --prompt vocab --out ~/bake/runs/groq-turbo/m1-standup
"""
from __future__ import annotations

import argparse
import fcntl
import io
import json
import os
import subprocess
import sys
import time
import urllib.error
import urllib.request
import uuid
from pathlib import Path
from typing import Dict, List, Optional, Tuple

import numpy as np

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE.parents[2] / "asr"))
sys.path.insert(0, str(HERE))

SR = 16000
API = "https://api.groq.com/openai/v1/audio/transcriptions"
MODELS = {"turbo": "whisper-large-v3-turbo", "large-v3": "whisper-large-v3"}
# The free tier per model, and what this script allows itself (a margin under each).
LIMITS = {"rpm": 20, "rpd": 2000, "ash": 7200, "asd": 28800, "min_bill": 10.0}
ALLOW = {"rpm": 18, "rpd": 1900, "ash": 6900, "asd": 27500}
BAKE = Path(os.environ.get("BAKE", str(Path.home() / "bake")))
GROQ_DIR = BAKE / "groq"
LIVE_VAD = {"threshold": 0.5, "min_silence_duration_ms": 500, "speech_pad_ms": 200, "min_speech_duration_ms": 120}
FINAL_VAD = {"threshold": 0.5, "min_silence_duration_ms": 500, "speech_pad_ms": 250, "min_speech_duration_ms": 120}
CLIP_SEC = 30.0
CHUNK_SEC = 15 * 60.0
GAP_SEC = 0.5


# ---------- prompts ----------


def prompt_text(kind: str) -> Optional[str]:
    """none; service (the service's own code-mixed prompt line); vocab (that line plus the terms)."""
    if kind == "none":
        return None
    from meeting_asr.vocab import load_vocabulary

    v = load_vocabulary(str(HERE.parents[2] / "config" / "vocabulary.txt"))
    base = v.initial_prompt("") or ""
    if kind == "service":
        return base
    if kind == "vocab":
        return f"{base} Terms: {v.hotwords}."
    raise ValueError(kind)


# ---------- audio ----------


def speaker_tracks(call: Path) -> Dict[str, Tuple[str, np.ndarray]]:
    """userId -> (name, 16 kHz mono float32 track over the whole call)."""
    meta = json.loads((call / "meeting.json").read_text())
    out = {}
    for d in sorted((call / "audio").iterdir()):
        pcm = (d / "0.pcm48").read_bytes()
        conv = subprocess.run(
            ["ffmpeg", "-v", "error", "-f", "s16le", "-ar", "48000", "-ac", "2", "-i", "-", "-f", "f32le", "-ar", str(SR), "-ac", "1", "-"],
            input=pcm, capture_output=True, check=True,
        ).stdout
        x = np.frombuffer(conv, dtype=np.float32)
        bursts = [json.loads(l) for l in (d / "0.jsonl").read_text().split("\n") if l.strip()]
        end = max(b["start"] + b["bytes"] / 192000 for b in bursts)
        track = np.zeros(int(end * SR) + SR, dtype=np.float32)
        for b in bursts:
            seg = x[b["offset"] // 12 : (b["offset"] + b["bytes"]) // 12]
            s = int(round(b["start"] * SR))
            track[s : s + seg.size] = seg[: track.size - s]
        out[d.name] = (meta["speakers"][d.name]["name"], track)
    return out


def vad_spans(track: np.ndarray, vad: dict) -> List[Tuple[int, int]]:
    """Silero VAD spans (sample offsets), cached by the track's content and the VAD settings."""
    import hashlib

    from faster_whisper.vad import VadOptions, get_speech_timestamps

    h = hashlib.sha1(track.tobytes() + json.dumps(vad, sort_keys=True).encode()).hexdigest()[:16]
    cache = GROQ_DIR / "vad" / f"{h}.json"
    if cache.exists():
        return [tuple(x) for x in json.loads(cache.read_text())]
    spans = [(c["start"], c["end"]) for c in get_speech_timestamps(track, VadOptions(**vad))]
    cache.parent.mkdir(parents=True, exist_ok=True)
    cache.write_text(json.dumps(spans))
    return spans


def flac(audio: np.ndarray) -> bytes:
    import soundfile as sf

    buf = io.BytesIO()
    sf.write(buf, audio, SR, format="FLAC", subtype="PCM_16")
    return buf.getvalue()


# ---------- rate ledger ----------


class Ledger:
    """Per-model record of requests sent (time, billed seconds), shared by every process via a lock."""

    def __init__(self, model: str):
        GROQ_DIR.mkdir(parents=True, exist_ok=True)
        self.path = GROQ_DIR / f"ledger-{model}.jsonl"
        self.lock = GROQ_DIR / f"ledger-{model}.lock"

    def _entries(self) -> List[dict]:
        if not self.path.exists():
            return []
        return [json.loads(l) for l in self.path.read_text().split("\n") if l.strip()]

    def usage(self, now: Optional[float] = None) -> dict:
        now = now or time.time()
        e = self._entries()
        return {
            "req_min": sum(1 for x in e if now - x["ts"] < 60),
            "req_day": sum(1 for x in e if now - x["ts"] < 86400),
            "sec_hour": round(sum(x["billed"] for x in e if now - x["ts"] < 3600), 1),
            "sec_day": round(sum(x["billed"] for x in e if now - x["ts"] < 86400), 1),
        }

    def reserve(self, billed: float, tag: str) -> float:
        """Blocks until a request billed `billed` seconds fits every limit; returns seconds waited."""
        waited = 0.0
        while True:
            with open(self.lock, "w") as lk:
                fcntl.flock(lk, fcntl.LOCK_EX)
                now = time.time()
                e = self._entries()
                minute = sorted(x["ts"] for x in e if now - x["ts"] < 60)
                hour = sorted((x["ts"], x["billed"]) for x in e if now - x["ts"] < 3600)
                day = [x for x in e if now - x["ts"] < 86400]
                if len(day) + 1 > ALLOW["rpd"] or sum(x["billed"] for x in day) + billed > ALLOW["asd"]:
                    raise SystemExit(f"daily Groq limit would be passed ({len(day)} requests, {sum(x['billed'] for x in day):.0f} s today)")
                wait = 0.0
                # Groq counts bursts more tightly than a sliding minute: keep requests 3.1 s apart.
                if minute:
                    wait = max(wait, minute[-1] + 3.1 - now)
                if len(minute) + 1 > ALLOW["rpm"]:
                    wait = max(wait, minute[len(minute) - ALLOW["rpm"]] + 60.5 - now)
                used = sum(b for _t, b in hour)
                if used + billed > ALLOW["ash"]:
                    # wait until enough of the oldest seconds leave the hour window
                    need, acc = used + billed - ALLOW["ash"], 0.0
                    for t, b in hour:
                        acc += b
                        if acc >= need:
                            wait = max(wait, t + 3600.5 - now)
                            break
                if wait <= 0:
                    with open(self.path, "a") as f:
                        f.write(json.dumps({"ts": now, "billed": billed, "tag": tag}) + "\n")
                    return waited
            w = min(wait, 60.0)
            print(f"{time.strftime('%H:%M:%S')} pacing {MODELS.get(tag.split(':')[0], tag)}: wait {wait:.0f} s", file=sys.stderr, flush=True)
            time.sleep(w)
            waited += w


# ---------- one request ----------


def _multipart(fields: Dict[str, str], file_bytes: bytes) -> Tuple[bytes, str]:
    b = uuid.uuid4().hex
    parts = []
    for k, v in fields.items():
        parts.append(f'--{b}\r\nContent-Disposition: form-data; name="{k}"\r\n\r\n{v}\r\n'.encode())
    parts.append(f'--{b}\r\nContent-Disposition: form-data; name="file"; filename="audio.flac"\r\nContent-Type: audio/flac\r\n\r\n'.encode() + file_bytes + b"\r\n")
    parts.append(f"--{b}--\r\n".encode())
    return b"".join(parts), f"multipart/form-data; boundary={b}"


def transcribe(audio: np.ndarray, model: str, language: Optional[str], prompt: Optional[str], tag: str, ledger: Ledger) -> Tuple[dict, dict]:
    """One request (retried on 429 and 5xx). Returns (verbose_json response, request record)."""
    key = os.environ.get("GROQ_API_KEY")
    if not key:
        raise SystemExit("GROQ_API_KEY is not set")
    dur = audio.size / SR
    billed = max(LIMITS["min_bill"], dur)
    fields = {"model": MODELS[model], "response_format": "verbose_json", "temperature": "0", "timestamp_granularities[]": "segment"}
    if language:
        fields["language"] = language
    if prompt:
        fields["prompt"] = prompt
    body, ctype = _multipart(fields, flac(audio))
    assert len(body) < 25 * 1024 * 1024, "request over 25 MB"
    waited_total, attempt = 0.0, 0
    while True:
        attempt += 1
        waited_total += ledger.reserve(billed, f"{model}:{tag}")
        req = urllib.request.Request(API, data=body, method="POST", headers={"Authorization": f"Bearer {key}", "Content-Type": ctype, "User-Agent": "kakashi-bakeoff/1.0"})
        t0 = time.time()
        status, headers, payload = None, {}, None
        try:
            with urllib.request.urlopen(req, timeout=300) as r:
                status, headers, payload = r.status, dict(r.headers), r.read()
        except urllib.error.HTTPError as e:
            status, headers, payload = e.code, dict(e.headers or {}), e.read()
        except (urllib.error.URLError, TimeoutError, ConnectionError) as e:
            status, payload = -1, str(e).encode()
        latency = time.time() - t0
        rl = {k.lower(): v for k, v in headers.items() if k.lower().startswith("x-ratelimit") or k.lower() == "retry-after"}
        rec = {"ts": round(t0, 3), "time": time.strftime("%H:%M:%S", time.localtime(t0)), "model": MODELS[model], "tag": tag, "audio_sec": round(dur, 2), "billed_sec": billed, "bytes": len(body), "status": status, "latency": round(latency, 3), "attempt": attempt, "ratelimit": rl}
        with open(GROQ_DIR / "requests.jsonl", "a") as f:
            f.write(json.dumps(rec) + "\n")
        if status == 200:
            rec["waited"] = round(waited_total, 1)
            return json.loads(payload), rec
        if status == 429 or status == -1 or (status and status >= 500):
            ra = rl.get("retry-after")
            delay = float(ra) if ra and ra.replace(".", "").isdigit() else min(60.0, 5.0 * attempt)
            print(f"{time.strftime('%H:%M:%S')} {tag}: HTTP {status}, waiting {delay:.0f} s: {payload[:200]!r}", file=sys.stderr, flush=True)
            time.sleep(delay)
            waited_total += delay
            if attempt < 30:
                continue
        raise RuntimeError(f"Groq HTTP {status}: {payload[:500]!r}")


# ---------- live ----------


def live_clips(spans: List[Tuple[int, int]], clip_sec: float = CLIP_SEC, max_wait: float = CLIP_SEC, turn_gap: Optional[float] = None) -> List[dict]:
    """
    Batches one speaker's VAD spans into clips. A clip closes when the next span would take it
    past `clip_sec` of speech, when the next span starts more than `max_wait` after the clip's
    first span started, or (turn_gap) after that much silence. `ready` is when a real-time
    client could send it: 0.5 s after its last speech (VAD's silence), or at the max_wait timer.
    """
    clips: List[dict] = []
    cur: List[Tuple[int, int]] = []

    def close(next_start: Optional[float]):
        first, last_end = cur[0][0] / SR, cur[-1][1] / SR
        ready = last_end + 0.5
        if next_start is not None and next_start > first + max_wait:
            ready = max(ready, min(next_start, first + max_wait))
        clips.append({"spans": list(cur), "start": first, "end": last_end, "ready": ready, "speech": sum(e - s for s, e in cur) / SR})

    for s, e in spans:
        if cur:
            speech = sum(b - a for a, b in cur) / SR
            gap = s / SR - cur[-1][1] / SR
            if speech + (e - s) / SR > clip_sec or s / SR - cur[0][0] / SR > max_wait or (turn_gap is not None and gap > turn_gap):
                close(s / SR)
                cur = []
        cur.append((s, e))
    if cur:
        close(None)
    return clips


def clip_audio(track: np.ndarray, spans: List[Tuple[int, int]]) -> np.ndarray:
    gap = np.zeros(int(0.3 * SR), dtype=np.float32)
    parts: List[np.ndarray] = []
    for s, e in spans:
        if parts:
            parts.append(gap)
        parts.append(track[s:e])
    return np.concatenate(parts)


def schedule(ready: List[float], latency: List[float], rpm: int = LIMITS["rpm"]) -> List[float]:
    """When each clip's text would arrive in a real call: sent at `ready`, or later if the
    per-minute request limit is full, answered after its measured latency (requests may overlap)."""
    sent: List[float] = []
    out = []
    for r, lat in zip(ready, latency):
        t = r
        window = [x for x in sent if x > t - 60]
        while len(window) >= rpm:
            t = window[len(window) - rpm] + 60
            window = [x for x in sent if x > t - 60]
        sent.append(t)
        out.append(t + lat)
    return out


def run_live(a) -> None:
    call = Path(a.call)
    out = Path(a.out)
    out.mkdir(parents=True, exist_ok=True)
    ledger = Ledger(a.model)
    prompt = prompt_text(a.prompt)
    tracks = speaker_tracks(call)
    clips = []
    for uid, (name, track) in tracks.items():
        for c in live_clips(vad_spans(track, LIVE_VAD), clip_sec=a.clip_sec, max_wait=a.clip_sec):
            clips.append({**c, "uid": uid, "name": name})
    clips.sort(key=lambda c: c["ready"])
    lines, lat, recs = [], [], []
    for i, c in enumerate(clips):
        audio = clip_audio(tracks[c["uid"]][1], c["spans"])
        resp, rec = transcribe(audio, a.model, a.language, prompt, f"live:{call.name}:{i}", ledger)
        text = (resp.get("text") or "").strip()
        lat.append(rec["latency"])
        recs.append(rec)
        lines.append({"t": round(c["start"], 2), "end": round(c["end"], 2), "speaker": c["name"], "name": c["name"], "text": text, "language": resp.get("language")})
        print(f"{rec['time']} {i + 1}/{len(clips)} {c['name']} {c['speech']:.1f}s -> {rec['latency']:.2f}s {text[:70]}", flush=True)
    arrive = schedule([c["ready"] for c in clips], lat)
    lag_last = [t - c["end"] for t, c in zip(arrive, clips)]
    lag_first = [t - (c["spans"][0][1] / SR) for t, c in zip(arrive, clips)]
    # every VAD segment: from the end of that speech to its text arriving (weighted by segments)
    lag_span = [t - e / SR for t, c in zip(arrive, clips) for _s, e in c["spans"]]
    lag_word = speech_lags(arrive, clips)
    dur = max(t.size for _n, t in tracks.values()) / SR
    q = lambda xs, p: round(float(np.percentile(xs, p)), 2) if xs else None  # noqa: E731
    turn = sum(len(live_clips(vad_spans(t, LIVE_VAD), max_wait=CLIP_SEC, turn_gap=2.0)) for _n, t in tracks.values())
    timing = {
        "candidate": f"groq-{a.model}", "model": MODELS[a.model], "language": a.language, "prompt": a.prompt, "call": call.name, "audioSec": round(dur, 1),
        "mode": "live", "requests": len(clips), "requests_per_call_hour": round(len(clips) / (dur / 3600), 1),
        "speech_sec": round(sum(c["speech"] for c in clips), 1), "billed_sec": round(sum(r["billed_sec"] for r in recs), 1),
        "billed_per_call_hour": round(sum(r["billed_sec"] for r in recs) / (dur / 3600), 1),
        "latency": {"p50": q(lat, 50), "p90": q(lat, 90), "max": round(max(lat), 2), "mean": round(float(np.mean(lat)), 3)},
        "lag_end_of_clip": {"p50": q(lag_last, 50), "p90": q(lag_last, 90), "max": round(max(lag_last), 2)},
        "lag_first_speech": {"p50": q(lag_first, 50), "p90": q(lag_first, 90), "max": round(max(lag_first), 2)},
        "lag_per_segment": {"p50": q(lag_span, 50), "p90": q(lag_span, 90), "mean": round(float(np.mean(lag_span)), 2)},
        "lag_per_speech_sec": {"p50": q(lag_word, 50), "p90": q(lag_word, 90), "mean": round(float(np.mean(lag_word)), 2)},
        "clip_sec": a.clip_sec,
        "turn_policy_requests": turn,
        "retries": sum(r["attempt"] - 1 for r in recs), "paced_sec": round(sum(r.get("waited", 0) for r in recs), 1),
    }
    (out / "live.jsonl").write_text("".join(json.dumps(l, ensure_ascii=False) + "\n" for l in lines), encoding="utf-8")
    (out / "live-timing.json").write_text(json.dumps(timing, indent=1))
    print(json.dumps(timing))


# ---------- after the call ----------


def final_chunks(spans: List[Tuple[int, int]], chunk_sec: float = CHUNK_SEC) -> List[List[Tuple[int, int]]]:
    chunks: List[List[Tuple[int, int]]] = [[]]
    size = 0.0
    for s, e in spans:
        d = (e - s) / SR + GAP_SEC
        if chunks[-1] and size + d > chunk_sec:
            chunks.append([])
            size = 0.0
        chunks[-1].append((s, e))
        size += d
    return [c for c in chunks if c]


def run_final(a) -> None:
    call = Path(a.call)
    out = Path(a.out)
    out.mkdir(parents=True, exist_ok=True)
    ledger = Ledger(a.model)
    prompt = prompt_text(a.prompt)
    tracks = speaker_tracks(call)
    lines, recs = [], []
    t_start = time.time()
    for uid, (name, track) in tracks.items():
        for k, chunk in enumerate(final_chunks(vad_spans(track, FINAL_VAD))):
            gap = np.zeros(int(GAP_SEC * SR), dtype=np.float32)
            parts, where, pos = [], [], 0.0  # where: (concat start, concat end, call start)
            for s, e in chunk:
                parts += [track[s:e], gap]
                d = (e - s) / SR
                where.append((pos, pos + d, s / SR))
                pos += d + GAP_SEC
            audio = np.concatenate(parts)
            resp, rec = transcribe(audio, a.model, a.language, prompt, f"final:{call.name}:{name}:{k}", ledger)
            recs.append(rec)
            for seg in resp.get("segments") or []:
                text = (seg.get("text") or "").strip()
                if not text:
                    continue
                mid = (seg["start"] + seg["end"]) / 2
                w = min(where, key=lambda x: 0 if x[0] <= mid <= x[1] + GAP_SEC else min(abs(mid - x[0]), abs(mid - x[1])))
                t0 = w[2] + max(0.0, min(seg["start"], w[1]) - w[0])
                t1 = w[2] + max(0.0, min(seg["end"], w[1]) - w[0])
                lines.append({"t": round(t0, 2), "end": round(max(t0, t1), 2), "speaker": name, "name": name, "text": text, "language": resp.get("language")})
            print(f"{rec['time']} {name} chunk {k}: {audio.size / SR:.0f}s, {rec['bytes'] / 1e6:.1f} MB -> {rec['latency']:.2f}s", flush=True)
    lines.sort(key=lambda l: l["t"])
    dur = max(t.size for _n, t in tracks.values()) / SR
    timing = {
        "candidate": f"groq-{a.model}", "model": MODELS[a.model], "language": a.language, "prompt": a.prompt, "call": call.name, "audioSec": round(dur, 1),
        "mode": "final", "requests": len(recs), "audio_sent_sec": round(sum(r["audio_sec"] for r in recs), 1), "billed_sec": round(sum(r["billed_sec"] for r in recs), 1),
        "max_mb": round(max(r["bytes"] for r in recs) / 1e6, 2), "latency_sum": round(sum(r["latency"] for r in recs), 2),
        "latency_max": round(max(r["latency"] for r in recs), 2), "wall_sec": round(time.time() - t_start, 1),
        "retries": sum(r["attempt"] - 1 for r in recs), "paced_sec": round(sum(r.get("waited", 0) for r in recs), 1),
    }
    (out / "final.jsonl").write_text("".join(json.dumps(l, ensure_ascii=False) + "\n" for l in lines), encoding="utf-8")
    (out / "final-timing.json").write_text(json.dumps(timing, indent=1))
    print(json.dumps(timing))


def run_track(a) -> None:
    """The service's own final pass (Engine.transcribe_track: speech joined into chunks of up to
    24 s, FINAL preset) on Groq, with each speaker's live-VAD segments as the utterances (the
    replay's utterances come from the bot's segmenter instead). Writes final.jsonl."""
    import engines
    from meeting_asr.presets import FINAL

    call = Path(a.call)
    out = Path(a.out)
    out.mkdir(parents=True, exist_ok=True)
    eng = engines.build(f"groq-{a.model}" + (f"-{a.language}" if a.language else ""), "", 1, str(HERE.parents[2] / "config" / "vocabulary.txt"))
    lines = []
    t0 = time.time()
    for uid, (name, track) in speaker_tracks(call).items():
        utts = [(s / SR, track[s:e]) for s, e in vad_spans(track, LIVE_VAD)]
        for l in eng.transcribe_track(utts, FINAL):
            lines.append({"t": l["start"], "end": l["end"], "speaker": name, "name": name, "text": l["text"], "language": l["language"]})
    lines.sort(key=lambda l: l["t"])
    (out / "final.jsonl").write_text("".join(json.dumps(l, ensure_ascii=False) + "\n" for l in lines), encoding="utf-8")
    (out / "final-timing.json").write_text(json.dumps({"call": call.name, "mode": "service final pass on VAD utterances", "wall_sec": round(time.time() - t0, 1), "lines": len(lines)}))
    print(call.name, len(lines), "lines")


def run_plan(a) -> None:
    for c in a.calls:
        tracks = speaker_tracks(Path(c))
        for cs in a.clip_sec:
            cl = [live_clips(vad_spans(t, LIVE_VAD), clip_sec=cs, max_wait=cs) for _n, t in tracks.values()]
            dur = max(t.size for _n, t in tracks.values()) / SR
            n = sum(len(x) for x in cl)
            b = sum(max(LIMITS["min_bill"], x["speech"] + 0.3 * (len(x["spans"]) - 1)) for xs in cl for x in xs)
            print(json.dumps({"call": Path(c).name, "clip_sec": cs, "requests": n, "billed": round(b), "req_per_call_hour": round(n / dur * 3600), "billed_per_call_hour": round(b / dur * 3600)}), flush=True)
        live = [live_clips(vad_spans(t, LIVE_VAD)) for _n, t in tracks.values()]
        turn = [live_clips(vad_spans(t, LIVE_VAD), turn_gap=2.0) for _n, t in tracks.values()]
        fin = [final_chunks(vad_spans(t, FINAL_VAD)) for _n, t in tracks.values()]
        bill = lambda cl: sum(max(LIMITS["min_bill"], x["speech"] + 0.3 * (len(x["spans"]) - 1)) for x in cl)  # noqa: E731
        fsec = sum(sum((e - s) / SR + GAP_SEC for s, e in ch) for chs in fin for ch in chs)
        print(json.dumps({
            "call": Path(c).name,
            "live_requests": sum(len(x) for x in live), "live_billed": round(sum(bill(x) for x in live)),
            "turn_requests": sum(len(x) for x in turn), "turn_billed": round(sum(bill(x) for x in turn)),
            "final_requests": sum(len(x) for x in fin), "final_sec": round(fsec),
        }), flush=True)


def speech_lags(arrive: List[float], clips: List[dict]) -> List[float]:
    """For every second of speech: from when it was said to when its text arrived."""
    out = []
    for t, c in zip(arrive, clips):
        for s, e in c["spans"]:
            k = s / SR + 1.0
            while k < e / SR:
                out.append(t - k)
                k += 1.0
            out.append(t - e / SR)
    return out


def run_relag(a) -> None:
    """Adds the per-segment lags to a live run made before they were measured, from the
    latencies in requests.jsonl (the first successful request with each live:<call>:<i> tag of
    the model). No requests are sent."""
    call = Path(a.call)
    t = json.loads((Path(a.out) / "live-timing.json").read_text())
    tracks = speaker_tracks(call)
    clips = []
    for uid, (name, track) in tracks.items():
        clips += live_clips(vad_spans(track, LIVE_VAD), clip_sec=a.clip_sec, max_wait=a.clip_sec)
    clips.sort(key=lambda c: c["ready"])
    first: Dict[str, float] = {}
    for l in (GROQ_DIR / "requests.jsonl").read_text().split("\n"):
        if l.strip():
            r = json.loads(l)
            if r["model"] == MODELS[a.model] and r["status"] == 200 and r["tag"].startswith(f"live:{call.name}:") and a.after <= r["time"] < a.before:
                first.setdefault(r["tag"], r["latency"])
    lat = [first[f"live:{call.name}:{i}"] for i in range(len(clips))]
    assert len(clips) == t["requests"], (len(clips), t["requests"])
    arrive = schedule([c["ready"] for c in clips], lat)
    lag_span = [x - e / SR for x, c in zip(arrive, clips) for _s, e in c["spans"]]
    lag_word = speech_lags(arrive, clips)
    q = lambda xs, p: round(float(np.percentile(xs, p)), 2)  # noqa: E731
    t["lag_per_segment"] = {"p50": q(lag_span, 50), "p90": q(lag_span, 90), "mean": round(float(np.mean(lag_span)), 2)}
    t["lag_per_speech_sec"] = {"p50": q(lag_word, 50), "p90": q(lag_word, 90), "mean": round(float(np.mean(lag_word)), 2)}
    t["clip_sec"] = a.clip_sec
    (Path(a.out) / "live-timing.json").write_text(json.dumps(t, indent=1))
    print(call.name, t["lag_per_speech_sec"])


def main() -> None:
    ap = argparse.ArgumentParser()
    sub = ap.add_subparsers(dest="cmd", required=True)
    for name in ("live", "final", "track"):
        p = sub.add_parser(name)
        p.add_argument("--call", required=True)
        p.add_argument("--model", choices=list(MODELS), required=True)
        p.add_argument("--language", default=None, help="hi, en, or leave out (detect)")
        p.add_argument("--prompt", choices=["none", "service", "vocab"], default="none")
        p.add_argument("--out", required=True)
        p.add_argument("--clip-sec", type=float, default=CLIP_SEC, help="live: most speech per clip, and the longest any speech waits")
    p = sub.add_parser("plan")
    p.add_argument("--clip-sec", type=float, nargs="+", default=[CLIP_SEC])
    p.add_argument("calls", nargs="+")
    u = sub.add_parser("usage")
    rl = sub.add_parser("relag")
    rl.add_argument("--call", required=True)
    rl.add_argument("--model", choices=list(MODELS), required=True)
    rl.add_argument("--clip-sec", type=float, default=CLIP_SEC)
    rl.add_argument("--out", required=True)
    rl.add_argument("--after", default="00:00:00", help="only requests at or after this time (HH:MM:SS, today)")
    rl.add_argument("--before", default="99:99:99")
    a = ap.parse_args()
    if a.cmd == "usage":
        for m in MODELS:
            print(m, json.dumps(Ledger(m).usage()))
        return
    {"live": run_live, "final": run_final, "track": run_track, "plan": run_plan, "relag": run_relag}[a.cmd](a)


if __name__ == "__main__":
    main()
