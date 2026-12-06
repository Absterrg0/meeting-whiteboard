"""
The service's ASR worker (asr/meeting_asr/server.py) with a bake-off candidate's engine
(engines.py). replay.ts starts it through worker.sh in place of `python -m meeting_asr`.
"""
from __future__ import annotations

import logging
import os
import resource
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))

import engines  # noqa: E402  (puts asr/ on the path)
from meeting_asr.server import App, serve  # noqa: E402

log = logging.getLogger("meeting_asr")


class BakeoffApp(App):
    """/health also reports the worker's CPU seconds (user + system) and the languages it picked."""

    def health(self) -> dict:
        ru = resource.getrusage(resource.RUSAGE_SELF)
        return {**super().health(), "cpu_sec": round(ru.ru_utime + ru.ru_stime, 2), "languages_seen": dict(getattr(self.engine, "languages_seen", {}))}


def main() -> None:
    logging.basicConfig(level=os.environ.get("ASR_LOG_LEVEL", "INFO"), format="[asr] %(message)s", stream=sys.stderr)
    engine = engines.from_env()
    app = BakeoffApp(engine, token=os.environ.get("ASR_TOKEN"), data_root=os.environ.get("ASR_DATA_ROOT"))
    host, port = os.environ.get("ASR_HOST", "127.0.0.1"), int(os.environ.get("ASR_PORT", "8791"))
    httpd = serve(app, host, port)
    log.info("bake-off worker on %s:%d, candidate %s (model %s), peak rss %d MB", host, port, os.environ.get("BAKEOFF_CANDIDATE"), engine.model_name, app.health()["peak_rss_mb"])
    httpd.serve_forever()


if __name__ == "__main__":
    main()
