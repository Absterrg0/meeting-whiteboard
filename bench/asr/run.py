"""
Run one benchmark configuration in this process and print one JSON line with the results.
Each configuration gets its own process, so peak RSS is that configuration's own.

  taskset -c 0-5 python -I bench/asr/run.py --samples DIR --set mixed --model large-v3-turbo \
      --preset live --languages en,hi --model-dir DIR [--vocab config/vocabulary.txt]

--preset live   each clip on its own, the live settings (what the service does during the call)
--preset final  all clips of the set as one speaker's track, the final-pass settings
                (chunks of up to 28 s of speech, beam 5, previous chunk as the prompt)
--languages     en,hi (detection restricted to these; the service default), "auto"
                (Whisper's own detection over all languages) or one code ("hi")
"""
import argparse
import json
import os
import re
import resource
import sys
import time
import unicodedata

sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "..", "asr"))

import numpy as np  # noqa: E402
import soundfile as sf  # noqa: E402

from meeting_asr.engine import Engine  # noqa: E402
from meeting_asr.presets import PRESETS  # noqa: E402
from meeting_asr.vocab import load_vocabulary  # noqa: E402

LATIN = re.compile(r"[A-Za-z]")
DEVANAGARI = re.compile(r"[ऀ-ॿ]")
ARABIC = re.compile(r"[؀-ۿ]")


def normalize(text: str) -> str:
    # Lowercase, drop punctuation (Unicode P*/S*), keep letters, digits and combining marks
    # (Devanagari vowel signs are marks; dropping them would make Hindi look better than it is).
    text = unicodedata.normalize("NFC", text.lower())
    text = "".join(" " if unicodedata.category(c)[0] in "PS" else c for c in text)
    return " ".join(text.split())


def script_of(word: str) -> str:
    if DEVANAGARI.search(word):
        return "devanagari"
    if ARABIC.search(word):
        return "arabic"
    if LATIN.search(word):
        return "latin"
    return "other"


def peak_rss_mb() -> float:
    return resource.getrusage(resource.RUSAGE_SELF).ru_maxrss / 1024


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--samples", required=True)
    ap.add_argument("--set", required=True)
    ap.add_argument("--model", default="large-v3-turbo")
    ap.add_argument("--model-dir", default=None)
    ap.add_argument("--preset", choices=["live", "final"], default="live")
    ap.add_argument("--languages", default="en,hi")
    ap.add_argument("--vocab", default=None)
    ap.add_argument("--threads", type=int, default=6)
    ap.add_argument("--compute-type", default="int8")
    ap.add_argument("--limit", type=int, default=0)
    ap.add_argument("--no-trim", action="store_true", help="pad every window to 30 s (Whisper's default)")
    ap.add_argument("--pad-features", action="store_true", help="pad the log-mel features with zeros (faster-whisper's way) instead of the audio with silence")
    ap.add_argument("--context", action="store_true", help="final pass: prompt each chunk with the previous chunk's text (measured worse; off in the preset)")
    ap.add_argument("--min-window", type=float, default=0.0, help="shortest encoder window in seconds when trimming")
    ap.add_argument("--label", default="")
    ap.add_argument("--hyps", default=None, help="write per-clip hypotheses here (jsonl)")
    a = ap.parse_args()

    import jiwer

    langs = [] if a.languages == "auto" else a.languages.split(",")
    vocab = load_vocabulary(a.vocab)
    rss0 = peak_rss_mb()
    engine = Engine(a.model, model_dir=a.model_dir, threads=a.threads, compute_type=a.compute_type, languages=langs, vocab=vocab, local_files_only=True, trim=not a.no_trim, min_window_sec=a.min_window, pad_audio=not a.pad_features)
    rss_loaded = peak_rss_mb()
    d = os.path.join(a.samples, a.set)
    refs = [json.loads(l) for l in open(os.path.join(d, "refs.jsonl"), encoding="utf-8")]
    if a.limit:
        refs = refs[: a.limit]
    clips = [sf.read(os.path.join(d, r["id"] + ".wav"), dtype="float32")[0] for r in refs]
    audio_sec = sum(c.size for c in clips) / 16000
    preset = PRESETS[a.preset]
    if a.context:
        import dataclasses

        preset = dataclasses.replace(preset, carry_context=True)

    # Warm-up (first call allocates buffers), not timed.
    engine.transcribe_utterance(clips[0][: 16000 * 3], preset)

    hyps = []
    langs_out = []
    proc = []
    t0 = time.time()
    if a.preset == "live":
        for c in clips:
            s = time.time()
            r = engine.transcribe_utterance(c, preset)
            proc.append((time.time() - s, c.size / 16000))
            hyps.append(r["text"])
            langs_out.append(r["language"])
    else:
        # The clips play one after another as one speaker's track, 2 s apart.
        utts, t = [], 0.0
        for c in clips:
            utts.append((t, c))
            t += c.size / 16000 + 2.0
        lines = engine.transcribe_track(utts, preset)
        by_utt = {l["utt"]: l for l in lines}
        hyps = [by_utt[i]["text"] if i in by_utt else "" for i in range(len(clips))]
        langs_out = [by_utt[i]["language"] if i in by_utt else None for i in range(len(clips))]
    wall = time.time() - t0

    ref_n = [normalize(r["ref"]) for r in refs]
    hyp_n = [normalize(h) for h in hyps]
    # Corpus-level WER/CER over the set (empty hypotheses count as deletions).
    # WER/CER over the whole set as one text: the final pass may put a sentence on the
    # neighbouring clip, which per-clip scoring would count twice.
    wer = jiwer.wer(" ".join(ref_n), " ".join(hyp_n))
    cer = jiwer.cer(" ".join(ref_n), " ".join(hyp_n))
    words = [w for h in hyp_n for w in h.split()]
    scripts = {}
    for w in words:
        k = script_of(w)
        scripts[k] = scripts.get(k, 0) + 1
    total = max(1, len(words))
    # Mixed set: share of the reference's English (Latin-script) terms that come out in Latin
    # script, counted over the whole set (the final pass may put a word on the neighbouring clip).
    from collections import Counter

    hyp_words = Counter(w for h in hyp_n for w in h.split())
    ref_terms = Counter(w for r in ref_n for w in r.split() if script_of(w) == "latin" and len(w) >= 3)
    term_total = sum(ref_terms.values())
    term_hits = sum(min(n, hyp_words[w]) for w, n in ref_terms.items())
    lang_counts = {}
    for l in langs_out:
        lang_counts[str(l)] = lang_counts.get(str(l), 0) + 1

    result = {
        "label": a.label,
        "set": a.set,
        "model": a.model,
        "compute_type": a.compute_type,
        "preset": a.preset,
        "languages": a.languages,
        "vocab": bool(a.vocab),
        "trim": not a.no_trim,
        "min_window": a.min_window,
        "pad_audio": not a.pad_features,
        "context": preset.carry_context,
        "threads": a.threads,
        "clips": len(clips),
        "audio_sec": round(audio_sec, 1),
        "wall_sec": round(wall, 1),
        "rtf": round(wall / audio_sec, 3),
        "live_latency_p50": round(sorted(p for p, _ in proc)[len(proc) // 2], 2) if proc else None,
        "live_latency_max": round(max(p for p, _ in proc), 2) if proc else None,
        "wer": round(wer, 3),
        "cer": round(cer, 3),
        "english_terms_kept": round(term_hits / term_total, 3) if term_total else None,
        "scripts": {k: round(v / total, 3) for k, v in sorted(scripts.items())},
        "detected": lang_counts,
        "empty": sum(1 for h in hyps if not h.strip()),
        "load_sec": round(engine.load_sec, 1),
        "cpu": next((l.split(":", 1)[1].strip() for l in open("/proc/cpuinfo") if l.startswith("model name")), "?"),
        "rss_before_load_mb": round(rss0),
        "rss_after_load_mb": round(rss_loaded),
        "peak_rss_mb": round(peak_rss_mb()),
    }
    print(json.dumps(result, ensure_ascii=False))
    if a.hyps:
        with open(a.hyps, "w", encoding="utf-8") as f:
            for r, h, l in zip(refs, hyps, langs_out):
                f.write(json.dumps({"id": r["id"], "ref": r["ref"], "hyp": h, "language": l}, ensure_ascii=False) + "\n")


if __name__ == "__main__":
    main()
