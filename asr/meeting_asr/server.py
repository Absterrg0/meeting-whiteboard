"""
The ASR worker: HTTP on loopback inside the container. Node starts it (src/voice/asrClient.ts).

  GET  /health                 {ok, model, ready, queue, rss_mb, peak_rss_mb, busy_sec}
  POST /v1/utterance           body: 16 kHz mono s16le PCM -> {text, language, skipped, ...}
  POST /v1/jobs                {"tracks": [{"speaker": "<id>", "utterances":
                                  [{"start": sec, "path": "/abs/file.pcm", "offset": bytes, "bytes": n}]}]}
                               -> {"id": ...}   (final pass, all tracks of one meeting)
  GET  /v1/jobs/<id>           {status: queued|running|done|error, progress, lines?, error?}
  POST /v1/clip                {"parts": [{"speaker": "<id>", "utterances": [{"start", "path", "offset", "bytes"}]}],
                                "context": "<end of the previous text>"}
                               -> {parts: [{speaker, text, language, speech_sec}], backend, skipped, budget: {level, stretch}}
                               (several utterances, of one speaker or several, in one request: src/voice/clipper.ts)

Settings come from the environment (see .env.example): ASR_MODEL, ASR_MODEL_DIR, ASR_THREADS,
ASR_COMPUTE_TYPE, ASR_LANGUAGES, ASR_VOCAB_FILE, ASR_HOST, ASR_PORT, ASR_TOKEN.
ASR_BACKEND=groq sends the audio to Groq instead (meeting_asr.backend): GROQ_API_KEY (and
GROQ_API_KEY_2, ... for more Groq accounts, each with its own free budget),
ASR_GROQ_MODELS (turbo,large-v3), ASR_GROQ_LANGUAGE (en), ASR_GROQ_LEDGER (the budget file),
ASR_GROQ_MAX_REQUEST_SEC (most audio in one live request, 150), ASR_GROQ_FINAL_CHUNK_SEC (audio per
request after the call, 600), ASR_GROQ_MAX_WAIT (s a request may wait for the budget), ASR_GROQ_STRETCH (clip wait by budget
left), ASR_FALLBACK (local: the local model, loaded when Groq cannot take a request; final: the
local model for the pass after the call only; none).
"""
from __future__ import annotations

import hashlib
import hmac
import json
import logging
import os
import re
import resource
import sys
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from typing import Callable, List, Optional

import numpy as np

from .backend import local_clip
from .jobs import LIVE, FinalJobs, WorkQueue
from .presets import FINAL, PRESETS
from .vocab import load_vocabulary

log = logging.getLogger("meeting_asr")

MAX_UTTERANCE_BYTES = 16000 * 2 * 120  # 2 minutes
MAX_JOB_BYTES = 10 * 1024 * 1024


def rss_mb() -> float:
    try:
        with open("/proc/self/statm") as f:
            return int(f.read().split()[1]) * os.sysconf("SC_PAGE_SIZE") / 2**20
    except OSError:
        return 0.0


def read_pcm(path: str, offset: int, nbytes: int) -> np.ndarray:
    with open(path, "rb") as f:
        f.seek(offset)
        buf = f.read(nbytes)
    n = len(buf) // 2 * 2
    return np.frombuffer(buf[:n], dtype="<i2").astype(np.float32) / 32768.0


class App:
    """The engine plus queues; `engine` may be a fake in tests."""

    def __init__(self, engine, token: Optional[str] = None, data_root: Optional[str] = None):
        self.engine = engine
        self.token = token or ""
        # Final jobs may only read audio under this directory.
        self.data_root = os.path.realpath(data_root) if data_root else None
        self.work = WorkQueue()
        self.jobs = FinalJobs(self.work, self._run_track)
        if hasattr(engine, "local_runner"):
            engine.local_runner = lambda fn: self.work.submit(LIVE, fn).result()

    def _check_path(self, path: str) -> str:
        real = os.path.realpath(path)
        if self.data_root and not (real == self.data_root or real.startswith(self.data_root + os.sep)):
            raise ValueError(f"path outside the data directory: {path}")
        return real

    def _run_track(self, track: dict, progress: Callable[[float], None], run: Callable) -> List[dict]:
        utts = []
        for u in track.get("utterances", []):
            utts.append((float(u["start"]), read_pcm(self._check_path(u["path"]), int(u["offset"]), int(u["bytes"]))))
        preset = PRESETS.get(track.get("preset") or "final", FINAL)
        return self.engine.transcribe_track(utts, preset, on_progress=progress, run=run)

    def utterance(self, pcm: bytes, preset_name: str = "live", context: str = "") -> dict:
        audio = np.frombuffer(pcm[: len(pcm) // 2 * 2], dtype="<i2").astype(np.float32) / 32768.0
        preset = PRESETS.get(preset_name, PRESETS["live"])
        return self.work.submit(LIVE, lambda: self.engine.transcribe_utterance(audio, preset, context)).result()

    def clip(self, spec: dict) -> dict:
        parts = []
        for p in spec.get("parts") or []:
            utts = [read_pcm(self._check_path(u["path"]), int(u["offset"]), int(u["bytes"])) for u in p.get("utterances", [])]
            parts.append((str(p["speaker"]), utts))
        context = str(spec.get("context") or "")
        preset = PRESETS["live"]
        if hasattr(self.engine, "transcribe_clip"):
            # Groq: network-bound, so it runs on the request's own thread; the local model
            # (the fallback) still goes through the one work queue.
            return self.engine.transcribe_clip(parts, context, preset)
        return self.work.submit(LIVE, lambda: local_clip(self.engine, parts, preset)).result()

    def health(self) -> dict:
        extra = {}
        if hasattr(self.engine, "budget"):
            extra = {"budget": self.engine.budget(), "groq": {**self.engine.stats, "by_model": self.engine.by_model}}
        return {
            **extra,
            "ok": True,
            "ready": True,
            "model": getattr(self.engine, "model_name", "?"),
            "languages": getattr(self.engine, "languages", []),
            "queue": self.work.pending(),
            "busy_sec": round(self.work.busy_sec, 1),
            "done": self.work.done,
            "rss_mb": round(rss_mb()),
            "peak_rss_mb": round(resource.getrusage(resource.RUSAGE_SELF).ru_maxrss / 1024),
            "threads": threading.active_count(),
        }

    def authorized(self, header: Optional[str]) -> bool:
        if not self.token:
            return True
        return hmac.compare_digest((header or "").encode(), self.token.encode())


def make_handler(app: App):
    class Handler(BaseHTTPRequestHandler):
        protocol_version = "HTTP/1.1"

        def log_message(self, fmt, *args):  # quiet: one line per error only
            pass

        def _send(self, code: int, body: dict) -> None:
            data = json.dumps(body, ensure_ascii=False).encode()
            self.send_response(code)
            self.send_header("Content-Type", "application/json; charset=utf-8")
            self.send_header("Content-Length", str(len(data)))
            self.end_headers()
            self.wfile.write(data)

        def _body(self, limit: int) -> Optional[bytes]:
            n = int(self.headers.get("Content-Length") or 0)
            if n > limit:
                self._send(413, {"error": f"body over {limit} bytes"})
                return None
            return self.rfile.read(n) if n else b""

        def _auth(self) -> bool:
            if app.authorized(self.headers.get("X-Asr-Token")):
                return True
            self._send(401, {"error": "bad token"})
            return False

        def do_GET(self):  # noqa: N802
            if self.path == "/health":
                return self._send(200, app.health())
            if not self._auth():
                return
            if self.path.startswith("/v1/jobs/"):
                job = app.jobs.jobs.get(self.path.rsplit("/", 1)[1])
                return self._send(200, job.view()) if job else self._send(404, {"error": "no such job"})
            self._send(404, {"error": "not found"})

        def do_POST(self):  # noqa: N802
            if not self._auth():
                return
            path, _, query = self.path.partition("?")
            params = dict(p.split("=", 1) for p in query.split("&") if "=" in p)
            try:
                if path == "/v1/utterance":
                    body = self._body(MAX_UTTERANCE_BYTES)
                    if body is None:
                        return
                    return self._send(200, app.utterance(body, params.get("preset", "live")))
                if path == "/v1/clip":
                    body = self._body(MAX_JOB_BYTES)
                    if body is None:
                        return
                    return self._send(200, app.clip(json.loads(body or b"{}")))
                if path == "/v1/jobs":
                    body = self._body(MAX_JOB_BYTES)
                    if body is None:
                        return
                    spec = json.loads(body or b"{}")
                    tracks = spec.get("tracks")
                    if not isinstance(tracks, list):
                        return self._send(400, {"error": "tracks must be a list"})
                    for t in tracks:
                        for u in t.get("utterances", []):
                            app._check_path(u["path"])
                    return self._send(202, app.jobs.start(tracks).view(with_lines=False))
            except (ValueError, KeyError) as e:
                return self._send(400, {"error": str(e)})
            except Exception as e:  # noqa: BLE001
                log.exception("request failed")
                return self._send(500, {"error": f"{type(e).__name__}: {e}"})
            self._send(404, {"error": "not found"})

    return Handler


def serve(app: App, host: str, port: int) -> ThreadingHTTPServer:
    httpd = ThreadingHTTPServer((host, port), make_handler(app))
    httpd.daemon_threads = True
    return httpd


def build_engine(env) -> object:
    """The local Engine (ASR_BACKEND=local, the default), or GroqEngine with the local one as
    its fallback (ASR_BACKEND=groq)."""
    from .engine import Engine

    def local():
        return Engine(
            model=env.get("ASR_MODEL", "large-v3-turbo"),
            model_dir=env.get("ASR_MODEL_DIR") or None,
            threads=int(env.get("ASR_THREADS", "6")),
            compute_type=env.get("ASR_COMPUTE_TYPE", "int8"),
            languages=[l.strip() for l in env.get("ASR_LANGUAGES", "en,hi").split(",") if l.strip()],
            vocab=load_vocabulary(env.get("ASR_VOCAB_FILE")),
            trim=env.get("ASR_TRIM", "1") != "0",
        )

    if env.get("ASR_BACKEND", "local").strip().lower() != "groq":
        return local()
    from .backend import GroqEngine, parse_stretch
    from .groq import GroqClient, RateLedger

    fallback_mode = env.get("ASR_FALLBACK", "local").strip().lower()
    data = env.get("ASR_DATA_ROOT") or os.path.join(os.path.expanduser("~"), ".cache", "meeting_asr")
    engine = GroqEngine(
        groq_clients(env, env.get("ASR_GROQ_LEDGER") or os.path.join(data, "groq-ledger.json")),
        vocab=load_vocabulary(env.get("ASR_VOCAB_FILE")),
        models=[m.strip() for m in env.get("ASR_GROQ_MODELS", "turbo,large-v3").split(",") if m.strip()],
        language=env.get("ASR_GROQ_LANGUAGE", "en").strip() or None,
        languages=[l.strip() for l in env.get("ASR_LANGUAGES", "en,hi").split(",") if l.strip()],
        fallback=local if fallback_mode in ("local", "final") else None,
        live_fallback=fallback_mode == "local",
        max_request_sec=float(env.get("ASR_GROQ_MAX_REQUEST_SEC", "150")),
        final_chunk_sec=float(env.get("ASR_GROQ_FINAL_CHUNK_SEC", "600")),
        max_wait=float(env.get("ASR_GROQ_MAX_WAIT", "15")),
        stretch=parse_stretch(env.get("ASR_GROQ_STRETCH", "0.5:1,0.25:1.5,0:2")),
    )
    if not any(c.key for c in engine.clients):
        log.warning("ASR_BACKEND=groq but GROQ_API_KEY is not set: every request will use the fallback")
    else:
        log.info("groq: %d key(s)", len(engine.clients))
    return engine


def groq_keys(env) -> list:
    """GROQ_API_KEY, then GROQ_API_KEY_2, GROQ_API_KEY_3, ... (one per Groq account), in that order."""
    names = ["GROQ_API_KEY"] + sorted((k for k in env if re.fullmatch(r"GROQ_API_KEY_\d+", k)), key=lambda k: int(k.rsplit("_", 1)[1]))
    keys = []
    for name in names:
        k = (env.get(name) or "").strip()
        if k and k not in keys:
            keys.append(k)
    return keys


def groq_clients(env, ledger_path: str) -> list:
    """A client per key, each with its own budget file. The first key keeps ledger_path, so an
    existing budget carries over; each other key's file is named after a hash of the key, so
    reordering the keys keeps every budget with its account."""
    from .groq import GroqClient, RateLedger

    keys = groq_keys(env)
    if not keys:
        return [GroqClient(RateLedger(ledger_path), key="")]
    stem, ext = os.path.splitext(ledger_path)
    out = []
    for i, key in enumerate(keys):
        path = ledger_path if i == 0 else f"{stem}-{hashlib.sha256(key.encode()).hexdigest()[:10]}{ext or '.json'}"
        out.append(GroqClient(RateLedger(path), key=key))
    return out


def main() -> None:
    logging.basicConfig(level=os.environ.get("ASR_LOG_LEVEL", "INFO"), format="[asr] %(message)s", stream=sys.stderr)
    engine = build_engine(os.environ)
    app = App(engine, token=os.environ.get("ASR_TOKEN"), data_root=os.environ.get("ASR_DATA_ROOT"))
    host, port = os.environ.get("ASR_HOST", "127.0.0.1"), int(os.environ.get("ASR_PORT", "8791"))
    httpd = serve(app, host, port)
    log.info("listening on %s:%d (model %s, peak rss %d MB)", host, port, engine.model_name, app.health()["peak_rss_mb"])
    httpd.serve_forever()


if __name__ == "__main__":
    main()
