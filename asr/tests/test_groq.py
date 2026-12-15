"""Offline tests of the Groq backend: no network (a fake opener stands in for Groq), no model."""
import io
import json
import urllib.error

import numpy as np
import pytest

from meeting_asr.backend import GroqEngine, _groups, local_clip, parse_stretch
from meeting_asr.groq import (
    BudgetExhausted,
    GroqClient,
    GroqError,
    Part,
    RateLedger,
    estimate_tokens,
    pack,
    prompt_with_context,
    split_words,
)
from meeting_asr.presets import SAMPLE_RATE
from meeting_asr.vocab import parse_vocabulary


class Clock:
    def __init__(self, t=1_000_000.0):
        self.t = t

    def __call__(self):
        return self.t

    def sleep(self, s):
        self.t += s


def ledger(tmp_path, clock, **kw):
    return RateLedger(str(tmp_path / "ledger.json"), clock=clock, **kw)


# ---------- the budget ----------


def test_requests_are_spaced_and_counted(tmp_path):
    c = Clock()
    lg = ledger(tmp_path, c, margin=0.0, limits={"rpd": 2000})
    assert lg.reserve("turbo", 10, max_wait=60, sleep=c.sleep) == 0
    # the next one waits for the 3.1 s spacing
    assert lg.reserve("turbo", 10, max_wait=60, sleep=c.sleep) == pytest.approx(3.1)
    # models have separate budgets
    assert lg.reserve("large-v3", 10, max_wait=0, sleep=c.sleep) == 0
    u = lg.usage()
    assert u["turbo"]["rpd"] == pytest.approx(2000 - 2 + 3.1 * 2000 / 86400, abs=0.1)


def test_daily_requests_refill_one_per_43_2_seconds(tmp_path):
    c = Clock()
    lg = ledger(tmp_path, c, margin=0.0, limits={"rpd": 3})
    for _ in range(3):
        lg.reserve("turbo", 10, max_wait=10, sleep=c.sleep)
    # the bucket is empty: the next request fits when one request has refilled (86400 / 3 s)
    wait, why = lg.wait_for("turbo", 10)
    assert why == "rpd" and wait == pytest.approx(86400 / 3 - 2 * 3.1, abs=1)
    with pytest.raises(BudgetExhausted):
        lg.reserve("turbo", 10, max_wait=15, sleep=c.sleep)
    c.t += 86400 / 3
    assert lg.reserve("turbo", 10, max_wait=15, sleep=c.sleep) == 0


def test_hourly_audio_binds_and_min_spacing_within_the_minute(tmp_path):
    c = Clock()
    lg = ledger(tmp_path, c, margin=0.0, limits={"ash": 30})
    lg.reserve("turbo", 25, max_wait=10, sleep=c.sleep)
    wait, why = lg.wait_for("turbo", 10)
    assert why == "ash" and wait == pytest.approx((10 - 5) * 3600 / 30, rel=0.01)


def test_sync_from_headers_and_from_a_429(tmp_path):
    c = Clock()
    lg = ledger(tmp_path, c)
    lg.reserve("turbo", 10, max_wait=10, sleep=c.sleep)
    lg.sync("turbo", {"X-RateLimit-Limit-Requests": "2000", "X-RateLimit-Remaining-Requests": "723"})
    assert lg.usage()["turbo"]["rpd"] == pytest.approx(723)
    msg = "Rate limit reached for model `whisper-large-v3-turbo` ... on audio seconds per day (ASD): Limit 28800, Used 28750, Requested 12."
    lg.sync("turbo", {}, msg)
    assert lg.usage()["turbo"]["asd"] == pytest.approx(50)
    assert lg.level("turbo") == pytest.approx(50 / 28800, abs=1e-4)


def test_level_and_stretch(tmp_path):
    c = Clock()
    lg = ledger(tmp_path, c, limits={"rpd": 2000})
    eng = GroqEngine(GroqClient(lg, key="k"), models=["turbo", "large-v3"], stretch=parse_stretch("0.5:1,0.25:1.5,0:2"))
    assert eng.budget() == {"level": 1.0, "stretch": 1.0}
    lg.sync("turbo", {"x-ratelimit-remaining-requests": "100"})
    # turbo nearly empty, large-v3 full: the chain still has about half its day
    assert eng.level() == pytest.approx((100 / 2000 + 1) / 2, abs=0.01)
    assert eng.stretch() == 1.0
    lg.sync("large-v3", {"x-ratelimit-remaining-requests": "500"})
    assert eng.stretch() == 2.0
    assert parse_stretch("") == [(0.0, 1.0)]


def test_the_daily_request_limit_comes_from_groq(tmp_path):
    # 15 December 2026: the free tier allowed 100 requests a day, not the 2,000 measured on 7
    # December. The ledger assumed 2,000, so it saw plenty left and never slowed the clips.
    c = Clock()
    lg = ledger(tmp_path, c, margin=0.0, limits={"rpd": 2000})
    lg.sync("turbo", {"x-ratelimit-limit-requests": "100", "x-ratelimit-remaining-requests": "24"})
    assert lg.usage()["turbo"] == {"rpd": 24.0, "ash": 7200.0, "asd": 28800.0, "rpd_limit": 100.0}
    assert lg.level("turbo") == pytest.approx(0.24)
    # it refills at 100 a day (one every 864 s) and never past the limit
    c.t += 864
    assert lg.usage()["turbo"]["rpd"] == pytest.approx(25)
    c.t += 86400 * 2
    assert lg.usage()["turbo"]["rpd"] == pytest.approx(100)
    # with no header yet, the default is the low limit
    assert RateLedger(str(tmp_path / "fresh.json"), clock=c).usage() == {}
    fresh = RateLedger(str(tmp_path / "fresh.json"), clock=c)
    fresh.reserve("turbo", 10, max_wait=0, sleep=c.sleep)
    assert fresh.usage()["turbo"]["rpd_limit"] == 100


# ---------- several speakers in one request ----------


def tone(sec, v=0.1):
    return np.full(int(sec * SAMPLE_RATE), v, dtype=np.float32)


def test_pack_lays_speakers_out_with_gaps():
    audio, layout = pack([("a", [tone(2), tone(1)]), ("b", [tone(3)]), ("c", [])], join_gap=0.3, speaker_gap=1.0)
    assert [(p.key, round(p.c0, 2), round(p.c1, 2)) for p in layout] == [("a", 0.0, 3.3), ("b", 4.3, 7.3)]
    assert audio.size == int(7.3 * SAMPLE_RATE)


def test_split_words_keeps_whole_segments_and_splits_one_that_crosses_a_gap():
    layout = [Part("a", 0.0, 3.3), Part("b", 4.3, 7.3)]
    body = {
        "text": "...",
        "segments": [
            {"start": 0.0, "end": 2.4, "text": " हाँ, release Friday को है."},
            {"start": 3.0, "end": 7.0, "text": " Okay. Thanks, bye."},
        ],
        "words": [
            {"word": "हाँ", "start": 0.1, "end": 0.4},
            {"word": "release", "start": 0.5, "end": 1.0},
            {"word": "Friday", "start": 1.1, "end": 1.6},
            {"word": "को", "start": 1.7, "end": 1.9},
            {"word": "है", "start": 2.0, "end": 2.3},
            {"word": "Okay", "start": 3.0, "end": 3.3},
            {"word": "Thanks", "start": 4.5, "end": 5.0},
            {"word": "bye", "start": 5.1, "end": 5.5},
        ],
    }
    assert split_words(body, layout) == {"a": "हाँ, release Friday को है. Okay", "b": "Thanks bye"}
    # one speaker: the whole text, no word timestamps needed
    assert split_words({"text": " Hello there. "}, [Part("a", 0, 2)]) == {"a": "Hello there."}


def test_a_first_word_timed_early_into_the_gap_stays_with_its_speaker():
    # b's first word "let" starts in the silence after a and its middle is nearer a's end.
    layout = [Part("a", 0.0, 2.0), Part("b", 3.0, 5.0)]
    body = {
        "text": "...",
        "segments": [{"start": 0.0, "end": 5.0, "text": " Yep, makes sense. Let me send this."}],
        "words": [
            {"word": "Yep,", "start": 0.2, "end": 0.6},
            {"word": "makes", "start": 0.8, "end": 1.2},
            {"word": "sense.", "start": 1.3, "end": 1.9},
            {"word": "Let", "start": 2.0, "end": 2.9},
            {"word": "me", "start": 3.1, "end": 3.3},
            {"word": "send", "start": 3.4, "end": 3.8},
            {"word": "this.", "start": 3.9, "end": 4.4},
        ],
    }
    assert split_words(body, layout) == {"a": "Yep, makes sense.", "b": "Let me send this."}
    # a's last word stretched into the silence is still a's: it began in a's audio
    body["words"][2] = {"word": "sense.", "start": 1.6, "end": 2.6}
    assert split_words(body, layout)["a"] == "Yep, makes sense."


def test_groups_cap_each_request_at_max_sec():
    g = _groups([("a", [tone(12)]), ("b", [tone(12)]), ("c", [tone(10)])], 30.0)
    assert [[k for k, _ in grp] for grp in g] == [["a", "b"], ["c"]]
    # one speaker with 40 s is cut into two requests
    g = _groups([("a", [tone(20), tone(20)])], 30.0)
    assert len(g) == 2 and all(len(grp) == 1 for grp in g)


# ---------- prompt ----------


def test_prompt_context_fits_the_token_limit():
    base = "KNOWIDEA team call. आज हम Kurama bot के बारे में बात करेंगे। Terms: OpenClaw, Kurama, Kakashi."
    ctx = "पहले वाला text " * 40 + "और last words here"
    p = prompt_with_context(base, ctx)
    assert p.startswith(base) and p.endswith("last words here")
    assert estimate_tokens(p[len(base):]) <= 64
    assert prompt_with_context(base, "") == base
    assert prompt_with_context(None, "") is None
    # no room left: the base alone
    assert prompt_with_context("x " * 500, "more words") == ("x " * 500).strip()


# ---------- one request ----------


class FakeResponse(io.BytesIO):
    def __init__(self, status, body, headers):
        super().__init__(body)
        self.status = status
        self.headers = headers

    def __enter__(self):
        return self

    def __exit__(self, *a):
        return False


class FakeGroq:
    """Answers requests from a script: each item is (status, body dict or text, headers)."""

    def __init__(self, script):
        self.script = list(script)
        self.requests = []

    def __call__(self, req, timeout=None):
        self.requests.append(req)
        status, body, headers = self.script.pop(0)
        data = (json.dumps(body) if isinstance(body, dict) else body).encode()
        if status != 200:
            raise urllib.error.HTTPError(req.full_url, status, "err", headers, io.BytesIO(data))
        return FakeResponse(status, data, headers)


def client(tmp_path, script, clock=None):
    c = clock or Clock()
    lg = ledger(tmp_path, c)
    fake = FakeGroq(script)
    cl = GroqClient(lg, key="test-key", opener=fake)
    cl.sleep = c.sleep
    return cl, fake, c


def test_client_sends_the_settings_and_syncs_the_budget(tmp_path):
    cl, fake, c = client(tmp_path, [(200, {"text": "hi", "language": "english"}, {"x-ratelimit-limit-requests": "2000", "x-ratelimit-remaining-requests": "1500"})])
    r = cl.transcribe(tone(3), "turbo", "en", "the prompt", words=True, max_wait=0)
    assert r.body["text"] == "hi" and r.billed_sec == 10.0 and r.model == "turbo"
    body = fake.requests[0].data
    for field in (b"whisper-large-v3-turbo", b"verbose_json", b'name="language"\r\n\r\nen', b"the prompt", b"\r\n\r\nword\r\n", b"\r\n\r\nsegment\r\n", b"RIFF"):
        assert field in body
    assert cl.ledger.usage()["turbo"]["rpd"] == pytest.approx(1500)


def test_a_429_that_clears_is_retried_and_one_that_does_not_gives_up(tmp_path):
    rpm = "Rate limit reached ... on requests per minute (RPM): Limit 20, Used 20, Requested 1."
    cl, fake, _ = client(tmp_path, [(429, rpm, {"retry-after": "2"}), (200, {"text": "ok"}, {})])
    assert cl.transcribe(tone(1), "turbo", "en", None, max_wait=20).body["text"] == "ok"
    asd = "Rate limit reached ... on audio seconds per day (ASD): Limit 28800, Used 28795, Requested 10."
    cl, fake, _ = client(tmp_path / "b", [(429, asd, {"retry-after": "3600"})])
    with pytest.raises(BudgetExhausted):
        cl.transcribe(tone(1), "turbo", "en", None, max_wait=20)
    assert cl.ledger.usage()["turbo"]["asd"] == pytest.approx(5, abs=1)
    cl, fake, _ = client(tmp_path / "c", [(400, "bad prompt", {})])
    with pytest.raises(GroqError):
        cl.transcribe(tone(1), "turbo", "en", None, max_wait=20)


def test_no_key_is_an_error(tmp_path):
    with pytest.raises(GroqError):
        GroqClient(ledger(tmp_path, Clock()), key="").transcribe(tone(1), "turbo", "en", None)


# ---------- clips through the engine ----------


class FakeClient:
    """GroqClient stand-in: models in `exhausted` raise BudgetExhausted; others answer."""

    def __init__(self, tmp_path, exhausted=()):
        self.ledger = ledger(tmp_path, Clock())
        self.exhausted = set(exhausted)
        self.calls = []

    def transcribe(self, audio, model, language, prompt, words=False, max_wait=15.0):
        self.calls.append((model, round(audio.size / SAMPLE_RATE, 1), prompt, words))
        if model in self.exhausted:
            raise BudgetExhausted(model)
        from meeting_asr.groq import Reply

        if not words:
            return Reply({"text": f" from {model}", "language": "english"}, model, 10.0, 0.3, 0.0, {})
        return Reply(
            {
                "language": "hindi",
                "segments": [{"start": 0.0, "end": 2.0, "text": " first speaker"}, {"start": 3.0, "end": 5.0, "text": " second speaker"}],
                "words": [{"word": "first", "start": 0.2, "end": 0.6}, {"word": "speaker", "start": 0.7, "end": 1.5}, {"word": "second", "start": 3.1, "end": 3.6}, {"word": "speaker", "start": 3.7, "end": 4.5}],
            },
            model,
            10.0,
            0.3,
            0.0,
            {},
        )


class FakeLocal:
    model_name = "local-fake"

    def __init__(self):
        self.calls = 0

    def transcribe_utterance(self, audio, preset=None, context=""):
        self.calls += 1
        return {"text": f"local {audio.size / SAMPLE_RATE:.1f} s", "language": "hi", "speech_sec": audio.size / SAMPLE_RATE}


def engine(tmp_path, exhausted=(), fallback=True):
    local = FakeLocal()
    vocab = parse_vocabulary("prompt: KNOWIDEA call.\nKurama\n")
    eng = GroqEngine(FakeClient(tmp_path, exhausted), vocab=vocab, models=["turbo", "large-v3"], fallback=(lambda: local) if fallback else None)
    eng.vad = lambda audio, vad: [(0, audio.size)] if audio.size and float(np.abs(audio).max()) > 0 else []
    return eng, local


def test_a_clip_with_two_speakers_is_one_request_split_back(tmp_path):
    eng, _local = engine(tmp_path)
    r = eng.transcribe_clip([("a", [tone(1.5), tone(0.5)]), ("b", [tone(2)])], context="earlier words")
    assert len(eng.client.calls) == 1
    model, sec, prompt, words = eng.client.calls[0]
    assert model == "turbo" and words and sec == pytest.approx(1.5 + 0.3 + 0.5 + 1.0 + 2.0, abs=0.1)
    assert prompt == "KNOWIDEA call. earlier words"
    assert {p["speaker"]: p["text"] for p in r["parts"]} == {"a": "first speaker", "b": "second speaker"}
    assert r["backend"] == "turbo" and r["budget"]["stretch"] == 1.0


def test_silence_is_not_sent(tmp_path):
    eng, _local = engine(tmp_path)
    r = eng.transcribe_clip([("a", [np.zeros(16000, dtype=np.float32)])])
    assert r["skipped"] and eng.client.calls == [] and r["parts"] == [{"speaker": "a", "text": "", "language": None, "speech_sec": 0.0}]


def test_overflow_to_large_v3_then_the_local_fallback(tmp_path):
    eng, local = engine(tmp_path, exhausted={"turbo"})
    r = eng.transcribe_clip([("a", [tone(2)])])
    assert [c[0] for c in eng.client.calls] == ["turbo", "large-v3"]
    assert r["backend"] == "large-v3" and r["parts"][0]["text"] == "from large-v3"
    eng, local = engine(tmp_path / "x", exhausted={"turbo", "large-v3"})
    r = eng.transcribe_clip([("a", [tone(2)]), ("b", [tone(1)])])
    assert r["backend"] == "local" and local.calls == 2
    assert [p["text"] for p in r["parts"]] == ["local 2.0 s", "local 1.0 s"]
    assert eng.stats["fallbacks"] == 1
    eng, _ = engine(tmp_path / "y", exhausted={"turbo", "large-v3"}, fallback=False)
    with pytest.raises(BudgetExhausted):
        eng.transcribe_clip([("a", [tone(2)])])


def test_decode_window_is_groq_with_the_prompt_line_and_falls_back(tmp_path):
    eng, local = engine(tmp_path)
    lang, _p, segs = eng.decode_window(tone(3), None, "KNOWIDEA call.", timestamps=False)
    assert segs == [(0.0, 3.0, "from turbo")] and lang == "en"
    assert eng.client.calls[-1][2] == "KNOWIDEA call."


def test_local_clip_transcribes_each_speaker(tmp_path):
    local = FakeLocal()
    r = local_clip(local, [("a", [tone(1), tone(1)]), ("b", [tone(2)])])
    assert [p["text"] for p in r["parts"]] == ["local 2.3 s", "local 2.0 s"] and r["backend"] == "local"


def test_the_server_routes_clips_and_runs_the_fallback_on_its_work_queue(tmp_path):
    import threading
    import urllib.request

    from meeting_asr.server import App, serve

    eng, local = engine(tmp_path, exhausted={"turbo", "large-v3"})
    threads = []
    orig = local.transcribe_utterance
    local.transcribe_utterance = lambda *a, **k: (threads.append(threading.current_thread().name), orig(*a, **k))[1]
    app = App(eng, token="t", data_root=str(tmp_path))
    pcm = tmp_path / "a.pcm"
    pcm.write_bytes((np.full(16000, 3000, dtype="<i2")).tobytes())
    httpd = serve(app, "127.0.0.1", 0)
    threading.Thread(target=httpd.serve_forever, daemon=True).start()
    try:
        body = json.dumps({"parts": [{"speaker": "a", "utterances": [{"start": 0, "path": str(pcm), "offset": 0, "bytes": 32000}]}]}).encode()
        req = urllib.request.Request(f"http://127.0.0.1:{httpd.server_port}/v1/clip", data=body, method="POST", headers={"X-Asr-Token": "t"})
        r = json.loads(urllib.request.urlopen(req).read())
        assert r["backend"] == "local" and r["parts"][0]["text"] == "local 1.0 s"
        assert threads == ["asr-worker"]
        h = json.loads(urllib.request.urlopen(f"http://127.0.0.1:{httpd.server_port}/health").read())
        assert h["budget"]["stretch"] == 1.0 and h["groq"]["fallbacks"] == 1
        # a path outside the data directory is refused
        bad = json.dumps({"parts": [{"speaker": "a", "utterances": [{"start": 0, "path": "/etc/passwd", "offset": 0, "bytes": 2}]}]}).encode()
        with pytest.raises(urllib.error.HTTPError) as e:
            urllib.request.urlopen(urllib.request.Request(f"http://127.0.0.1:{httpd.server_port}/v1/clip", data=bad, method="POST", headers={"X-Asr-Token": "t"}))
        assert e.value.code == 400
    finally:
        httpd.shutdown()


def test_build_engine_groq_loads_no_model(tmp_path):
    from meeting_asr.server import build_engine

    env = {"ASR_BACKEND": "groq", "ASR_GROQ_LEDGER": str(tmp_path / "l.json"), "GROQ_API_KEY": "k", "ASR_GROQ_MODELS": "turbo", "ASR_FALLBACK": "none", "ASR_GROQ_STRETCH": "0.4:1,0:3"}
    eng = build_engine(env)
    assert isinstance(eng, GroqEngine)
    assert eng.models == ["turbo"] and eng.language == "en" and eng._fallback_factory is None
    assert eng.stretch_table == [(0.4, 1.0), (0.0, 3.0)]
    eng = build_engine({**env, "ASR_FALLBACK": "local"})
    assert eng._fallback_factory is not None and eng._fallback is None  # loaded only when needed
    assert eng.live_fallback
    eng = build_engine({**env, "ASR_FALLBACK": "final"})
    assert eng._fallback_factory is not None and not eng.live_fallback


def test_final_fallback_keeps_live_clips_for_the_pass_after_the_call(tmp_path):
    class Final(FakeLocal):
        def decode_window(self, audio, preset, prompt, timestamps=True):
            self.calls += 1
            return "en", 1.0, [(0.0, audio.size / SAMPLE_RATE, "from local")]

    local = Final()
    eng = GroqEngine(FakeClient(tmp_path, {"turbo", "large-v3"}), models=["turbo", "large-v3"], fallback=lambda: local, live_fallback=False)
    eng.vad = lambda audio, vad: [(0, audio.size)]
    # live: the clip fails, so Node keeps its utterances for the pass after the call
    with pytest.raises(BudgetExhausted):
        eng.transcribe_clip([("a", [tone(2)])])
    assert local.calls == 0
    # after the call: the local model takes what Groq cannot
    _lang, _p, segs = eng.decode_window(tone(3), None, None)
    assert segs == [(0.0, 3.0, "from local")] and local.calls == 1


def test_a_second_key_takes_each_model_before_the_next_model(tmp_path):
    a = FakeClient(tmp_path / "a", exhausted={"turbo", "large-v3"})
    b = FakeClient(tmp_path / "b", exhausted={"large-v3"})
    eng = GroqEngine([a, b], models=["turbo", "large-v3"], fallback=None)
    eng.vad = lambda audio, vad: [(0, audio.size)]
    r = eng.transcribe_clip([("a", [tone(2)])])
    assert [c[0] for c in a.calls] == ["turbo"] and [c[0] for c in b.calls] == ["turbo"]
    assert r["backend"] == "turbo" and eng.model_name == "groq:turbo,large-v3x2"
    b.exhausted.add("turbo")
    a.calls.clear(), b.calls.clear()
    a.exhausted.discard("large-v3")
    r = eng.transcribe_clip([("a", [tone(2)])])
    assert [c[0] for c in a.calls] == ["turbo", "large-v3"] and [c[0] for c in b.calls] == ["turbo"]
    assert r["backend"] == "large-v3"


def test_the_server_reads_every_key_with_its_own_budget_file(tmp_path):
    from meeting_asr.server import groq_clients, groq_keys

    env = {"GROQ_API_KEY": "k1", "GROQ_API_KEY_10": "k10", "GROQ_API_KEY_2": "k2", "GROQ_API_KEY_3": "k1", "GROQ_API_KEY_X": "no"}
    assert groq_keys(env) == ["k1", "k2", "k10"]
    cs = groq_clients(env, str(tmp_path / "groq-ledger.json"))
    assert [c.key for c in cs] == ["k1", "k2", "k10"]
    paths = [str(c.ledger.path) for c in cs]
    assert paths[0] == str(tmp_path / "groq-ledger.json") and len(set(paths)) == 3
    assert str(groq_clients({"GROQ_API_KEY_2": "k2"}, str(tmp_path / "l.json"))[0].ledger.path) == str(tmp_path / "l.json")
    assert [c.key for c in groq_clients({}, str(tmp_path / "l.json"))] == [""]


@pytest.mark.parametrize("route", ["clip", "final"])
def test_rejected_key_is_not_a_budget_failure(tmp_path, route, caplog):
    eng, _ = engine(tmp_path, fallback=False)
    calls = []

    def rejected(audio, model, *args, **kwargs):
        calls.append(model)
        raise GroqError("private provider response", 401)

    eng.client.transcribe = rejected
    with pytest.raises(GroqError, match="Groq rejected") as error:
        if route == "clip":
            eng.transcribe_clip([("a", [tone(1)])])
        else:
            eng.decode_window(tone(1), None, None)
    assert error.value.status == 401
    assert "private provider" not in caplog.text
    assert calls == ["turbo"]


def test_bad_key_does_not_hide_working_account(tmp_path):
    eng, _ = engine(tmp_path, fallback=False)

    def rejected(*args, **kwargs):
        raise GroqError("invalid", 401)

    eng.client.transcribe = rejected
    eng.clients = [eng.client, FakeClient(tmp_path, exhausted=set())]
    assert eng.send(tone(1), None)[1] == "turbo"


# ---------- the pass after the call: minutes per request ----------


class ScriptClient(FakeClient):
    """Answers every request with `reply(audio_sec)`."""

    def __init__(self, tmp_path, reply, exhausted=()):
        super().__init__(tmp_path, exhausted)
        self.reply = reply

    def transcribe(self, audio, model, language, prompt, words=False, max_wait=15.0):
        self.calls.append((model, round(audio.size / SAMPLE_RATE, 1), prompt, words))
        if model in self.exhausted:
            raise BudgetExhausted(model)
        from meeting_asr.groq import Reply

        return Reply(self.reply(audio.size / SAMPLE_RATE), model, 10.0, 0.3, 0.0, {})


def seg(s, e, text):
    return {"start": s, "end": e, "text": " " + text}


def word(s, e, w):
    return {"word": w, "start": s, "end": e}


def track_engine(tmp_path, reply, final_chunk_sec=600.0, exhausted=(), local=None):
    eng = GroqEngine(ScriptClient(tmp_path, reply, exhausted), models=["turbo", "large-v3"], fallback=(lambda: local) if local else None, live_fallback=False, final_chunk_sec=final_chunk_sec)
    eng.vad = lambda audio, vad: [(0, audio.size)]
    return eng


def test_the_pass_after_the_call_sends_minutes_in_one_request_and_maps_words_back(tmp_path):
    # three utterances of one speaker, minutes apart in the call, joined with 0.3 s gaps:
    # request seconds [0, 2], [2.3, 3.8], [4.1, 7.1]
    utts = [(10.0, tone(2)), (50.0, tone(1.5)), (900.0, tone(3))]
    reply = lambda sec: {
        "language": "english",
        "segments": [seg(0.1, 1.9, "Hello there."), seg(2.4, 4.6, "Second one. Third,"), seg(4.6, 7.0, "a longer one.")],
        "words": [word(0.1, 0.8, "Hello"), word(0.9, 1.9, "there."), word(2.4, 3.0, "Second"), word(3.1, 3.7, "one."), word(4.2, 4.6, "Third,"), word(4.6, 5.5, "a"), word(5.6, 6.2, "longer"), word(6.3, 7.0, "one.")],
    }
    eng = track_engine(tmp_path, reply)
    progress = []
    lines = eng.transcribe_track(utts, on_progress=progress.append)
    assert len(eng.client.calls) == 1 and eng.client.calls[0][1] == pytest.approx(7.1) and eng.client.calls[0][3] is True
    assert [(l["utt"], l["text"]) for l in lines] == [(0, "Hello there."), (1, "Second one."), (2, "Third, a longer one.")]
    assert (lines[0]["start"], lines[0]["end"]) == (10.1, 11.9)
    assert lines[1]["start"] == pytest.approx(50.1) and lines[2]["start"] == pytest.approx(900.1) and lines[2]["end"] == pytest.approx(902.9)
    assert progress == [1.0]


def test_long_tracks_are_cut_at_final_chunk_sec(tmp_path):
    utts = [(0.0, tone(4)), (100.0, tone(4)), (200.0, tone(4))]
    # one segment over the whole request, one word a second
    reply = lambda sec: {"language": "english", "segments": [seg(0.0, sec, "words")], "words": [word(t + 0.1, t + 0.9, "w") for t in range(int(sec))]}
    eng = track_engine(tmp_path, reply, final_chunk_sec=9.0)
    lines = eng.transcribe_track(utts)
    assert [c[1] for c in eng.client.calls] == [8.3, 4.0]
    assert [l["utt"] for l in lines] == [0, 1, 2]
    # a segment across two utterances is split by its words; one inside a single utterance keeps its text
    assert [l["text"] for l in lines] == ["w w w w", "w w w w", "words"]


def test_a_chunk_groq_cannot_take_goes_to_the_local_model_span_by_span(tmp_path):
    class LocalTrack(FakeLocal):
        def transcribe_track(self, utterances, preset=None, on_progress=None, run=None):
            self.calls += 1
            return [{"utt": i, "start": s, "end": s + a.size / SAMPLE_RATE, "text": f"local {a.size / SAMPLE_RATE:.1f} s", "language": "hi"} for i, (s, a) in enumerate(utterances)]

    local = LocalTrack()
    eng = track_engine(tmp_path, lambda sec: {}, exhausted={"turbo", "large-v3"}, local=local)
    lines = eng.transcribe_track([(10.0, tone(2)), (50.0, tone(1.5))])
    assert local.calls == 1 and eng.stats["fallbacks"] == 1
    assert [(l["utt"], l["text"], l["start"]) for l in lines] == [(0, "local 2.0 s", 10.0), (1, "local 1.5 s", 50.0)]
    # with no local model, the pass fails and Node keeps the live lines
    eng = track_engine(tmp_path / "n", lambda sec: {}, exhausted={"turbo", "large-v3"})
    with pytest.raises(BudgetExhausted):
        eng.transcribe_track([(10.0, tone(2))])


def test_live_requests_hold_up_to_max_request_sec(tmp_path):
    speech = [("a", [tone(60), tone(50)]), ("b", [tone(30)])]
    # the default 150 s: both speakers in one request
    assert len(_groups(speech)) == 1
    # the old 30 s windows would have needed five requests
    assert len(_groups(speech, 30.0)) == 5


def test_an_utterances_first_word_timed_into_the_gap_stays_with_it(tmp_path):
    # request seconds: utterance 0 [0, 2], gap, utterance 1 [2.3, 4.3]
    utts = [(10.0, tone(2)), (50.0, tone(2))]
    reply = lambda sec: {
        "language": "english",
        "segments": [seg(0.1, 4.2, "Twenty five. These are people.")],
        "words": [word(0.1, 0.7, "Twenty"), word(0.8, 1.95, "five."), word(2.0, 2.2, "These"), word(2.5, 2.9, "are"), word(3.0, 4.2, "people.")],
    }
    lines = track_engine(tmp_path, reply).transcribe_track(utts)
    assert [l["text"] for l in lines] == ["Twenty five.", "These are people."]
