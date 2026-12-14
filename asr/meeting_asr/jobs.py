"""
One model, one worker thread, one priority queue.

Live utterances (priority 0) always go before final-pass chunks (priority 1). A final job is
split into chunks and each chunk is queued on its own, so a long final pass for one meeting
never blocks the live transcript of another. Within a priority, work runs in arrival order.
"""
from __future__ import annotations

import itertools
import logging
import queue
import threading
import time
import uuid
from concurrent.futures import Future
from typing import Callable, Dict, List, Optional

log = logging.getLogger("meeting_asr")

LIVE, FINAL = 0, 1


class WorkQueue:
    def __init__(self) -> None:
        self._q: "queue.PriorityQueue" = queue.PriorityQueue()
        self._seq = itertools.count()
        self._pending = {LIVE: 0, FINAL: 0}
        self._lock = threading.Lock()
        self.busy_sec = 0.0
        self.done = 0
        self._thread = threading.Thread(target=self._run, name="asr-worker", daemon=True)
        self._thread.start()

    def submit(self, priority: int, fn: Callable[[], object]) -> Future:
        fut: Future = Future()
        with self._lock:
            self._pending[priority] += 1
        self._q.put((priority, next(self._seq), fn, fut))
        return fut

    def pending(self) -> Dict[str, int]:
        with self._lock:
            return {"live": self._pending[LIVE], "final": self._pending[FINAL]}

    def _run(self) -> None:
        while True:
            priority, _n, fn, fut = self._q.get()
            if fn is None:
                return
            t0 = time.time()
            try:
                if fut.set_running_or_notify_cancel():
                    fut.set_result(fn())
            except BaseException as e:  # noqa: BLE001 - reported to the caller
                log.exception("job failed")
                fut.set_exception(e)
            finally:
                self.busy_sec += time.time() - t0
                self.done += 1
                with self._lock:
                    self._pending[priority] -= 1

    def stop(self) -> None:
        self._q.put((99, next(self._seq), None, None))


class FinalJob:
    def __init__(self, tracks: List[dict]):
        self.id = uuid.uuid4().hex[:12]
        self.tracks = tracks
        self.status = "queued"
        self.progress = 0.0
        self.lines: List[dict] = []
        self.error: Optional[str] = None
        self.created = time.time()
        self.finished: Optional[float] = None

    def view(self, with_lines: bool = True) -> dict:
        out = {"id": self.id, "status": self.status, "progress": round(self.progress, 3), "error": self.error}
        if self.finished:
            out["seconds"] = round(self.finished - self.created, 1)
        if with_lines and self.status == "done":
            out["lines"] = self.lines
        return out


class FinalJobs:
    """Final-pass jobs: each runs in its own thread, which queues its chunks one at a time."""

    def __init__(self, work: WorkQueue, run_track: Callable[[dict, Callable, Callable], List[dict]], keep: int = 50):
        self.work = work
        self.run_track = run_track
        self.jobs: Dict[str, FinalJob] = {}
        self.keep = keep

    def start(self, tracks: List[dict]) -> FinalJob:
        job = FinalJob(tracks)
        self.jobs[job.id] = job
        while len(self.jobs) > self.keep:
            self.jobs.pop(next(iter(self.jobs)))
        threading.Thread(target=self._run, args=(job,), name=f"final-{job.id}", daemon=True).start()
        return job

    def _run(self, job: FinalJob) -> None:
        job.status = "running"
        try:
            total = len(job.tracks) or 1
            for k, track in enumerate(job.tracks):

                def progress(p: float, k: int = k) -> None:
                    job.progress = (k + p) / total

                def run(fn: Callable[[], object]) -> object:
                    return self.work.submit(FINAL, fn).result()

                for line in self.run_track(track, progress, run):
                    job.lines.append({**line, "speaker": track.get("speaker")})
                job.progress = (k + 1) / total
            job.lines.sort(key=lambda l: (l["start"], str(l.get("speaker"))))
            job.status = "done"
        except Exception as e:  # noqa: BLE001
            log.exception("final job %s failed", job.id)
            job.status = "error"
            job.error = f"{type(e).__name__}: {e}"
        finally:
            job.finished = time.time()
