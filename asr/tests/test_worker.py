"""Offline tests: no model, no network. A fake engine stands in for faster-whisper."""
import json
import os
import threading
import time
import urllib.request

import numpy as np
import pytest

from meeting_asr.engine import ChunkBuilder, Span, clean_segments, collapse_repeats, locate, span_times, split_by_timestamps
from meeting_asr.jobs import FINAL, LIVE, WorkQueue
from meeting_asr.presets import SAMPLE_RATE
from meeting_asr.server import App, serve
from meeting_asr.vocab import MAX_PROMPT_CHARS, load_vocabulary, parse_vocabulary, strip_leak


# ---------- vocabulary ----------


def test_vocabulary_prompt_and_terms():
    v = parse_vocabulary("# c\nprompt: KNOWIDEA call.\nKurama\n\nkurama\nDiscord\nprompt: second line\n")
    assert v.prompt == "KNOWIDEA call. second line"
    assert v.terms == ["Kurama", "Discord"]  # case-insensitive duplicates dropped
    assert v.hotwords == "Kurama, Discord"
    assert v.initial_prompt() == "KNOWIDEA call. second line"


def test_vocabulary_context_is_capped_at_a_word_boundary():
    v = parse_vocabulary("prompt: base\n")
    p = v.initial_prompt("word " * 500)
    assert p.startswith("base ")
    assert len(p) <= MAX_PROMPT_CHARS and len(p) <= len("base ") + 150
    assert "  " not in p and not p.endswith(" ")


def test_vocabulary_misheard_forms_and_env_terms():
    v = parse_vocabulary("OpenClaw = open-claw | open claw\nT3 Code\nKurama\n", extra="hp-2, Codex = codec; kurama")
    # VOCAB terms come first (inside the hotword cap); misheard forms never reach Whisper.
    assert v.terms == ["hp-2", "Codex", "kurama", "OpenClaw", "T3 Code"]
    assert "open-claw" not in v.hotwords and "codec" not in v.hotwords


def test_load_vocabulary_reads_vocab_env(tmp_path, monkeypatch):
    f = tmp_path / "v.txt"
    f.write_text("prompt: hello\nKurama\n", encoding="utf-8")
    monkeypatch.setenv("VOCAB", "OpenClaw")
    v = load_vocabulary(str(f))
    assert v.terms == ["OpenClaw", "Kurama"] and v.prompt == "hello"
    monkeypatch.delenv("VOCAB")
    assert load_vocabulary(str(tmp_path / "missing.txt")).terms == []


def test_strip_leak_removes_copied_prompt_text_only():
    v = parse_vocabulary("prompt: KNOWIDEA team call. We talk about Kurama today.\nOpenClaw\nKurama\nKakashi\nT3 Code\n")
    # A run of hotwords at the start is the prompt leaking.
    assert strip_leak("OpenClaw, Kurama, Kakashi, T3 Code. So the agent box is up.", v) == "So the agent box is up."
    assert strip_leak("OpenClaw, Kurama, Kakashi", v) == ""
    # The prompt's first words copied in front of the line.
    assert strip_leak("KNOWIDEA team call. We talk about the deploy.", v) == "the deploy."
    # Real speech that names a term or two is kept.
    assert strip_leak("OpenClaw and Kurama talk to Kakashi.", v) == "OpenClaw and Kurama talk to Kakashi."
    assert strip_leak("Kurama, Kakashi are both bots.", v) == "Kurama, Kakashi are both bots."
    assert strip_leak("KNOWIDEA team is great", v) == "KNOWIDEA team is great"


def test_vocabulary_without_prompt_uses_terms():
    v = parse_vocabulary("Kurama\nKNOWIDEA\n")
    assert v.initial_prompt() == "Terms: Kurama, KNOWIDEA."
    assert parse_vocabulary("").initial_prompt() is None


# ---------- chunking and time mapping ----------


def tone(sec):
    return np.ones(int(sec * SAMPLE_RATE), dtype=np.float32)


def test_chunk_builder_joins_utterances_and_maps_times():
    b = ChunkBuilder(max_sec=10, gap_sec=0.5)
    b.add(tone(4), meeting_start=100.0, utt=0)
    b.add(tone(4), meeting_start=200.0, utt=1)
    b.add(tone(4), meeting_start=300.0, utt=2)  # would make 13 s: new chunk
    chunks = b.done()
    assert len(chunks) == 2
    audio, spans = chunks[0]
    assert audio.size == int(8.5 * SAMPLE_RATE)
    assert [(s.c0, s.m0, s.utt) for s in spans] == [(0.0, 100.0, 0), (4.5, 200.0, 1)]
    # 5 s into the chunk is 0.5 s into the second utterance.
    s = locate(spans, 5.0)
    assert s.utt == 1 and s.m0 + (5.0 - s.c0) == pytest.approx(200.5)
    assert chunks[1][1][0].m0 == 300.0


def test_chunk_builder_cuts_a_long_span():
    b = ChunkBuilder(max_sec=10)
    b.add(tone(25), meeting_start=0.0, utt=0)
    chunks = b.done()
    assert [round(a.size / SAMPLE_RATE) for a, _ in chunks] == [10, 10, 5]
    assert [sp[0].m0 for _, sp in chunks] == [0.0, 10.0, 20.0]


class FakeTokenizer:
    timestamp_begin = 1000
    eot = 900

    def decode(self, toks):
        return " ".join(f"w{t}" for t in toks)


def test_split_by_timestamps():
    t = FakeTokenizer()
    toks = [1000, 1, 2, 1100, 1100, 3, 1200, 900]
    assert split_by_timestamps(toks, t.timestamp_begin, t.eot, t.decode, 5.0) == ([(0.0, 2.0, "w1 w2"), (2.0, 4.0, "w3")], True)
    # No closing timestamp (the decode hit the token limit): the text runs to the end, not closed.
    assert split_by_timestamps([1000, 5, 900], t.timestamp_begin, t.eot, t.decode, 3.0) == ([(0.0, 3.0, "w5")], False)


def test_collapse_repeats():
    looped = "एक text box बनाए, text को एक एक text box बनाए, text को एक एक text box बनाए, text को एक"
    assert collapse_repeats(looped) == "एक text box बनाए, text को एक"
    assert collapse_repeats("अधिक जानकारी के लिए अधिक जानकारी के लिए अधिक जानकारी के लिए") == "अधिक जानकारी के लिए"
    assert collapse_repeats("no no no no") == "no"
    # Normal speech with a word said twice is left alone.
    assert collapse_repeats("we we should ship it, ship it today") == "we we should ship it, ship it today"


def test_clean_segments_drops_what_comes_after_the_audio_and_repeats():
    segs = [(0.0, 2.4, "save करें"), (2.4, 7.3, "रोकें"), (7.3, 11.4, "रोकें"), (11.4, 23.3, "रोकें")]
    assert clean_segments(segs, 7.55) == [(0.0, 2.4, "save करें"), (2.4, 7.3, "रोकें")]


# ---------- queue ----------


def test_live_work_goes_before_queued_final_work():
    q = WorkQueue()
    gate = threading.Event()
    order = []
    q.submit(FINAL, lambda: gate.wait(2))  # occupies the worker
    time.sleep(0.05)
    futs = [q.submit(FINAL, lambda: order.append("final-1")), q.submit(FINAL, lambda: order.append("final-2")), q.submit(LIVE, lambda: order.append("live"))]
    gate.set()
    for f in futs:
        f.result(2)
    assert order == ["live", "final-1", "final-2"]
    assert q.pending() == {"live": 0, "final": 0}
    q.stop()


# ---------- HTTP server with a fake engine ----------


class FakeEngine:
    model_name = "fake"
    languages = ["en", "hi"]

    def transcribe_utterance(self, audio, preset, context=""):
        return {"text": f"{audio.size} samples", "language": "en", "skipped": audio.size == 0, "preset": preset.name}

    def transcribe_track(self, utts, preset, on_progress=None, run=None):
        out = []
        for i, (start, audio) in enumerate(utts):
            r = run(lambda a=audio: f"{a.size} samples") if run else f"{audio.size} samples"
            out.append({"utt": i, "start": start, "end": start + audio.size / SAMPLE_RATE, "text": r, "language": "hi"})
            if on_progress:
                on_progress((i + 1) / len(utts))
        return out


@pytest.fixture
def server(tmp_path):
    app = App(FakeEngine(), token="tok", data_root=str(tmp_path))
    httpd = serve(app, "127.0.0.1", 0)
    threading.Thread(target=httpd.serve_forever, daemon=True).start()
    yield f"http://127.0.0.1:{httpd.server_address[1]}", tmp_path
    httpd.shutdown()


def call(url, data=None, token="tok", method=None):
    req = urllib.request.Request(url, data=data, method=method or ("POST" if data is not None else "GET"))
    if token:
        req.add_header("X-Asr-Token", token)
    try:
        with urllib.request.urlopen(req, timeout=5) as r:
            return r.status, json.loads(r.read())
    except urllib.error.HTTPError as e:
        return e.code, json.loads(e.read())


def test_server_health_utterance_and_token(server):
    base, _ = server
    code, h = call(base + "/health", token=None)
    assert code == 200 and h["model"] == "fake" and h["queue"] == {"live": 0, "final": 0}
    pcm = (np.ones(1600, dtype="<i2")).tobytes()
    assert call(base + "/v1/utterance", pcm) == (200, {"text": "1600 samples", "language": "en", "skipped": False, "preset": "live"})
    assert call(base + "/v1/utterance", pcm, token="wrong")[0] == 401


def test_server_final_job(server):
    base, tmp = server
    path = os.path.join(tmp, "a.pcm")
    np.ones(16000 * 3, dtype="<i2").tofile(path)
    spec = {"tracks": [{"speaker": "111", "utterances": [{"start": 10, "path": path, "offset": 0, "bytes": 32000}, {"start": 20, "path": path, "offset": 32000, "bytes": 64000}]}]}
    code, job = call(base + "/v1/jobs", json.dumps(spec).encode())
    assert code == 202
    for _ in range(100):
        code, view = call(base + f"/v1/jobs/{job['id']}")
        if view["status"] == "done":
            break
        time.sleep(0.02)
    assert view["status"] == "done" and view["progress"] == 1.0
    assert [(l["speaker"], l["start"], l["text"]) for l in view["lines"]] == [("111", 10.0, "16000 samples"), ("111", 20.0, "32000 samples")]


def test_server_refuses_paths_outside_the_data_dir(server):
    base, _ = server
    spec = {"tracks": [{"speaker": "1", "utterances": [{"start": 0, "path": "/etc/passwd", "offset": 0, "bytes": 10}]}]}
    code, body = call(base + "/v1/jobs", json.dumps(spec).encode())
    assert code == 400 and "outside" in body["error"]


def test_segment_times_stay_inside_their_own_utterance():
    # Utterance 1 is chunk 4.5-8.5 s but meeting 200-204 s. Whisper says the segment starts at
    # 4.2 s, in the gap: it must start at 200 s, not at utterance 0's 104.2 s.
    spans = [Span(0.0, 4.0, 100.0, 0), Span(4.5, 8.5, 200.0, 1)]
    s = locate(spans, (4.2 + 8.0) / 2)
    assert s.utt == 1
    assert span_times(s, 4.2, 8.0) == (200.0, 203.5)
    assert span_times(s, 4.6, 9.9) == pytest.approx((200.1, 204.0))


def test_single_character_runs_are_dropped():
    assert collapse_repeats("only for 5 years. AAAAAAAA!") == "only for 5 years."
    assert collapse_repeats("hmmmm okay") == "hmmmm okay"  # a held letter inside a word stays
