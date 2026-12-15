"""
Groq's hosted Whisper as the live speech-to-text (ASR_BACKEND=groq).

Measured in bench/asr/bakeoff (results/REPORT.md and results/GROQ-BUDGET.md): whisper-large-v3-turbo
with language=en and the vocabulary prompt keeps more of a code-mixed call than the local model,
in about a third of a second per request, with almost no local CPU.

The free tier limits each model separately: 20 requests a minute, a number of requests a day,
7,200 audio seconds an hour and 28,800 a day, and each request is billed as at least 10 s. The
daily request limit was 2,000 when this was measured (7 December 2026) and 100 on 15 December
(x-ratelimit-limit-requests), so the ledger takes it from every reply. It is a bucket that refills
continuously (x-ratelimit-reset-requests grows by a day / limit per request), not a window that
resets at a fixed hour. The audio limits are taken to work the same way. Bursts are counted more
tightly than a sliding minute, so requests are kept 3.1 s apart.

At 100 requests a day the audio, not the requests, has to fill each request: a request may hold
minutes of audio (Groq takes files up to 25 MB), so the live clips are about a minute and a half
and the pass after the call sends up to ten minutes at a time.

`RateLedger` keeps those buckets in a small JSON file under a lock, so every process and every
restart sees the same budget, and corrects them from the response headers and from a 429's
message. `GroqClient` sends one request. `pack` and `split_words` put several speakers' speech
into one request and give each speaker their words back.

The key is read from GROQ_API_KEY and is never logged.
"""
from __future__ import annotations

import fcntl
import io
import json
import logging
import os
import re
import time
import urllib.error
import urllib.request
import uuid
import wave
from dataclasses import dataclass
from pathlib import Path
from typing import Dict, List, Optional, Sequence, Tuple

import numpy as np

from .presets import SAMPLE_RATE

log = logging.getLogger("meeting_asr")

API = "https://api.groq.com/openai/v1/audio/transcriptions"
MODELS = {"turbo": "whisper-large-v3-turbo", "large-v3": "whisper-large-v3"}

# The free tier, per model. "rpd" is only the starting guess: every reply's
# x-ratelimit-limit-requests replaces it (2,000 on 7 December 2026, 100 on 15 December).
LIMITS = {"rpm": 20, "rpd": 100, "ash": 7200, "asd": 28800}
MIN_BILLED_SEC = 10.0
MIN_SPACING_SEC = 3.1
# Seconds for a bucket to refill completely.
PERIOD = {"rpd": 86400.0, "ash": 3600.0, "asd": 86400.0}
# Whisper's prompt is at most 224 tokens on Groq.
MAX_PROMPT_TOKENS = 224


class BudgetExhausted(Exception):
    """The free budget cannot take this request within the time the caller can wait."""


class GroqError(Exception):
    def __init__(self, message: str, status: int):
        super().__init__(message)
        self.status = status


# ---------- the budget ----------


class RateLedger:
    """
    Token buckets per model, in a JSON file shared under flock. `reserve` takes a request out of
    every bucket or says how long until it fits; `level` is the share of the daily budget left,
    which the live clip length follows.
    """

    def __init__(self, path: str, margin: float = 0.02, limits: Optional[Dict[str, float]] = None, clock=time.time):
        self.path = Path(path)
        self.path.parent.mkdir(parents=True, exist_ok=True)
        self.lock = self.path.with_suffix(self.path.suffix + ".lock")
        self.margin = margin
        self.limits = dict(LIMITS, **(limits or {}))
        self.clock = clock

    # state: {model: {"t": ts, "rpd": n, "ash": s, "asd": s, "recent": [ts...], "rpd_limit": n}}
    # rpd_limit: the daily request limit Groq last reported for the model.
    def _load(self) -> dict:
        try:
            return json.loads(self.path.read_text())
        except (OSError, ValueError):
            return {}

    def _save(self, st: dict) -> None:
        tmp = self.path.with_suffix(".tmp")
        tmp.write_text(json.dumps(st))
        os.replace(tmp, self.path)

    def _limit(self, m: dict, k: str) -> float:
        return float(m.get("rpd_limit") or self.limits["rpd"]) if k == "rpd" else self.limits[k]

    def _model(self, st: dict, model: str, now: float) -> dict:
        m = st.setdefault(model, {"t": now, "rpd": self.limits["rpd"], "ash": self.limits["ash"], "asd": self.limits["asd"], "recent": []})
        dt = max(0.0, now - m["t"])
        for k in ("rpd", "ash", "asd"):
            m[k] = min(self._limit(m, k), m[k] + dt * self._limit(m, k) / PERIOD[k])
        m["t"] = now
        m["recent"] = [t for t in m["recent"] if now - t < 60]
        return m

    def _locked(self):
        f = open(self.lock, "w")
        fcntl.flock(f, fcntl.LOCK_EX)
        return f

    def wait_for(self, model: str, billed: float) -> Tuple[float, str]:
        """Seconds until a request billed `billed` seconds fits, and the limit that binds."""
        with self._locked():
            st = self._load()
            return self._wait(self._model(st, model, self.clock()), billed, self.clock())

    def _wait(self, m: dict, billed: float, now: float) -> Tuple[float, str]:
        waits = [(0.0, "")]
        if m["recent"]:
            waits.append((max(m["recent"]) + MIN_SPACING_SEC - now, "spacing"))
            if len(m["recent"]) >= self.limits["rpm"]:
                waits.append((sorted(m["recent"])[-self.limits["rpm"]] + 60.5 - now, "rpm"))
        for k, need in (("rpd", 1.0), ("ash", billed), ("asd", billed)):
            keep = self.margin * self._limit(m, k) if k != "ash" else 0.0
            short = need + keep - m[k]
            if short > 0:
                waits.append((short * PERIOD[k] / self._limit(m, k), k))
        return max(waits)

    def reserve(self, model: str, billed: float, max_wait: float, sleep=time.sleep) -> float:
        """Blocks until the request fits and records it; returns the seconds waited. Raises
        BudgetExhausted when it would have to wait longer than max_wait in all."""
        waited = 0.0
        while True:
            with self._locked():
                now = self.clock()
                st = self._load()
                m = self._model(st, model, now)
                wait, why = self._wait(m, billed, now)
                if wait <= 0:
                    m["rpd"] -= 1
                    m["ash"] -= billed
                    m["asd"] -= billed
                    m["recent"].append(now)
                    self._save(st)
                    return waited
            if waited + wait > max_wait:
                raise BudgetExhausted(f"{model}: {why} needs {wait:.0f} s")
            sleep(wait)
            waited += wait

    def level(self, model: str) -> float:
        """Share of the daily budget left (requests or audio, whichever is lower), 0 to 1."""
        with self._locked():
            st = self._load()
            m = self._model(st, model, self.clock())
            self._save(st)
            return max(0.0, min(m["rpd"] / self._limit(m, "rpd"), m["asd"] / self.limits["asd"]))

    def sync(self, model: str, headers: Dict[str, str], error: str = "") -> None:
        """Corrects the buckets from what Groq said: the remaining requests in every response,
        and the used amount in a 429's message ("... (ASD): Limit 28800, Used 28750 ...")."""
        h = {k.lower(): v for k, v in headers.items()}
        with self._locked():
            now = self.clock()
            st = self._load()
            m = self._model(st, model, now)
            lim = h.get("x-ratelimit-limit-requests")
            if lim and lim.isdigit() and int(lim) > 0:
                m["rpd_limit"] = float(lim)
            rem = h.get("x-ratelimit-remaining-requests")
            if rem and rem.isdigit():
                m["rpd"] = float(rem)
            for code, key in (("RPD", "rpd"), ("ASH", "ash"), ("ASD", "asd")):
                hit = re.search(rf"\({code}\): Limit (\d+), Used (\d+)", error)
                if hit:
                    m[key] = max(0.0, float(hit.group(1)) - float(hit.group(2)))
            if "(RPM)" in error:
                m["recent"].append(now)
            self._save(st)

    def usage(self) -> dict:
        with self._locked():
            st = self._load()
            now = self.clock()
            out = {}
            for k in list(st):
                m = self._model(st, k, now)
                out[k] = {**{b: round(m[b], 1) for b in ("rpd", "ash", "asd")}, "rpd_limit": self._limit(m, "rpd")}
            return out


# ---------- one request ----------


def wav_bytes(audio: np.ndarray) -> bytes:
    pcm = (np.clip(audio, -1.0, 1.0) * 32767.0).astype("<i2").tobytes()
    buf = io.BytesIO()
    with wave.open(buf, "wb") as w:
        w.setnchannels(1)
        w.setsampwidth(2)
        w.setframerate(SAMPLE_RATE)
        w.writeframes(pcm)
    return buf.getvalue()


def _multipart(fields: Sequence[Tuple[str, str]], audio: bytes, filename: str, ctype: str) -> Tuple[bytes, str]:
    b = uuid.uuid4().hex
    parts = [f'--{b}\r\nContent-Disposition: form-data; name="{k}"\r\n\r\n{v}\r\n'.encode() for k, v in fields]
    parts.append(f'--{b}\r\nContent-Disposition: form-data; name="file"; filename="{filename}"\r\nContent-Type: {ctype}\r\n\r\n'.encode() + audio + b"\r\n")
    parts.append(f"--{b}--\r\n".encode())
    return b"".join(parts), f"multipart/form-data; boundary={b}"


def _ratelimit(headers: Dict[str, str]) -> Dict[str, str]:
    return {k.lower(): v for k, v in headers.items() if k.lower().startswith("x-ratelimit") or k.lower() == "retry-after"}


@dataclass
class Reply:
    body: dict
    model: str
    billed_sec: float
    latency: float
    waited: float
    # x-ratelimit-* and retry-after headers of the reply
    ratelimit: Dict[str, str]


class GroqClient:
    def __init__(self, ledger: RateLedger, key: Optional[str] = None, api: str = API, timeout: float = 30.0, opener=None):
        self.ledger = ledger
        self.key = key if key is not None else os.environ.get("GROQ_API_KEY", "")
        self.api = api
        self.timeout = timeout
        self._open = opener or urllib.request.urlopen
        # Called with a record of every reply (no audio, no key), for logs.
        self.on_reply = None
        self.sleep = time.sleep

    def transcribe(
        self,
        audio: np.ndarray,
        model: str,
        language: Optional[str],
        prompt: Optional[str],
        words: bool = False,
        max_wait: float = 15.0,
        audio_bytes: Optional[Tuple[bytes, str, str]] = None,
    ) -> Reply:
        """One request, paced by the ledger. A 429 waits as long as Groq asks, within max_wait
        in all; past that, or when the budget cannot take it, BudgetExhausted."""
        if not self.key:
            raise GroqError("GROQ_API_KEY is not set", 0)
        billed = max(MIN_BILLED_SEC, audio.size / SAMPLE_RATE)
        fields = [("model", MODELS.get(model, model)), ("response_format", "verbose_json"), ("temperature", "0")]
        fields += [("timestamp_granularities[]", "segment")] + ([("timestamp_granularities[]", "word")] if words else [])
        if language:
            fields.append(("language", language))
        if prompt:
            fields.append(("prompt", prompt))
        data, name, ctype = audio_bytes or (wav_bytes(audio), "audio.wav", "audio/wav")
        body, content_type = _multipart(fields, data, name, ctype)
        waited = 0.0
        for attempt in range(8):
            waited += self.ledger.reserve(model, billed, max_wait - waited, sleep=self.sleep)
            req = urllib.request.Request(self.api, data=body, method="POST", headers={"Authorization": f"Bearer {self.key}", "Content-Type": content_type, "User-Agent": "kakashi-asr/1.0"})
            t0 = time.time()
            try:
                # minutes of audio take longer to upload and transcribe than one window
                with self._open(req, timeout=max(self.timeout, 30.0 + audio.size / SAMPLE_RATE / 5)) as r:
                    status, headers, payload = r.status, dict(r.headers), r.read()
            except urllib.error.HTTPError as e:
                status, headers, payload = e.code, dict(e.headers or {}), e.read()
            except (urllib.error.URLError, TimeoutError, ConnectionError, OSError) as e:
                status, headers, payload = -1, {}, str(e).encode()
            latency = time.time() - t0
            text = payload.decode("utf-8", "replace")[:500]
            self.ledger.sync(model, headers, text if status == 429 else "")
            if self.on_reply:
                self.on_reply({"model": MODELS.get(model, model), "status": status, "latency": round(latency, 3), "billed_sec": billed, "audio_sec": round(audio.size / SAMPLE_RATE, 2), "attempt": attempt + 1, "ratelimit": _ratelimit(headers)})
            if status == 200:
                return Reply(json.loads(payload), model, billed, latency, waited, _ratelimit(headers))
            if status == 429 or status == -1 or status >= 500:
                ra = {k.lower(): v for k, v in headers.items()}.get("retry-after", "")
                delay = float(ra) if re.fullmatch(r"\d+(\.\d+)?", ra or "") else min(10.0, 1.0 + attempt * 2)
                if waited + delay > max_wait:
                    raise BudgetExhausted(f"{model}: HTTP {status} and Groq asks for {delay:.0f} s: {text[:160]}")
                log.warning("groq %s: HTTP %s, retrying in %.1f s", model, status, delay)
                self.sleep(delay)
                waited += delay
                continue
            raise GroqError(f"Groq HTTP {status}: {text[:300]}", status)
        raise BudgetExhausted(f"{model}: still failing after retries")


# ---------- several speakers in one request ----------


@dataclass
class Part:
    """One speaker's speech in a packed request: request seconds [c0, c1)."""

    key: str
    c0: float
    c1: float


def pack(parts: Sequence[Tuple[str, Sequence[np.ndarray]]], join_gap: float = 0.3, speaker_gap: float = 1.0) -> Tuple[np.ndarray, List[Part]]:
    """Each speaker's speech spans joined with `join_gap` of silence, the speakers one after the
    other with `speaker_gap` between them. Returns the audio and where each speaker is in it."""
    out: List[np.ndarray] = []
    layout: List[Part] = []
    pos = 0
    for key, spans in parts:
        spans = [s for s in spans if s.size]
        if not spans:
            continue
        if out:
            out.append(np.zeros(int(speaker_gap * SAMPLE_RATE), dtype=np.float32))
            pos += out[-1].size
        c0 = pos
        for i, s in enumerate(spans):
            if i:
                out.append(np.zeros(int(join_gap * SAMPLE_RATE), dtype=np.float32))
                pos += out[-1].size
            out.append(s.astype(np.float32, copy=False))
            pos += s.size
        layout.append(Part(key, c0 / SAMPLE_RATE, pos / SAMPLE_RATE))
    audio = np.concatenate(out) if out else np.zeros(0, dtype=np.float32)
    return audio, layout


def _owner(layout: Sequence[Part], t: float) -> int:
    """The part a request time belongs to: the one it falls in, else the nearest."""
    best, dist = 0, float("inf")
    for i, p in enumerate(layout):
        d = 0.0 if p.c0 <= t <= p.c1 else min(abs(t - p.c0), abs(t - p.c1))
        if d < dist:
            best, dist = i, d
    return best


def _word_owner(layout: Sequence[Part], w: dict) -> int:
    """The part a word belongs to. Inside a part, the part. In the silence between two parts,
    the next speaker, unless the word began in the previous speaker's audio: Whisper often starts
    a speaker's first word early, in the silence, and going by the nearest part gave it to the
    previous speaker (the 2026-12-15 call: "let" / "me send this to you", four times)."""
    s, e = float(w["start"]), float(w["end"])
    mid = (s + e) / 2
    for i, p in enumerate(layout):
        if p.c0 <= mid <= p.c1:
            return i
    for i in range(len(layout) - 1):
        a, b = layout[i], layout[i + 1]
        if a.c1 < mid < b.c0:
            return i if s < a.c1 - 0.1 else i + 1
    return _owner(layout, mid)


def split_words(body: dict, layout: Sequence[Part]) -> Dict[str, str]:
    """Each part's text from a verbose_json reply. A segment whose words all fall in one part
    keeps its own text (with punctuation); a segment that runs across a gap is split by its
    words' timestamps. Without word timestamps, segments go by their middle."""
    if not layout:
        return {}
    if len(layout) == 1:
        return {layout[0].key: (body.get("text") or "").strip()}
    words = body.get("words") or []
    segs = [(float(x.get("start", 0)), float(x.get("end", 0)), (x.get("text") or "").strip()) for x in body.get("segments") or []]
    # each word belongs to one segment: the one its middle falls in, else the nearest
    seg_words: Dict[int, List[dict]] = {}
    for w in words:
        mid = (float(w["start"]) + float(w["end"])) / 2
        best = min(range(len(segs)), key=lambda i: 0.0 if segs[i][0] <= mid <= segs[i][1] else min(abs(mid - segs[i][0]), abs(mid - segs[i][1])), default=None)
        if best is not None:
            seg_words.setdefault(best, []).append(w)
    texts: Dict[int, List[str]] = {}
    for i, (s0, s1, text) in enumerate(segs):
        if not text:
            continue
        inside = seg_words.get(i, [])
        owners = [_word_owner(layout, w) for w in inside]
        if len(set(owners)) <= 1:
            k = owners[0] if owners else _owner(layout, (s0 + s1) / 2)
            texts.setdefault(k, []).append(text)
            continue
        for w, k in zip(inside, owners):
            texts.setdefault(k, []).append(str(w.get("word", "")).strip())
    return {layout[k].key: " ".join(t for t in v if t).strip() for k, v in sorted(texts.items())}


# ---------- prompt ----------

_DEVANAGARI = re.compile(r"[ऀ-ॿ]")


def estimate_tokens(text: str, safe: bool = True) -> int:
    """Whisper tokens, estimated from the text. Fitted on the bake-off calls against Whisper's
    tokenizer: about 1.3 tokens per Devanagari character and 0.25 per other character. `safe`
    doubles both, which overestimates 99.8% of short phrases (the worst case is 0.89 of the
    real count); the plain fit is used, with 20% added, for the long vocabulary prompt, where
    the errors average out."""
    deva = len(_DEVANAGARI.findall(text))
    other = len(text) - deva
    if safe:
        return int(2.6 * deva + 0.5 * other) + 1
    return int(1.2 * (1.31 * deva + 0.25 * other)) + 1


def prompt_with_context(base: Optional[str], context: str, max_tokens: int = MAX_PROMPT_TOKENS - 8, max_context_tokens: int = 64) -> Optional[str]:
    """The vocabulary prompt followed by the end of the previous text, kept within Whisper's
    prompt limit: the context gets what the base leaves, at most `max_context_tokens`."""
    base = (base or "").strip()
    context = " ".join((context or "").split())
    room = min(max_context_tokens, max_tokens - estimate_tokens(base, safe=False))
    if not context or room <= 0:
        return base or None
    words = context.split(" ")
    tail: List[str] = []
    for w in reversed(words):
        if estimate_tokens(" ".join([w] + tail)) > room:
            break
        tail.insert(0, w)
    text = f"{base} {' '.join(tail)}".strip()
    return text or None
