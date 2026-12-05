"""
Transcription settings, shared by the worker and the benchmark (bench/asr/run.py), so the
numbers in docs/asr-benchmark.md are measured with exactly what the service runs.

live:  one utterance at a time while the call runs. Greedy decoding, no conditioning on
       earlier text, one temperature fallback. Fast, and an utterance never waits on another.
final: the second pass after the call. Beam search 5, the full temperature fallback, and a
       speaker's utterances joined into chunks of up to 24 s, so Whisper sees whole sentences.
       Prompting each chunk with the previous chunk's text was measured and made things worse:
       Whisper copies the prompt (docs/asr-benchmark.md).
"""
from __future__ import annotations

from dataclasses import dataclass, field
from typing import Optional, Tuple

SAMPLE_RATE = 16000


@dataclass(frozen=True)
class Preset:
    name: str
    beam_size: int
    best_of: int
    temperature: Tuple[float, ...]
    # Prompt each chunk with the previous chunk's text (same speaker).
    carry_context: bool
    # Silero VAD (faster_whisper.vad.VadOptions) used to drop silence before Whisper.
    vad: dict = field(default_factory=dict)
    # Chunks sent to Whisper are at most this long (seconds of speech); one Whisper window is 30 s.
    max_chunk_sec: float = 28.0
    no_speech_threshold: Optional[float] = 0.6
    log_prob_threshold: Optional[float] = -1.0
    # Whisper's repetition check is gzip's compression ratio of the text. Its default, 2.4, is
    # tuned for Latin script: Devanagari UTF-8 compresses better, normal Hindi output measures
    # 2.0-2.3, and the false alarms send whole chunks through slow sampling fallbacks. Real
    # loops score far higher, and collapse_repeats() catches what remains.
    compression_ratio_threshold: Optional[float] = 3.0


LIVE = Preset(
    name="live",
    beam_size=1,
    best_of=1,
    temperature=(0.0, 0.4),
    carry_context=False,
    vad={"threshold": 0.5, "min_silence_duration_ms": 500, "speech_pad_ms": 200, "min_speech_duration_ms": 120},
)

FINAL = Preset(
    name="final",
    beam_size=5,
    best_of=5,
    temperature=(0.0, 0.2, 0.4, 0.6, 0.8, 1.0),
    carry_context=False,
    vad={"threshold": 0.5, "min_silence_duration_ms": 500, "speech_pad_ms": 250, "min_speech_duration_ms": 120},
    # Fast Hindi is ~16 tokens/s: 24 s of it still fits in one decode next to the prompt.
    max_chunk_sec=24.0,
)

PRESETS = {"live": LIVE, "final": FINAL}

# Less speech than this after VAD: the utterance is dropped without calling Whisper.
MIN_SPEECH_SEC = 0.3
