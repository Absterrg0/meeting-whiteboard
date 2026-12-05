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
"""
from __future__ import annotations

import os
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


def parse_vocabulary(text: str) -> Vocabulary:
    prompt: List[str] = []
    terms: List[str] = []
    seen = set()
    for raw in text.splitlines():
        line = raw.strip()
        if not line or line.startswith("#"):
            continue
        if line.lower().startswith("prompt:"):
            p = line[len("prompt:") :].strip()
            if p:
                prompt.append(p)
            continue
        key = line.lower()
        if key not in seen:
            seen.add(key)
            terms.append(line)
    return Vocabulary(prompt=" ".join(prompt)[:MAX_PROMPT_CHARS], terms=terms)


def load_vocabulary(path: Optional[str]) -> Vocabulary:
    if not path or not os.path.exists(path):
        return Vocabulary()
    with open(path, encoding="utf-8") as f:
        return parse_vocabulary(f.read())
