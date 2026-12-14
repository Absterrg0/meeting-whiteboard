"""
Download and select the benchmark audio (public data, no account needed).

  english : FLEURS en_us dev   https://huggingface.co/datasets/google/fleurs   (CC BY 4.0)
  hindi   : FLEURS hi_in dev   same
  mixed   : MUCS 2021 Hindi-English code-switched test set, as mirrored on Hugging Face at
            https://huggingface.co/datasets/dianavdavidson/MUCS-Hinglish (CC BY 4.0),
            file data/test-00000-of-00002.parquet. Spoken-tutorial lectures: Hindi in
            Devanagari with English terms in Latin script.

Writes <out>/<set>/<id>.wav (16 kHz mono) and <out>/<set>/refs.jsonl.

  python -I bench/asr/prepare.py --raw /path/raw --out /path/samples --per-set 30
"""
import argparse
import csv
import io
import json
import os
import random
import tarfile
import urllib.request

import numpy as np
import soundfile as sf

HF = "https://huggingface.co/datasets"
SOURCES = {
    "hi_in-dev.tar.gz": f"{HF}/google/fleurs/resolve/main/data/hi_in/audio/dev.tar.gz",
    "hi_in-dev.tsv": f"{HF}/google/fleurs/resolve/main/data/hi_in/dev.tsv",
    "en_us-dev.tar.gz": f"{HF}/google/fleurs/resolve/main/data/en_us/audio/dev.tar.gz",
    "en_us-dev.tsv": f"{HF}/google/fleurs/resolve/main/data/en_us/dev.tsv",
    "mucs-test-0.parquet": f"{HF}/dianavdavidson/MUCS-Hinglish/resolve/main/data/test-00000-of-00002.parquet",
}


def fetch(raw):
    os.makedirs(raw, exist_ok=True)
    for name, url in SOURCES.items():
        path = os.path.join(raw, name)
        if not os.path.exists(path):
            print("downloading", url)
            urllib.request.urlretrieve(url, path + ".part")
            os.replace(path + ".part", path)


def fleurs(raw, lang, n, rng):
    rows = list(csv.reader(open(os.path.join(raw, f"{lang}-dev.tsv"), encoding="utf-8"), delimiter="\t", quoting=csv.QUOTE_NONE))
    # One recording per sentence id, so no sentence is counted twice.
    by_sentence = {}
    for r in rows:
        by_sentence.setdefault(r[0], r)
    picked = rng.sample(sorted(by_sentence.values()), n * 2)
    want = {r[1]: r for r in picked}
    out = []
    with tarfile.open(os.path.join(raw, f"{lang}-dev.tar.gz")) as tar:
        for m in tar:
            name = os.path.basename(m.name)
            if name in want:
                audio, sr = sf.read(io.BytesIO(tar.extractfile(m).read()), dtype="float32")
                assert sr == 16000, sr
                r = want[name]
                out.append({"id": name[:-4], "audio": audio, "ref": r[2], "source": f"google/fleurs {lang} dev, sentence {r[0]}, {name}"})
    out.sort(key=lambda x: x["id"])
    return [x for x in out if 3 <= x["audio"].size / 16000 <= 25][:n]


def mucs(raw, n, rng):
    import pyarrow.parquet as pq

    t = pq.read_table(os.path.join(raw, "mucs-test-0.parquet"))
    rows = [r for r in t.to_pylist() if 0.15 <= r["ratio_english_words"] <= 0.6]
    rng.shuffle(rows)
    out, per_speaker = [], {}
    for r in rows:
        if per_speaker.get(r["speaker_id"], 0) >= 3:
            continue
        audio, sr = sf.read(io.BytesIO(r["audio"]["bytes"]), dtype="float32")
        if sr != 16000 or not 3 <= audio.size / sr <= 25:
            continue
        per_speaker[r["speaker_id"]] = per_speaker.get(r["speaker_id"], 0) + 1
        out.append({"id": r["segment_id"], "audio": audio, "ref": r["transcript"], "source": f"dianavdavidson/MUCS-Hinglish test-00000, segment {r['segment_id']} (English ratio {r['ratio_english_words']:.2f})"})
        if len(out) == n:
            break
    return out


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--raw", required=True)
    ap.add_argument("--out", required=True)
    ap.add_argument("--per-set", type=int, default=30)
    a = ap.parse_args()
    fetch(a.raw)
    sets = {
        "english": fleurs(a.raw, "en_us", a.per_set, random.Random(1)),
        "hindi": fleurs(a.raw, "hi_in", a.per_set, random.Random(2)),
        "mixed": mucs(a.raw, a.per_set, random.Random(3)),
    }
    for name, items in sets.items():
        d = os.path.join(a.out, name)
        os.makedirs(d, exist_ok=True)
        with open(os.path.join(d, "refs.jsonl"), "w", encoding="utf-8") as f:
            for it in items:
                sf.write(os.path.join(d, it["id"] + ".wav"), it["audio"], 16000, subtype="PCM_16")
                f.write(json.dumps({"id": it["id"], "ref": it["ref"], "sec": round(it["audio"].size / 16000, 2), "source": it["source"]}, ensure_ascii=False) + "\n")
        total = sum(it["audio"].size for it in items) / 16000
        print(f"{name}: {len(items)} clips, {total / 60:.1f} min")


if __name__ == "__main__":
    np.seterr(all="ignore")
    main()
