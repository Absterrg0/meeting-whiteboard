"""
Trelis/whisper-hinglish-preview (Apache-2.0, a fine-tune of openai/whisper-large-v3) to
CTranslate2, so faster-whisper can load it like any other model. Weights stored as float16 and
loaded as int8 by the engine, like Systran's faster-whisper conversions. The repo has no
tokenizer.json; transformers builds one from its vocab.json, merges.txt and added_tokens.json
(which hold <|mixedcode|>), and faster-whisper reads it from the output directory.

    .venv-conv/bin/python -I convert_hinglish.py --src <snapshot dir> --out <models>/hinglish-ct2
"""
import argparse
import json
import shutil
from pathlib import Path

ap = argparse.ArgumentParser()
ap.add_argument("--src", required=True)
ap.add_argument("--out", required=True)
a = ap.parse_args()

from ctranslate2.converters import TransformersConverter  # noqa: E402
from transformers import WhisperTokenizerFast  # noqa: E402

out = Path(a.out)
TransformersConverter(a.src, copy_files=["preprocessor_config.json"], load_as_float16=True).convert(str(out), quantization="float16", force=True)
tok = WhisperTokenizerFast.from_pretrained(a.src)
tok.backend_tokenizer.save(str(out / "tokenizer.json"))
vocab = json.loads((out / "vocabulary.json").read_text()) if (out / "vocabulary.json").exists() else None
mc = tok.convert_tokens_to_ids("<|mixedcode|>")
print(json.dumps({"out": str(out), "vocabulary": len(vocab) if vocab else None, "mixedcode_id": mc, "tokenizer_size": len(tok), "files": sorted(p.name for p in out.iterdir())}))
