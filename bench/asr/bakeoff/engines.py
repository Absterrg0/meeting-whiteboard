"""
The bake-off candidates, as engines the service's own worker can run (worker.py).

Every candidate is the service's Engine (asr/meeting_asr/engine.py) with the service's presets
and vocabulary; the subclass below only adds what a candidate changes:

  today      large-v3-turbo int8, exactly as the service runs it (vocabulary prompt and hotwords
             from config/vocabulary.txt, language detection limited to en and hi).
  memory     today, plus per-speaker language memory in the final pass: each chunk's language is
             picked from the mean of its own en/hi probabilities and the mean of the earlier
             chunks of the same speaker's track. The live pass gets no memory, because the Node
             side does not tell the worker who is speaking.
  large-v3   Systran/faster-whisper-large-v3, int8, with the memory.
  hinglish   Trelis/whisper-hinglish-preview converted to CTranslate2 (convert_hinglish.py), int8,
             with the memory, and the model's <|mixedcode|> token after <|hi|> as its card says.
  conformer  large-v3-turbo picks the language (one encoder pass, as today); audio picked as
             Hindi goes to AI4Bharat IndicConformer Hindi (ONNX, int8, CTC head) instead of
             Whisper's decoder. English stays with Whisper.

Pick one with BAKEOFF_CANDIDATE; models are looked up under BAKEOFF_MODELS.
"""
from __future__ import annotations

import os
import sys
import threading
from types import SimpleNamespace
from pathlib import Path
from typing import Dict, List, Optional, Tuple

import numpy as np

sys.path.insert(0, str(Path(__file__).resolve().parents[3] / "asr"))

from meeting_asr.engine import Engine  # noqa: E402
from meeting_asr.presets import FINAL, SAMPLE_RATE  # noqa: E402
from meeting_asr.vocab import load_vocabulary  # noqa: E402

CANDIDATES: Dict[str, dict] = {
    "today": {"model": "large-v3-turbo"},
    "memory": {"model": "large-v3-turbo", "lang_memory": True},
    "large-v3": {"model": "large-v3", "lang_memory": True},
    "hinglish": {"model": "hinglish", "lang_memory": True, "mixedcode": True, "no_timestamps": True},
    # Probes for the Hinglish model's settings (not candidates).
    "hinglish-ts": {"model": "hinglish", "lang_memory": True, "mixedcode": True},
    "hinglish-noprompt": {"model": "hinglish", "lang_memory": True, "mixedcode": True, "no_timestamps": True, "no_vocab": True},
    "conformer": {"model": "large-v3-turbo", "hindi_route": True},
}

# Where each model is, under BAKEOFF_MODELS (a Hugging Face cache dir, plus the converted model).
MODEL_PATHS = {
    "large-v3-turbo": "large-v3-turbo",  # faster-whisper's alias, resolved in its download_root
    "large-v3": "large-v3",
    "hinglish": "hinglish-ct2",
    "conformer": "models--OpenVoiceOS--ai4bharat-indicconformer-hi-onnx",
}


class _Hindi(Exception):
    def __init__(self, lang: str, prob: float):
        self.lang, self.prob = lang, prob


class Conformer:
    """AI4Bharat IndicConformer Hindi through onnx-asr (int8 weights)."""

    def __init__(self, path: str, threads: int):
        import onnx_asr
        import onnxruntime as ort

        so = ort.SessionOptions()
        so.intra_op_num_threads = threads
        so.inter_op_num_threads = 1
        snap = sorted((Path(path) / "snapshots").iterdir())[-1] if (Path(path) / "snapshots").exists() else Path(path)
        self.model = onnx_asr.load_model("nemo-conformer-ctc", str(snap), quantization="int8", sess_options=so)

    def __call__(self, audio: np.ndarray) -> str:
        return str(self.model.recognize(audio.astype(np.float32), sample_rate=SAMPLE_RATE)).strip()


class BakeoffEngine(Engine):
    def __init__(self, *args, lang_memory: bool = False, mixedcode: bool = False, hindi: Optional[Conformer] = None, no_timestamps: bool = False, **kw):
        super().__init__(*args, **kw)
        self.no_timestamps = no_timestamps
        self.lang_memory = lang_memory
        self.hindi = hindi
        self._mem = threading.local()
        self.mixedcode_id: Optional[int] = None
        if mixedcode:
            self.mixedcode_id = self.model.hf_tokenizer.token_to_id("<|mixedcode|>")
            if self.mixedcode_id is None:
                raise RuntimeError("the model's tokenizer has no <|mixedcode|> token")
            orig = self.model.get_prompt

            def get_prompt(tokenizer, previous_tokens, without_timestamps=False, prefix=None, hotwords=None):
                p = orig(tokenizer, previous_tokens, without_timestamps=without_timestamps or self.no_timestamps, prefix=prefix, hotwords=hotwords)
                if tokenizer.language_code == "hi":
                    i = p.index(tokenizer.sot) + 1  # the language token
                    p = p[: i + 1] + [self.mixedcode_id] + p[i + 1 :]
                return p

            self.model.get_prompt = get_prompt

            # CTranslate2 returns the prompt tokens after the language token as part of the
            # result ([<|mixedcode|>, <|transcribe|>, <|notimestamps|>, text...]). Suppressing the
            # token cannot remove that echo, and the engine reads 51866 as a 30.02 s timestamp and
            # drops the whole text as "past the end of the audio". Drop it from the result.
            gwf = self.model.generate_with_fallback
            mid = self.mixedcode_id

            def generate_with_fallback(enc, prompt, tokenizer, options):
                result, avg_logprob, temp, cr = gwf(enc, prompt, tokenizer, options)
                ids = [t for t in result.sequences_ids[0] if t != mid]
                fixed = SimpleNamespace(sequences_ids=[ids], no_speech_prob=result.no_speech_prob)
                return fixed, avg_logprob, temp, cr

            self.model.generate_with_fallback = generate_with_fallback
        self.languages_seen: Dict[str, int] = {}

    def _options(self, preset, tokenizer, timestamps, max_new_tokens):
        # The Hinglish fine-tune was trained without timestamp tokens: asked for them, it loops.
        # Without them a window comes back as one segment, which the final pass assigns to the
        # utterance its middle falls in.
        opts = super()._options(preset, tokenizer, timestamps and not self.no_timestamps, max_new_tokens)
        if self.mixedcode_id is not None:
            # The model also writes <|mixedcode|> in its output, and the engine reads any id past
            # the timestamp base as a timestamp (51866 = "30.02 s"), so the text after it was lost.
            import dataclasses

            extra = list(opts.suppress_tokens) + [self.mixedcode_id]
            opts = opts._replace(suppress_tokens=extra) if hasattr(opts, "_replace") else dataclasses.replace(opts, suppress_tokens=extra)
        return opts

    # Per-speaker memory: the final pass transcribes one speaker's track at a time, on the
    # worker thread, chunk by chunk (live utterances may run in between, on the same thread, so
    # the memory is only used by calls that come from transcribe_track).
    def transcribe_track(self, utterances, preset=FINAL, on_progress=None, run=None):
        if not self.lang_memory:
            return super().transcribe_track(utterances, preset, on_progress=on_progress, run=run)
        history: List[Dict[str, float]] = []

        def wrapped(fn):
            def one():
                self._mem.history = history
                try:
                    return fn()
                finally:
                    self._mem.history = None

            return run(one) if run else one()

        return super().transcribe_track(utterances, preset, on_progress=on_progress, run=wrapped)

    def _language(self, enc) -> Tuple[str, float]:
        if len(self.languages) == 1:
            lang, prob = self.languages[0], 1.0
        else:
            probs = {tok[2:-2]: p for tok, p in self.model.model.detect_language(enc)[0]}
            allowed = {l: probs.get(l, 0.0) for l in self.languages}
            total = sum(allowed.values()) or 1.0
            allowed = {l: p / total for l, p in allowed.items()}
            history = getattr(self._mem, "history", None)
            score = dict(allowed)
            if history:
                for l in score:
                    score[l] = 0.5 * allowed[l] + 0.5 * sum(h[l] for h in history) / len(history)
            if history is not None:
                history.append(allowed)
            lang = max(score, key=score.get)
            prob = score[lang]
        self.languages_seen[lang] = self.languages_seen.get(lang, 0) + 1
        if self.hindi is not None and lang == "hi":
            raise _Hindi(lang, prob)
        return lang, prob

    def _decode_once(self, audio, preset, prompt, language=None):
        if self.hindi is not None:
            piece = audio[: SAMPLE_RATE * 30]
            dur = piece.size / SAMPLE_RATE
            if language and language[0] == "hi":
                return language[0], language[1], [(0.0, dur, self.hindi(piece))], True
            try:
                return super()._decode_once(audio, preset, prompt, language)
            except _Hindi as h:
                return h.lang, h.prob, [(0.0, dur, self.hindi(piece))], True
        return super()._decode_once(audio, preset, prompt, language)


class GroqEngine(Engine):
    """
    The service's Engine with Groq's hosted Whisper in place of the local model: the service's
    own VAD, utterance and final-pass chunking (transcribe_utterance, transcribe_track) run as
    they are; each window they would decode goes to Groq instead (groq_asr.transcribe, paced by
    the shared per-model ledger). The prompt is the one the service builds for the window, plus
    the vocabulary terms (the local model gets those as hotwords).
    """

    def __init__(self, model: str, language: Optional[str], vocab, languages=("en", "hi")):
        import time as _time

        import groq_asr

        self.groq = groq_asr
        self.groq_model = model
        self.groq_language = language
        self.model_name = f"groq/{groq_asr.MODELS[model]}"
        self.languages = list(languages)
        self.vocab = vocab
        self.load_sec = 0.0
        self.ledger = groq_asr.Ledger(model)
        self.languages_seen: Dict[str, int] = {}
        self._t = _time

    def decode_window(self, audio, preset, prompt, timestamps=True):
        terms = self.vocab.hotwords
        full = f"{prompt} Terms: {terms}." if prompt and terms else (prompt or None)
        audio = audio[: SAMPLE_RATE * 30]
        dur = audio.size / SAMPLE_RATE
        resp, _rec = self.groq.transcribe(audio, self.groq_model, self.groq_language, full, "svc-final" if timestamps else "svc-live", self.ledger)
        name = (resp.get("language") or "").lower()
        lang = {"hindi": "hi", "english": "en"}.get(name, name[:2] or "hi")
        self.languages_seen[lang] = self.languages_seen.get(lang, 0) + 1
        if timestamps:
            segs = [(float(x["start"]), min(float(x["end"]), dur), (x.get("text") or "").strip()) for x in resp.get("segments") or []]
            segs = [x for x in segs if x[2] and x[0] < dur]
        else:
            text = (resp.get("text") or "").strip()
            segs = [(0.0, dur, text)] if text else []
        return lang, 1.0, segs


def build(name: str, models: str, threads: int, vocab_file: Optional[str]):
    if name.startswith("groq-"):
        # groq-<turbo|large-v3>[-<hi|en>]: model, and the language passed to Groq (default: detect)
        rest = name[len("groq-") :]
        lang = None
        for l in ("hi", "en"):
            if rest.endswith("-" + l):
                rest, lang = rest[: -len(l) - 1], l
        return GroqEngine(rest, lang, load_vocabulary(vocab_file))
    spec = CANDIDATES[name]
    model = MODEL_PATHS[spec["model"]]
    local = Path(models) / model
    hindi = Conformer(str(Path(models) / MODEL_PATHS["conformer"]), threads) if spec.get("hindi_route") else None
    return BakeoffEngine(
        model=str(local) if local.exists() else model,
        model_dir=models,
        threads=threads,
        compute_type="int8",
        languages=["en", "hi"],
        vocab=load_vocabulary(None if spec.get("no_vocab") else vocab_file),
        local_files_only=True,
        lang_memory=spec.get("lang_memory", False),
        mixedcode=spec.get("mixedcode", False),
        no_timestamps=spec.get("no_timestamps", False),
        hindi=hindi,
    )


def from_env():
    return build(
        os.environ.get("BAKEOFF_CANDIDATE", "today"),
        os.environ["BAKEOFF_MODELS"],
        int(os.environ.get("ASR_THREADS", "8")),
        os.environ.get("ASR_VOCAB_FILE"),
    )
