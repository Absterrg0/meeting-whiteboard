"""
One faster-whisper model, used by one thread at a time (see jobs.py).

Every input passes Silero VAD first (faster_whisper.vad, the same ONNX model faster-whisper's
own vad_filter uses). Audio with less than MIN_SPEECH_SEC of speech never reaches Whisper.

Cost on CPU: Whisper's encoder always sees a 30 s window, and on a CPU without AVX-512 the
large-v3(-turbo) encoder takes ~12 s per window at 6 threads (docs/asr-benchmark.md). So:
  - each window is encoded once, and that encoding is used both to detect the language and
    to decode (faster-whisper's transcribe() would encode twice when the language is unknown);
  - with `trim` (default), a short utterance is encoded at its own length plus ~1 s instead of
    being padded to 30 s. CTranslate2 accepts the shorter input; cost scales with length.

Language: calls mix English and Hindi. Whisper's own detection often labels Hindi speech as
Urdu (and then writes Perso-Arabic script), so detection is restricted to the configured
languages (default en, hi): the most likely of those wins.
"""
from __future__ import annotations

import bisect
import logging
import time
from dataclasses import dataclass
from typing import Callable, Dict, List, Optional, Sequence, Tuple

import numpy as np

from .presets import FINAL, LIVE, MIN_SPEECH_SEC, SAMPLE_RATE, Preset
from .vocab import Vocabulary

log = logging.getLogger("meeting_asr")

# Silence put between speech spans when they are joined into one chunk.
JOIN_GAP_SEC = 0.3


def pcm16_to_float(buf: bytes) -> np.ndarray:
    return np.frombuffer(buf, dtype="<i2").astype(np.float32) / 32768.0


def speech_spans(audio: np.ndarray, vad: dict) -> List[Tuple[int, int]]:
    """Speech spans (sample offsets) found by Silero VAD."""
    from faster_whisper.vad import VadOptions, get_speech_timestamps

    if audio.size == 0:
        return []
    return [(c["start"], c["end"]) for c in get_speech_timestamps(audio, VadOptions(**vad))]


@dataclass
class Span:
    """A stretch of speech placed in a chunk: chunk time [c0, c1) is meeting time m0 + (t - c0)."""

    c0: float
    c1: float
    m0: float
    utt: int


class ChunkBuilder:
    """Joins speech spans from consecutive utterances into chunks of at most max_sec."""

    def __init__(self, max_sec: float, gap_sec: float = JOIN_GAP_SEC):
        self.max_sec = max_sec
        self.gap = np.zeros(int(gap_sec * SAMPLE_RATE), dtype=np.float32)
        self.chunks: List[Tuple[np.ndarray, List[Span]]] = []
        self._parts: List[np.ndarray] = []
        self._spans: List[Span] = []
        self._len = 0  # samples in the current chunk

    def add(self, audio: np.ndarray, meeting_start: float, utt: int) -> None:
        # A span longer than a chunk is cut into pieces.
        step = int(self.max_sec * SAMPLE_RATE)
        for i in range(0, max(1, audio.size), step):
            self._add(audio[i : i + step], meeting_start + i / SAMPLE_RATE, utt)

    def _add(self, audio: np.ndarray, meeting_start: float, utt: int) -> None:
        n = audio.size
        if self._len and (self._len + self.gap.size + n) / SAMPLE_RATE > self.max_sec:
            self.close()
        if self._len:
            self._parts.append(self.gap)
            self._len += self.gap.size
        c0 = self._len / SAMPLE_RATE
        self._parts.append(audio)
        self._len += n
        self._spans.append(Span(c0, self._len / SAMPLE_RATE, meeting_start, utt))

    def close(self) -> None:
        if self._parts:
            self.chunks.append((np.concatenate(self._parts), self._spans))
        self._parts, self._spans, self._len = [], [], 0

    def done(self) -> List[Tuple[np.ndarray, List[Span]]]:
        self.close()
        return self.chunks


def clean_segments(segs: List[Tuple[float, float, str]], duration: float) -> List[Tuple[float, float, str]]:
    """
    Drop what Whisper invents past the end of the audio. With a trimmed window the model does
    not see 30 s of padding, and it sometimes keeps writing timestamps (and repeating the last
    phrase) up to 30 s. Segments that start after the audio ends go, and so does a segment
    that only repeats the one before it.
    """
    out: List[Tuple[float, float, str]] = []
    for s0, s1, text in segs:
        if s0 >= duration - 0.2:
            continue
        if out and text.strip(" ,.।") == out[-1][2].strip(" ,.।"):
            continue
        out.append((s0, min(s1, duration), text))
    return out


def locate(spans: List[Span], t: float) -> Span:
    """The span a chunk time falls in (or the nearest one before it)."""
    i = bisect.bisect_right([s.c0 for s in spans], t) - 1
    return spans[max(0, i)]


def split_by_timestamps(tokens: List[int], timestamp_begin: int, eot: int, decode: Callable[[List[int]], str], duration: float) -> List[Tuple[float, float, str]]:
    """Whisper's "<|0.00|> text <|2.40|><|2.40|> more <|5.00|>" output as (start, end, text)."""
    segs: List[Tuple[float, float, str]] = []
    text: List[int] = []
    start: Optional[float] = None
    last = 0.0
    for tok in tokens:
        if tok >= timestamp_begin:
            t = (tok - timestamp_begin) * 0.02
            if text:
                body = decode(text).strip()
                if body:
                    segs.append((start if start is not None else last, t, body))
                text, start = [], None
            else:
                start = t
            last = t
        elif tok < eot:
            text.append(tok)
    if text:
        body = decode(text).strip()
        if body:
            segs.append((start if start is not None else last, max(duration, last), body))
    return segs


class Engine:
    def __init__(
        self,
        model: str = "large-v3-turbo",
        model_dir: Optional[str] = None,
        threads: int = 6,
        compute_type: str = "int8",
        languages: Sequence[str] = ("en", "hi"),
        vocab: Optional[Vocabulary] = None,
        local_files_only: bool = False,
        trim: bool = True,
        min_window_sec: float = 0.0,
        pad_sec: float = 3.0,
    ):
        from faster_whisper import WhisperModel

        t0 = time.time()
        self.model_name = model
        self.model = WhisperModel(
            model,
            device="cpu",
            compute_type=compute_type,
            cpu_threads=threads,
            num_workers=1,
            download_root=model_dir,
            local_files_only=local_files_only,
        )
        self.languages = [l for l in languages if l]
        self.vocab = vocab or Vocabulary()
        self.trim = trim
        self.min_window_frames = int(min_window_sec * 100)
        self.pad_frames = int(pad_sec * 100)
        self.load_sec = time.time() - t0
        log.info("loaded %s (%s, %d threads) in %.1fs", model, compute_type, threads, self.load_sec)

    # ---------- one window: encode once, detect, decode ----------

    def _features(self, audio: np.ndarray) -> np.ndarray:
        """Log-mel features, cut to the audio's own length (see `trim`) instead of 30 s."""
        feats = self.model.feature_extractor(audio)
        n = feats.shape[-1]
        full = self.model.feature_extractor.nb_max_frames  # 3000 frames = 30 s
        if self.trim:
            target = int(min(full, max(self.min_window_frames, int(np.ceil((n + self.pad_frames) / 100.0)) * 100)))
        else:
            target = full
        if n >= target:
            return np.ascontiguousarray(feats[:, :target])
        return np.ascontiguousarray(np.pad(feats, ((0, 0), (0, target - n))))

    def _language(self, enc) -> Tuple[str, float]:
        """The most likely allowed language, from an encoder output already computed."""
        if len(self.languages) == 1:
            return self.languages[0], 1.0
        probs = [(tok[2:-2], p) for tok, p in self.model.model.detect_language(enc)[0]]
        allowed = [(l, p) for l, p in probs if not self.languages or l in self.languages]
        if not allowed:
            return self.languages[0], 0.0
        return max(allowed, key=lambda x: x[1])

    def _options(self, preset: Preset, tokenizer, timestamps: bool, max_new_tokens: int):
        from faster_whisper.transcribe import TranscriptionOptions, get_suppressed_tokens

        return TranscriptionOptions(
            beam_size=preset.beam_size,
            best_of=preset.best_of,
            patience=1.0,
            length_penalty=1.0,
            repetition_penalty=1.0,
            no_repeat_ngram_size=0,
            log_prob_threshold=preset.log_prob_threshold,
            no_speech_threshold=preset.no_speech_threshold,
            compression_ratio_threshold=preset.compression_ratio_threshold,
            condition_on_previous_text=preset.carry_context,
            prompt_reset_on_temperature=0.5,
            temperatures=list(preset.temperature),
            initial_prompt=None,
            prefix=None,
            suppress_blank=True,
            suppress_tokens=get_suppressed_tokens(tokenizer, [-1]),
            without_timestamps=not timestamps,
            max_initial_timestamp=1.0,
            word_timestamps=False,
            prepend_punctuations="",
            append_punctuations="",
            multilingual=False,
            max_new_tokens=max_new_tokens,
            clip_timestamps="0",
            hallucination_silence_threshold=None,
            hotwords=self.vocab.hotwords,
        )

    def decode_window(self, audio: np.ndarray, preset: Preset, prompt: Optional[str], timestamps: bool) -> Tuple[str, float, List[Tuple[float, float, str]]]:
        """
        One window of at most 30 s: encode once, pick the language from that encoding, decode
        with faster-whisper's temperature fallback. Returns (language, probability, segments);
        segment times are seconds from the start of `audio`.
        """
        from faster_whisper.tokenizer import Tokenizer

        audio = audio[: SAMPLE_RATE * 30]
        enc = self.model.encode(self._features(audio))
        lang, prob = self._language(enc)
        tokenizer = Tokenizer(self.model.hf_tokenizer, True, task="transcribe", language=lang)
        dur = audio.size / SAMPLE_RATE
        # A runaway decode (repeating a phrase until the window is full) costs seconds; real
        # speech stays well under this (Hindi in Whisper's tokenizer is ~10 tokens/s).
        want = min(220, int(30 + 25 * dur))
        previous = tokenizer.encode(" " + prompt.strip()) if prompt else []
        while True:
            prompt_tokens = self.model.get_prompt(tokenizer, previous, without_timestamps=False, hotwords=self.vocab.hotwords)
            room = self.model.max_length - len(prompt_tokens) - 1
            if room >= want or not previous:
                break
            previous = previous[min(len(previous), want - room) :]  # keep the most recent context
        options = self._options(preset, tokenizer, timestamps=True, max_new_tokens=max(16, min(want, room)))
        result, avg_logprob, _temp, _cr = self.model.generate_with_fallback(enc, prompt_tokens, tokenizer, options)
        if (
            preset.no_speech_threshold is not None
            and result.no_speech_prob > preset.no_speech_threshold
            and preset.log_prob_threshold is not None
            and avg_logprob < preset.log_prob_threshold
        ):
            return lang, prob, []
        segs = clean_segments(split_by_timestamps(result.sequences_ids[0], tokenizer.timestamp_begin, tokenizer.eot, tokenizer.decode, dur), dur)
        if not timestamps and segs:
            return lang, prob, [(0.0, dur, " ".join(t for _a, _b, t in segs))]
        return lang, prob, segs

    # ---------- live: one utterance ----------

    def transcribe_utterance(self, audio: np.ndarray, preset: Preset = LIVE, context: str = "") -> Dict:
        t0 = time.time()
        spans = speech_spans(audio, preset.vad)
        speech_n = sum(e - s for s, e in spans)
        out = {
            "text": "",
            "language": None,
            "language_prob": 0.0,
            "audio_sec": round(audio.size / SAMPLE_RATE, 3),
            "speech_sec": round(speech_n / SAMPLE_RATE, 3),
            "skipped": False,
        }
        if speech_n / SAMPLE_RATE < MIN_SPEECH_SEC:
            out["skipped"] = True
            out["proc_sec"] = round(time.time() - t0, 3)
            return out
        speech = np.concatenate([audio[s:e] for s, e in spans])
        prompt = self.vocab.initial_prompt(context if preset.carry_context else "")
        texts: List[str] = []
        lang, prob = None, 0.0
        # Usually one window; a long monologue is cut into windows of max_chunk_sec.
        step = int(preset.max_chunk_sec * SAMPLE_RATE)
        for i in range(0, speech.size, step):
            piece = speech[i : i + step]
            if piece.size / SAMPLE_RATE < MIN_SPEECH_SEC:
                continue
            l, p, segs = self.decode_window(piece, preset, prompt, timestamps=False)
            if lang is None:
                lang, prob = l, p
            texts.extend(t for _a, _b, t in segs)
        out["text"] = " ".join(texts)
        out["language"] = lang
        out["language_prob"] = round(float(prob), 3)
        out["proc_sec"] = round(time.time() - t0, 3)
        return out

    # ---------- final: a speaker's whole track ----------

    def transcribe_track(
        self,
        utterances: List[Tuple[float, np.ndarray]],
        preset: Preset = FINAL,
        on_progress: Optional[Callable[[float], None]] = None,
        run: Optional[Callable[[Callable[[], object]], object]] = None,
    ) -> List[Dict]:
        """
        Re-transcribe one speaker's utterances, given as (meeting start sec, audio). Speech from
        consecutive utterances is joined into chunks of up to preset.max_chunk_sec, so Whisper
        sees whole sentences with context and no window is wasted on padding, and each chunk is
        prompted with the previous chunk's text. Returns one line per utterance that had speech,
        with start/end in meeting seconds.

        `run` executes one chunk (the job queue passes itself so live work can go in between).
        """
        builder = ChunkBuilder(preset.max_chunk_sec)
        for i, (start, audio) in enumerate(utterances):
            for s, e in speech_spans(audio, preset.vad):
                builder.add(audio[s:e], start + s / SAMPLE_RATE, i)
        chunks = builder.done()
        texts: Dict[int, List[str]] = {}
        bounds: Dict[int, List[float]] = {}
        langs: Dict[int, str] = {}
        context = ""
        for k, (audio, spans) in enumerate(chunks):
            if audio.size / SAMPLE_RATE >= MIN_SPEECH_SEC:

                def one(audio=audio, context=context):
                    prompt = self.vocab.initial_prompt(context if preset.carry_context else "")
                    return self.decode_window(audio, preset, prompt, timestamps=True)

                lang, _prob, segs = run(one) if run else one()
                for s0, s1, text in segs:
                    # A segment belongs to the utterance its middle falls in.
                    span = locate(spans, (s0 + s1) / 2)
                    first = locate(spans, s0)
                    m_start = first.m0 + max(0.0, s0 - first.c0)
                    end_span = locate(spans, max(s0, s1 - 0.01))
                    m_end = end_span.m0 + max(0.0, min(s1, end_span.c1) - end_span.c0)
                    texts.setdefault(span.utt, []).append(text)
                    b = bounds.setdefault(span.utt, [m_start, m_end])
                    b[0], b[1] = min(b[0], m_start), max(b[1], m_end)
                    langs.setdefault(span.utt, lang)
                    context = (context + " " + text)[-1000:]
            if on_progress:
                on_progress((k + 1) / len(chunks))
        return [
            {"utt": i, "start": round(bounds[i][0], 2), "end": round(bounds[i][1], 2), "text": " ".join(texts[i]), "language": langs.get(i)}
            for i in sorted(texts)
        ]
