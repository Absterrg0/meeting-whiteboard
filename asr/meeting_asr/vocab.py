"""
Team vocabulary: names and terms Whisper should spell the team's way.

File format (config/vocabulary.txt by default, ASR_VOCAB_FILE to override):

    # comment
    prompt: a sentence in the style of the calls (sets the initial prompt)
    Kurama
    KNOWIDEA
    faster-whisper

Lines starting with "prompt:" are joined into the initial prompt. Every other non-empty line
is a term. Terms go to faster-whisper's `hotwords` (and, when there is no prompt line, into a
short generated prompt). Whisper's prompt window is about 224 tokens, so the text is capped.

A term line may list misheard forms after "=": `OpenClaw = open-claw | open claw`. Only the
term reaches Whisper; the misheard forms are for the doc agents (src/agent/vocab.ts).

The env var VOCAB adds terms in the same format, separated by commas or semicolons. They come
first, so they are inside the hotword cap.

Prompt leakage: when an utterance starts unclearly, Whisper sometimes copies the start of its
prompt into the text (docs/asr-benchmark.md). Hotwords sit at the front of that prompt, so a
leak looks like a run of hotwords or the prompt's first words. `strip_leak` removes both.
"""
from __future__ import annotations

import os
import re
from dataclasses import dataclass, field
from typing import List, Optional

# Whisper keeps at most half its 448-token context for the prompt; stay well below that in
# characters (Devanagari costs several tokens per character in Whisper's tokenizer).
MAX_PROMPT_CHARS = 400
MAX_HOTWORDS_CHARS = 300
MAX_CONTEXT_CHARS = 150


@dataclass
class Vocabulary:
    prompt: str = ""
    terms: List[str] = field(default_factory=list)

    @property
    def hotwords(self) -> Optional[str]:
        if not self.terms:
            return None
        out: List[str] = []
        size = 0
        for t in self.terms:
            if size + len(t) + 2 > MAX_HOTWORDS_CHARS:
                break
            out.append(t)
            size += len(t) + 2
        return ", ".join(out)

    def initial_prompt(self, context: str = "") -> Optional[str]:
        """The prompt for one chunk: the configured prompt plus the tail of earlier text."""
        base = self.prompt or (f"Terms: {self.hotwords}." if self.terms else "")
        if context:
            # Only the end of the previous text: a long prompt slows beam search down and takes
            # tokens the answer needs (Whisper's context is 448 tokens in all).
            room = min(MAX_CONTEXT_CHARS, MAX_PROMPT_CHARS - len(base) - 1)
            tail = context[-room:] if room > 0 else ""
            # Start the carried context at a word boundary.
            if tail and len(context) > room and " " in tail:
                tail = tail[tail.index(" ") + 1 :]
            text = f"{base} {tail}".strip()
        else:
            text = base[:MAX_PROMPT_CHARS]
        return text or None


def _term(line: str) -> str:
    """The canonical term of a vocabulary line ("OpenClaw = open-claw | open claw" -> "OpenClaw")."""
    return line.split("=", 1)[0].strip()


def parse_vocabulary(text: str, extra: str = "") -> Vocabulary:
    prompt: List[str] = []
    terms: List[str] = []
    seen = set()
    lines = [x for x in re.split(r"[,;\n]", extra or "")] + text.splitlines()
    for raw in lines:
        line = raw.strip()
        if not line or line.startswith("#"):
            continue
        if line.lower().startswith("prompt:"):
            p = line[len("prompt:") :].strip()
            if p:
                prompt.append(p)
            continue
        term = _term(line)
        key = term.lower()
        if term and key not in seen:
            seen.add(key)
            terms.append(term)
    return Vocabulary(prompt=" ".join(prompt)[:MAX_PROMPT_CHARS], terms=terms)


def load_vocabulary(path: Optional[str], extra: Optional[str] = None) -> Vocabulary:
    if extra is None:
        extra = os.environ.get("VOCAB", "")
    text = ""
    if path and os.path.exists(path):
        with open(path, encoding="utf-8") as f:
            text = f.read()
    return parse_vocabulary(text, extra)


def _norm(s: str) -> str:
    return re.sub(r"[^\w]+", " ", s.lower()).strip()


def strip_leak(text: str, vocab: Vocabulary) -> str:
    """
    Removes prompt text that Whisper copied into a line: a leading run of three or more
    hotwords ("OpenClaw, Kurama, Kakashi, ..."), or the prompt's first words (at least four) at
    the start of the line. Text that merely mentions a term is left alone.
    """
    out = text.strip()
    if not out:
        return out
    terms = {_norm(t) for t in vocab.terms if _norm(t)}
    if terms:
        # Items end at a comma, a semicolon or a sentence-ending period ("Node.js" stays whole).
        parts = re.split(r"(\s*(?:[,;]|\.(?=\s|$))\s*)", out)
        # parts alternates [item, sep, item, sep, ...]; count leading items that are hotwords.
        n = 0
        while n * 2 < len(parts) and _norm(parts[n * 2]) in terms:
            n += 1
        if n >= 3:
            rest = "".join(parts[n * 2 :]).lstrip(",; .")
            out = rest.strip()
    if vocab.prompt and out:
        pw = _norm(vocab.prompt).split()
        ow = _norm(out).split()
        k = 0
        while k < len(pw) and k < len(ow) and pw[k] == ow[k]:
            k += 1
        if k >= 4:
            # Drop the same number of words from the original text.
            words = out.split()
            dropped = 0
            i = 0
            while i < len(words) and dropped < k:
                if _norm(words[i]):
                    dropped += 1
                i += 1
            out = " ".join(words[i:]).strip()
    return out
