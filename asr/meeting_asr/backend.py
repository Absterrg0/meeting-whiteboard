"""
The speech-to-text backends behind the worker, and clips.

ASR_BACKEND=local (default): the local faster-whisper Engine, as before.
ASR_BACKEND=groq: `GroqEngine`. Each window goes to Groq's hosted Whisper (meeting_asr.groq):
first ASR_GROQ_MODELS[0] (whisper-large-v3-turbo), then the next model, which has its own free
budget, when the first one's is used up (ASR_GROQ_MODELS=turbo,large-v3), then the local engine
as the last resort, loaded only when it is first needed: for live clips and the pass after the call
(ASR_FALLBACK=local), or only for the pass after the call (ASR_FALLBACK=final). With "final", a
live clip that Groq cannot take fails and its utterances wait for the pass after the call, so
the local model never competes with the call for a small box's CPU. With several keys
(GROQ_API_KEY, GROQ_API_KEY_2, ...: one per Groq account, each with its own free budget), each
model is tried on every key before the next model: turbo on key 1, turbo on key 2, then large-v3.

A clip is several utterances, of one speaker or of several (Node's clip batcher,
src/voice/clipper.ts). `transcribe_clip` runs Silero VAD on each utterance, puts every speaker's
speech in one request (each speaker's spans together, 1 s of silence between speakers) and gives
each speaker their words back by the word timestamps. Groq bills each request as at least 10 s,
so one request for everyone instead of one per utterance is what makes the free tier last.

Groq allows only so many requests a day (100 per model on 15 December 2026), so each request
carries as much audio as it can: a live clip up to `max_request_sec` (ASR_GROQ_MAX_REQUEST_SEC,
150 s), and the pass after the call `final_chunk_sec` (ASR_GROQ_FINAL_CHUNK_SEC, 600 s) per
request, both well under Groq's 25 MB file limit (16 kHz WAV: about 13 minutes). The local
model still gets at most 28 s at a time.
"""
from __future__ import annotations

import logging
import threading
import time
from typing import Callable, Dict, List, Optional, Sequence, Tuple

import numpy as np

from .engine import ChunkBuilder, Engine, locate, span_times, speech_spans
from .groq import BudgetExhausted, GroqClient, GroqError, RateLedger, pack, prompt_with_context, split_words
from .presets import FINAL, LIVE, MIN_SPEECH_SEC, SAMPLE_RATE, Preset
from .vocab import Vocabulary, strip_leak

log = logging.getLogger("meeting_asr")

# A live request carries at most this much audio, and one request after the call this much.
MAX_REQUEST_SEC = 150.0
FINAL_CHUNK_SEC = 600.0
# The local model's window is 30 s.
LOCAL_MAX_SEC = 28.0
SPEAKER_GAP_SEC = 1.0
JOIN_GAP_SEC = 0.3


def parse_stretch(spec: str) -> List[Tuple[float, float]]:
    """"0.5:1,0.25:1.5,0:2" -> [(0.5, 1.0), (0.25, 1.5), (0.0, 2.0)]: at or above each budget
    level, clips wait that many times their usual time."""
    out = []
    for item in filter(None, (s.strip() for s in spec.split(","))):
        lvl, _, f = item.partition(":")
        out.append((float(lvl), float(f)))
    return sorted(out, reverse=True) or [(0.0, 1.0)]


class GroqEngine(Engine):
    """Engine's VAD, utterance and final-pass logic, with Groq doing the decoding."""

    def __init__(
        self,
        client: "GroqClient | Sequence[GroqClient]",
        vocab: Optional[Vocabulary] = None,
        models: Sequence[str] = ("turbo",),
        language: Optional[str] = "en",
        languages: Sequence[str] = ("en", "hi"),
        fallback: Optional[Callable[[], Engine]] = None,
        max_wait: float = 15.0,
        stretch: Sequence[Tuple[float, float]] = ((0.0, 1.0),),
        live_fallback: bool = True,
        max_request_sec: float = MAX_REQUEST_SEC,
        final_chunk_sec: float = FINAL_CHUNK_SEC,
    ):
        # One client per Groq key (account); each has its own ledger and budget.
        self.clients = list(client) if isinstance(client, (list, tuple)) else [client]
        self.client = self.clients[0]
        self.vocab = vocab or Vocabulary()
        self.models = list(models)
        self.language = language
        self.languages = list(languages)
        self.max_wait = max_wait
        self.stretch_table = list(stretch)
        keys = f"x{len(self.clients)}" if len(self.clients) > 1 else ""
        self.model_name = "groq:" + ",".join(self.models) + keys + (",local" if fallback else "")
        self.load_sec = 0.0
        self._fallback_factory = fallback
        self.live_fallback = live_fallback
        self.max_request_sec = max_request_sec
        self.final_chunk_sec = final_chunk_sec
        self._fallback: Optional[Engine] = None
        self._fallback_lock = threading.Lock()
        self.stats: Dict[str, float] = {"requests": 0, "billed_sec": 0.0, "fallbacks": 0}
        # Silero VAD (replaceable in tests)
        self.vad = speech_spans
        # Runs local-model work; the server sets it to its one work queue, so the fallback model
        # is never used by two threads at once.
        self.local_runner: Callable[[Callable[[], object]], object] = lambda fn: fn()
        self.by_model: Dict[str, int] = {}

    # ---------- prompt ----------

    def base_prompt(self) -> Optional[str]:
        """The vocabulary's prompt line alone, or "Terms: ..." when there is none. Groq has no
        hotwords. A "Terms:" list after the prompt line made Whisper copy the list into the text:
        replaying 51 clips of the 2026-12-14 team call, the line plus the list leaked 4 to 14
        times and dropped a speaker once, while one plain sentence naming the people and products
        leaked none and cut misheard "Knowy" from 40 to 6."""
        return (self.vocab.initial_prompt("") or "").strip() or None

    # ---------- budget ----------

    def level(self) -> float:
        """Share of the day's free budget left across the models and keys in the chain, 0 to 1."""
        if not self.models:
            return 0.0
        return sum(c.ledger.level(m) for m in self.models for c in self.clients) / (len(self.models) * len(self.clients))

    def stretch(self) -> float:
        lvl = self.level()
        for at, f in self.stretch_table:
            if lvl >= at:
                return f
        return self.stretch_table[-1][1]

    def budget(self) -> dict:
        return {"level": round(self.level(), 3), "stretch": self.stretch()}

    # ---------- sending ----------

    def local(self) -> Optional[Engine]:
        """The local engine, loaded on first use (about 2 GB and half a minute)."""
        if not self._fallback_factory:
            return None
        with self._fallback_lock:
            if self._fallback is None:
                log.warning("loading the local engine as the fallback")
                self._fallback = self._fallback_factory()
            return self._fallback

    def send(self, audio: np.ndarray, prompt: Optional[str], words: bool = False) -> Tuple[Optional[dict], str]:
        """One request down the chain of models. Returns (verbose_json, model), or (None, "")
        when every model's budget is used up or Groq keeps failing."""
        rejected = set()
        failure = None
        for model, client in ((m, c) for m in self.models for c in self.clients):
            if client in rejected:
                continue
            try:
                try:
                    r = client.transcribe(audio, model, self.language, prompt, words=words, max_wait=self.max_wait)
                except GroqError as e:
                    if e.status != 400 or not prompt:
                        raise
                    r = client.transcribe(audio, model, self.language, self.base_prompt(), words=words, max_wait=self.max_wait)
            except BudgetExhausted:
                log.warning("Groq budget unavailable for %s", model)
                continue
            except GroqError as e:
                # An invalid credential fails for both models. Other accounts can still work.
                if e.status == 401:
                    rejected.add(client)
                else:
                    failure = GroqError(f"Groq transcription failed (HTTP {e.status})", e.status)
                log.warning("Groq request failed for %s (HTTP %s)", model, e.status)
                continue
            self.stats["requests"] += 1
            self.stats["billed_sec"] += r.billed_sec
            self.by_model[model] = self.by_model.get(model, 0) + 1
            return r.body, model
        if not self._fallback_factory:
            if len(rejected) == len(self.clients):
                raise GroqError("Groq rejected the transcription key (HTTP 401). Update Kakashi's Groq key.", 401)
            if failure:
                raise failure
        return None, ""

    def decode_window(self, audio: np.ndarray, preset: Preset, prompt: Optional[str], timestamps: bool = True):
        """Engine's hook: one window of at most 30 s, on Groq, else on the local engine."""
        audio = audio[: SAMPLE_RATE * 30]
        dur = audio.size / SAMPLE_RATE
        base = self.base_prompt()
        # Engine passes the vocabulary prompt (plus carried text); Groq also gets the terms.
        full = prompt_with_context(base, prompt[len(self.vocab.initial_prompt("") or "") :] if prompt else "")
        body, _model = self.send(audio, full)
        if body is None:
            eng = self.local()
            if eng is None:
                raise BudgetExhausted("Groq's free budget is used up and there is no local fallback")
            self.stats["fallbacks"] += 1
            return eng.decode_window(audio, preset, prompt, timestamps)
        lang = _lang(body)
        if timestamps:
            segs = [(float(x["start"]), min(float(x["end"]), dur), (x.get("text") or "").strip()) for x in body.get("segments") or []]
            return lang, 1.0, [x for x in segs if x[2] and x[0] < dur]
        text = (body.get("text") or "").strip()
        return lang, 1.0, ([(0.0, dur, text)] if text else [])

    # ---------- the pass after the call ----------

    def transcribe_track(
        self,
        utterances: List[Tuple[float, np.ndarray]],
        preset: Preset = FINAL,
        on_progress: Optional[Callable[[float], None]] = None,
        run: Optional[Callable[[Callable[[], object]], object]] = None,
    ) -> List[Dict]:
        """
        Engine.transcribe_track with minutes of audio per request instead of one Whisper window:
        a speaker's speech spans are joined into chunks of up to final_chunk_sec, each chunk is
        one Groq request with word timestamps, and every word goes back to the utterance it was
        spoken in. A chunk Groq cannot take goes to the local model in 28 s pieces. Same result
        as Engine's: one line per utterance with speech, start/end in meeting seconds.
        """
        builder = ChunkBuilder(self.final_chunk_sec)
        for i, (start, audio) in enumerate(utterances):
            for s, e in self.vad(audio, preset.vad):
                builder.add(audio[s:e], start + s / SAMPLE_RATE, i)
        chunks = builder.done()
        texts: Dict[int, List[str]] = {}
        bounds: Dict[int, List[float]] = {}
        langs: Dict[int, str] = {}
        go = run or (lambda fn: fn())

        def note(utt: int, text: str, m0: float, m1: float, lang: Optional[str]) -> None:
            texts.setdefault(utt, []).append(text)
            b = bounds.setdefault(utt, [m0, m1])
            b[0], b[1] = min(b[0], m0), max(b[1], m1)
            if lang:
                langs.setdefault(utt, lang)

        for k, (audio, spans) in enumerate(chunks):
            if audio.size / SAMPLE_RATE >= MIN_SPEECH_SEC:
                body, _model = go(lambda audio=audio: self.send(audio, self.base_prompt(), words=True))
                if body is not None:
                    lang = _lang(body)
                    for utt, text, m0, m1 in _place(body, spans):
                        note(utt, text, m0, m1, lang)
                else:
                    eng = self.local()
                    if eng is None:
                        raise BudgetExhausted("Groq's free budget is used up and there is no local fallback")
                    self.stats["fallbacks"] += 1
                    # each span of this chunk is one piece for the local model, so a span that
                    # continues in the next chunk is not transcribed twice
                    pieces = [(sp.m0, audio[int(sp.c0 * SAMPLE_RATE) : int(sp.c1 * SAMPLE_RATE)]) for sp in spans]
                    for line in go(lambda pieces=pieces: eng.transcribe_track(pieces, preset)):
                        note(spans[line["utt"]].utt, line["text"], line["start"], line["end"], line.get("language"))
            if on_progress:
                on_progress((k + 1) / len(chunks))
        lines = [
            {"utt": i, "start": round(bounds[i][0], 2), "end": round(bounds[i][1], 2), "text": strip_leak(" ".join(texts[i]), self.vocab), "language": langs.get(i)}
            for i in sorted(texts)
        ]
        return [l for l in lines if l["text"]]

    # ---------- clips ----------

    def transcribe_clip(self, parts: List[Tuple[str, List[np.ndarray]]], context: str = "", preset: Preset = LIVE) -> dict:
        """parts: (speaker, [utterance audio...]). Every speaker's speech in as few requests as
        fit 30 s (usually one). Returns {"parts": [{speaker, text, language, speech_sec}], ...}."""
        t0 = time.time()
        speech: List[Tuple[str, List[np.ndarray]]] = []
        for key, utts in parts:
            spans = [u[s:e] for u in utts for s, e in self.vad(u, preset.vad)]
            if sum(x.size for x in spans) / SAMPLE_RATE >= MIN_SPEECH_SEC:
                speech.append((key, spans))
        out: Dict[str, dict] = {k: {"speaker": k, "text": "", "language": None, "speech_sec": 0.0} for k, _u in parts}
        backends: List[str] = []
        for group in _groups(speech, self.max_request_sec):
            audio, layout = pack(group, JOIN_GAP_SEC, SPEAKER_GAP_SEC)
            prompt = prompt_with_context(self.base_prompt(), context)
            body, model = self.send(audio, prompt, words=len(layout) > 1)
            if body is not None:
                backends.append(model)
                texts = split_words(body, layout)
                lang = _lang(body)
                for key, _spans in group:
                    out[key]["text"] = f'{out[key]["text"]} {strip_leak(texts.get(key, ""), self.vocab)}'.strip()
                    out[key]["language"] = lang
            else:
                eng = self.local() if self.live_fallback else None
                if eng is None:
                    raise BudgetExhausted("Groq's free budget is used up and there is no live fallback")
                self.stats["fallbacks"] += 1
                backends.append("local")
                for key, spans in group:
                    for piece in _fit(spans, LOCAL_MAX_SEC):
                        r = self.local_runner(lambda piece=piece: eng.transcribe_utterance(_join(piece), preset))
                        out[key]["text"] = f'{out[key]["text"]} {r["text"]}'.strip()
                        out[key]["language"] = r["language"]
            for key, spans in group:
                out[key]["speech_sec"] = round(out[key]["speech_sec"] + sum(x.size for x in spans) / SAMPLE_RATE, 2)
        return {"parts": list(out.values()), "backend": "+".join(backends) or "none", "skipped": not speech, "proc_sec": round(time.time() - t0, 3), "budget": self.budget()}


def local_clip(engine: Engine, parts: List[Tuple[str, List[np.ndarray]]], preset: Preset = LIVE) -> dict:
    """A clip on the local engine: each speaker's utterances joined and transcribed as one."""
    t0 = time.time()
    out = []
    for key, utts in parts:
        audio = _join(utts)
        r = engine.transcribe_utterance(audio, preset)
        out.append({"speaker": key, "text": r["text"], "language": r["language"], "speech_sec": r.get("speech_sec", 0.0)})
    return {"parts": out, "backend": "local", "skipped": all(not p["text"] for p in out), "proc_sec": round(time.time() - t0, 3), "budget": {"level": 1.0, "stretch": 1.0}}


def _join(pieces: List[np.ndarray]) -> np.ndarray:
    gap = np.zeros(int(JOIN_GAP_SEC * SAMPLE_RATE), dtype=np.float32)
    out: List[np.ndarray] = []
    for p in pieces:
        if out:
            out.append(gap)
        out.append(p)
    return np.concatenate(out) if out else np.zeros(0, dtype=np.float32)


def _fit(spans: List[np.ndarray], max_sec: float = MAX_REQUEST_SEC) -> List[List[np.ndarray]]:
    """One speaker's spans in pieces of at most max_sec each, join gaps included."""
    limit = int(max_sec * SAMPLE_RATE)
    join = int(JOIN_GAP_SEC * SAMPLE_RATE)
    pieces: List[List[np.ndarray]] = [[]]
    n = 0
    for s in spans:
        for i in range(0, s.size, limit):
            bit = s[i : i + limit]
            add = bit.size + (join if pieces[-1] else 0)
            if pieces[-1] and n + add > limit:
                pieces.append([])
                n, add = 0, bit.size
            pieces[-1].append(bit)
            n += add
    return [p for p in pieces if p]


def _groups(speech: List[Tuple[str, List[np.ndarray]]], max_sec: float = MAX_REQUEST_SEC) -> List[List[Tuple[str, List[np.ndarray]]]]:
    """Speakers grouped into requests of at most max_sec (usually all of them in one)."""
    groups: List[List[Tuple[str, List[np.ndarray]]]] = []
    cur: List[Tuple[str, List[np.ndarray]]] = []
    size = 0.0
    for key, spans in speech:
        for piece in _fit(spans, max_sec):
            d = (sum(x.size for x in piece) + int(JOIN_GAP_SEC * SAMPLE_RATE) * (len(piece) - 1)) / SAMPLE_RATE
            # the same speaker twice in one request would come back as one part
            if cur and (size + SPEAKER_GAP_SEC + d > max_sec or any(k == key for k, _ in cur)):
                groups.append(cur)
                cur, size = [], 0.0
            size += d + (SPEAKER_GAP_SEC if cur else 0.0)
            cur.append((key, piece))
    if cur:
        groups.append(cur)
    return groups


def _word_span(spans, start: float, end: float):
    """The span a word was spoken in. A word timed into the gap after a span belongs to the
    next span unless it began in this one's audio: Whisper often starts an utterance's first word
    early, in the silence before it (the 2026-12-15 call: "These" / "are 1% people")."""
    mid = (start + end) / 2
    sp = locate(spans, mid)
    if mid > sp.c1:
        i = spans.index(sp)
        if i + 1 < len(spans) and start >= sp.c1 - 0.1:
            return spans[i + 1]
    return sp


def _place(body: dict, spans) -> List[Tuple[int, str, float, float]]:
    """A long reply's text, by utterance: (utterance, text, meeting start, meeting end). A
    segment whose words all fall in one utterance keeps its text (with punctuation); one that
    runs across utterances is split by its words. Without word timestamps, segments go by their
    middle."""
    words = body.get("words") or []
    segs = [(float(x.get("start", 0)), float(x.get("end", 0)), (x.get("text") or "").strip()) for x in body.get("segments") or []]
    seg_words: Dict[int, List[dict]] = {}
    for w in words:
        mid = (float(w["start"]) + float(w["end"])) / 2
        best = min(range(len(segs)), key=lambda i: 0.0 if segs[i][0] <= mid <= segs[i][1] else min(abs(mid - segs[i][0]), abs(mid - segs[i][1])), default=None)
        if best is not None:
            seg_words.setdefault(best, []).append(w)
    out: List[Tuple[int, str, float, float]] = []
    for i, (s0, s1, text) in enumerate(segs):
        if not text:
            continue
        inside = seg_words.get(i, [])
        where = [_word_span(spans, float(w["start"]), float(w["end"])) for w in inside]
        if len({sp.utt for sp in where}) <= 1:
            sp = where[0] if where else locate(spans, (s0 + s1) / 2)
            out.append((sp.utt, text, *span_times(sp, s0, s1)))
            continue
        for w, sp in zip(inside, where):
            word = str(w.get("word", "")).strip()
            if word:
                out.append((sp.utt, word, *span_times(sp, float(w["start"]), float(w["end"]))))
    return out


def _lang(body: dict) -> str:
    name = (body.get("language") or "").lower()
    return {"hindi": "hi", "english": "en"}.get(name, name[:2] or "en")
