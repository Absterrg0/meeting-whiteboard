"""
Fabricated Discord calls for the ASR bake-off: one script (meetings/<id>.txt) -> one track per
speaker, as Discord delivers it.

    python -I bench/asr/bakeoff/make_audio.py --meeting bench/asr/bakeoff/meetings/m1-standup.txt --out out/bakeoff/calls

Per line: edge-tts (Microsoft neural voices, hi-IN and en-IN; only the script's text is sent) with
the speaker's voice, rate and pitch. edge-tts has two hi-IN voices (Madhur, Swara), so people are
told apart by pitch and rate; en-IN voices are only for people who say no Hindi word. Then, per speaker:
  - level: the speaker's gain in dB (laptop mics differ);
  - noise: "room" (pink noise about 32 dB under the voice) or "keyboard" (clicks, 3 to 6 a second,
    in some lines), only while the speaker transmits;
  - transmit bursts: Discord sends packets only while the client's voice gate is open, so each line
    is cut into bursts at its own pauses of 350 ms or more (with 120 ms of hangover). Each burst
    becomes one stretch of 20 ms frames in the replay, at its time in the call;
  - Opus: the whole track is encoded with libopus at 64 kbps, 48 kHz (Discord's default voice
    bitrate) and decoded back to 48 kHz stereo s16le, which is what the bot's decoder produces.
    The replay (replay.ts) then downsamples with the bot's own Downsampler48to16.
Timing: a line starts after the previous line ends plus a pause (0.35 to 1.1 s, seeded), or as
the script says: "(-0.6)" starts 0.6 s before the previous line ends. When the interrupted line
ends with a dash, its audio is cut 0.5 s after the interruption starts (the speaker stops).

Writes <out>/<id>/: meeting.json (speakers, as voice-replay reads it), audio/<userId>/0.pcm48
(48 kHz stereo s16le) with 0.jsonl ({start, offset, bytes} per burst), lines.jsonl (each line:
speaker, start, end, text: the reference), and mix.wav (all tracks summed, 16 kHz, for listening).
"""
from __future__ import annotations

import argparse
import asyncio
import hashlib
import json
import os
import random
import re
import subprocess
import sys
from dataclasses import dataclass
from pathlib import Path

import numpy as np

SR = 48000
FRAME = SR // 50  # 20 ms


@dataclass
class Person:
    name: str
    voice: str
    rate: str
    pitch: str
    gain_db: float
    noise: str
    user_id: str


@dataclass
class Line:
    speaker: str
    text: str
    gap: float | None  # seconds after the previous line ends; negative = overlap


def parse(path: Path):
    meta, people, lines = {}, {}, []
    body = False
    for raw in path.read_text(encoding="utf-8").splitlines():
        s = raw.strip()
        if not s or s.startswith("#"):
            continue
        if s == "---":
            body = True
            continue
        if not body:
            k, v = s.split(":", 1)
            if k == "person":
                f = [x.strip() for x in v.split("|")]
                opts = dict(x.split("=", 1) for x in f[2:])
                uid = f"91000000000000{len(people) + 1:04d}"
                people[f[0]] = Person(f[0], f[1], opts.get("rate", "+0%"), opts.get("pitch", "+0Hz"), float(opts.get("gain", 0)), opts.get("noise", "none"), uid)
            else:
                meta[k.strip()] = v.strip()
            continue
        m = re.match(r"^([^:(]+?)\s*(?:\(([-+−]?\d+(?:\.\d+)?)\))?\s*:\s*(.+)$", s)
        if not m:
            raise ValueError(f"bad line: {s}")
        gap = float(m.group(2).replace("−", "-")) if m.group(2) else None
        lines.append(Line(m.group(1).strip(), m.group(3).strip(), gap))
    return meta, people, lines


async def _tts(text: str, p: Person, mp3: Path) -> None:
    import edge_tts

    for attempt in range(8):
        try:
            await edge_tts.Communicate(text, p.voice, rate=p.rate, pitch=p.pitch).save(str(mp3))
            if mp3.stat().st_size > 1000:
                return
        except Exception as e:  # noqa: BLE001 - the service drops connections now and then
            print(f"  tts retry {attempt + 1} ({p.voice}): {type(e).__name__}", file=sys.stderr)
        await asyncio.sleep(2 + attempt * 3)
    raise RuntimeError(f"edge-tts failed for {p.voice}: {text[:40]}")


def tts(text: str, p: Person, cache: Path) -> np.ndarray:
    # The en-IN voices skip Devanagari without a sound (checked: Hindi forced on their output
    # gives no Hindi words, and the clip is shorter). Anyone who says a Hindi word needs a hi-IN voice.
    if re.search(r"[\u0900-\u097f]", text) and not p.voice.startswith("hi-IN"):
        raise ValueError(f"{p.name}: {p.voice} cannot read Devanagari: {text[:50]}")
    key = hashlib.sha1(f"{p.voice}|{p.rate}|{p.pitch}|{text}".encode()).hexdigest()[:16]
    mp3 = cache / f"{key}.mp3"
    if not mp3.exists() or mp3.stat().st_size < 1000:
        asyncio.run(_tts(text, p, mp3))
    pcm = subprocess.run(["ffmpeg", "-v", "error", "-i", str(mp3), "-f", "f32le", "-ac", "1", "-ar", str(SR), "-"], capture_output=True, check=True).stdout
    a = np.frombuffer(pcm, dtype=np.float32).copy()
    # Trim the TTS's own leading and trailing silence.
    act = np.flatnonzero(np.abs(a) > 0.01)
    if act.size:
        a = a[max(0, act[0] - SR // 50) : act[-1] + SR // 20]
    return a


def bursts(a: np.ndarray, min_pause=0.35, hang=0.12) -> list[tuple[int, int]]:
    """Where the client's voice gate is open: 20 ms frames above -42 dBFS, pauses under min_pause merged."""
    n = a.size // FRAME
    if n == 0:
        return []
    rms = np.sqrt(np.mean(a[: n * FRAME].reshape(n, FRAME) ** 2, axis=1) + 1e-12)
    on = 20 * np.log10(rms) > -42
    spans, i = [], 0
    while i < n:
        if on[i]:
            j = i
            while j < n and on[j]:
                j += 1
            spans.append([i, j])
            i = j
        else:
            i += 1
    merged: list[list[int]] = []
    for s in spans:
        if merged and (s[0] - merged[-1][1]) * 0.02 < min_pause:
            merged[-1][1] = s[1]
        else:
            merged.append(s)
    h = int(hang / 0.02)
    return [(max(0, s * FRAME - 2 * FRAME), min(a.size, (e + h) * FRAME)) for s, e in merged if (e - s) * 0.02 >= 0.1]


def pink(n: int, rng: np.random.Generator) -> np.ndarray:
    w = rng.standard_normal(n + 64)
    b = np.fft.rfft(w)
    f = np.arange(b.size) + 1.0
    x = np.fft.irfft(b / np.sqrt(f), n + 64)[:n]
    return (x / (np.std(x) + 1e-9)).astype(np.float32)


def keyboard(n: int, rng: np.random.Generator) -> np.ndarray:
    out = np.zeros(n, dtype=np.float32)
    t = 0
    while True:
        t += int(SR / rng.uniform(3, 6))
        if t >= n - SR // 50:
            break
        k = int(SR * rng.uniform(0.006, 0.014))
        click = rng.standard_normal(k).astype(np.float32) * np.exp(-np.linspace(0, 6, k)).astype(np.float32)
        out[t : t + k] += click * rng.uniform(0.5, 1.0)
    return out


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("--meeting", required=True)
    ap.add_argument("--out", required=True)
    ap.add_argument("--cache", default="out/bakeoff/tts-cache")
    ap.add_argument("--seed", type=int, default=7)
    args = ap.parse_args()
    path = Path(args.meeting)
    mid = path.stem
    meta, people, lines = parse(path)
    rng = random.Random(args.seed)
    nrng = np.random.default_rng(args.seed)
    cache = Path(args.cache)
    cache.mkdir(parents=True, exist_ok=True)
    out = Path(args.out) / mid
    (out / "audio").mkdir(parents=True, exist_ok=True)

    clips = []
    for i, ln in enumerate(lines):
        p = people[ln.speaker]
        print(f"{mid} {i + 1}/{len(lines)} {p.name}", file=sys.stderr)
        clips.append(tts(ln.text, p, cache))

    # Timeline.
    placed = []  # (speaker, start_sample, audio, text)
    t = int(1.0 * SR)
    prev_end = t
    prev_speaker = None
    for i, (ln, a) in enumerate(zip(lines, clips)):
        if ln.gap is not None:
            gap = ln.gap
        elif ln.speaker == prev_speaker:
            gap = rng.uniform(0.25, 0.6)
        else:
            gap = rng.uniform(0.35, 1.1)
        start = max(int(0.5 * SR), prev_end + int(gap * SR))
        if ln.gap is not None and ln.gap < 0 and placed:
            ps, pst, pa, ptext = placed[-1]
            if ptext.rstrip().endswith("—"):
                cut = start - pst + int(0.5 * SR)
                if cut < pa.size:
                    pa = pa[:cut].copy()
                    fade = min(pa.size, int(0.05 * SR))
                    pa[-fade:] *= np.linspace(1, 0, fade, dtype=np.float32)
                    placed[-1] = (ps, pst, pa, ptext)
        placed.append((ln.speaker, start, a, ln.text))
        prev_end = max(s0 + a0.size for _s, s0, a0, _t in placed[-2:])
        prev_speaker = ln.speaker
    total = max(s + a.size for _sp, s, a, _t in placed) + SR

    ref = []
    tracks = {name: np.zeros(total, dtype=np.float32) for name in people}
    gate = {name: np.zeros(total, dtype=bool) for name in people}
    for sp, s, a, text in placed:
        p = people[sp]
        tracks[sp][s : s + a.size] += a
        for b0, b1 in bursts(a):
            gate[sp][s + b0 : s + b1] = True
        ref.append({"speaker": sp, "start": round(s / SR, 2), "end": round((s + a.size) / SR, 2), "text": text})

    manifest = {"id": mid, "title": meta.get("title", mid), "date": meta.get("date"), "speakers": {p.user_id: {"name": p.name} for p in people.values()}, "people": {p.name: p.user_id for p in people.values()}}
    mix = np.zeros(total, dtype=np.float32)
    stats = {}
    for name, p in people.items():
        x = tracks[name]
        speech_rms = float(np.sqrt(np.mean(x[gate[name]] ** 2))) if gate[name].any() else 0.0
        if p.noise == "room":
            x = x + pink(total, nrng) * speech_rms * 10 ** (-32 / 20)
        elif p.noise == "keyboard":
            kb = keyboard(total, nrng)
            # Typing in some lines only: switch it on for alternating 20 s stretches.
            on = (np.arange(total) // (20 * SR)) % 2 == 0
            x = x + kb * on * speech_rms * 10 ** (-20 / 20)
        x = x * 10 ** (p.gain_db / 20)
        x = np.where(gate[name], x, 0.0).astype(np.float32)
        peak = float(np.max(np.abs(x))) if x.size else 0
        if peak > 0.98:
            x *= 0.98 / peak
        # Opus round trip at Discord's voice bitrate.
        enc = subprocess.run(
            ["ffmpeg", "-v", "error", "-f", "f32le", "-ar", str(SR), "-ac", "1", "-i", "-", "-c:a", "libopus", "-b:a", "64k", "-application", "voip", "-frame_duration", "20", "-f", "ogg", "-"],
            input=x.tobytes(), capture_output=True, check=True,
        ).stdout
        dec = subprocess.run(["ffmpeg", "-v", "error", "-i", "-", "-f", "s16le", "-ar", str(SR), "-ac", "2", "-"], input=enc, capture_output=True, check=True).stdout
        st = np.frombuffer(dec, dtype="<i2")
        st = st[: (st.size // 2) * 2].reshape(-1, 2)
        if st.shape[0] < total:
            st = np.vstack([st, np.zeros((total - st.shape[0], 2), dtype="<i2")])
        st = st[:total]
        mono = st[:, 0].astype(np.float32) / 32768.0
        mix[: mono.size] += mono
        # Bursts -> transmitted stretches, at 20 ms frame boundaries.
        g = gate[name]
        d = np.diff(np.concatenate([[0], g.astype(np.int8), [0]]))
        starts, ends = np.flatnonzero(d == 1), np.flatnonzero(d == -1)
        udir = out / "audio" / p.user_id
        udir.mkdir(parents=True, exist_ok=True)
        idx, off, chunks = [], 0, []
        for s0, s1 in zip(starts, ends):
            s0 = s0 // FRAME * FRAME
            s1 = -(-s1 // FRAME) * FRAME
            b = st[s0:s1].tobytes()
            chunks.append(b)
            idx.append({"start": round(s0 / SR, 3), "offset": off, "bytes": len(b)})
            off += len(b)
        (udir / "0.pcm48").write_bytes(b"".join(chunks))
        (udir / "0.jsonl").write_text("".join(json.dumps(e) + "\n" for e in idx))
        stats[name] = {"bursts": len(idx), "talk_sec": round(float(g.sum()) / SR, 1), "gain_db": p.gain_db, "noise": p.noise, "voice": p.voice, "rate": p.rate, "pitch": p.pitch}

    (out / "meeting.json").write_text(json.dumps(manifest, ensure_ascii=False, indent=1))
    (out / "lines.jsonl").write_text("".join(json.dumps(r, ensure_ascii=False) + "\n" for r in ref))
    m16 = subprocess.run(["ffmpeg", "-v", "error", "-f", "f32le", "-ar", str(SR), "-ac", "1", "-i", "-", "-ar", "16000", "-y", str(out / "mix.wav")], input=np.clip(mix, -1, 1).astype(np.float32).tobytes(), capture_output=True)
    if m16.returncode:
        print(m16.stderr.decode(), file=sys.stderr)
    summary = {"id": mid, "duration_sec": round(total / SR, 1), "lines": len(ref), "speakers": stats}
    (out / "stats.json").write_text(json.dumps(summary, indent=1))
    print(json.dumps(summary))


if __name__ == "__main__":
    main()
