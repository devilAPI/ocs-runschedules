"""Execution engine for manual runs: locking, worker spawn, result capture.

Design (see docs/FINDINGS.md §6):

- The web process never runs the automation itself. ``POST .../run/<action>/``
  acquires the extension lock synchronously (a simultaneous second request
  gets 409), creates a ``RunRequest`` and spawns a **detached subprocess**
  ``<python> manage.py runschedules_worker <run_id>``. The worker survives a
  runserver autoreload and holds no web worker thread.
- The worker executes ``call_command("automation", force=<action>)`` with
  stdout/stderr captured to a bounded buffer. Core stays authoritative: it
  writes its own ``automation.history`` rows and updates
  ``Scheduler.last_execution``; the worker derives done/failed from those
  History rows because the core command exits 0 even when a task fails.
- The lock is an owner-token + heartbeat claim (winupdate convention).
  Release is owner-conditional: a stolen/expired claim is never deleted.
"""

import logging
import shutil
import subprocess
import sys
import tempfile
import threading
import uuid
from datetime import timedelta
from pathlib import Path

from django.conf import settings
from django.core.management import call_command
from django.db import IntegrityError, transaction
from django.utils import timezone

from .models import RunLock, RunRequest

logger = logging.getLogger("extensions.runschedules")

DEFAULT_MAX_CONCURRENT = 3
DEFAULT_LOCK_STALE_SECONDS = 300
DEFAULT_HEARTBEAT_SECONDS = 15
DEFAULT_OUTPUT_TAIL_BYTES = 64 * 1024
DEFAULT_WORKER_BOOT_TIMEOUT = 60
DEFAULT_WORKER_LOST_SECONDS = 60


def max_concurrent():
    return int(
        getattr(settings, "RUNSCHEDULES_MAX_CONCURRENT", DEFAULT_MAX_CONCURRENT)
    )


def lock_stale_delta():
    return timedelta(
        seconds=int(
            getattr(
                settings,
                "RUNSCHEDULES_LOCK_STALE_SECONDS",
                DEFAULT_LOCK_STALE_SECONDS,
            )
        )
    )


def heartbeat_seconds():
    return int(
        getattr(
            settings, "RUNSCHEDULES_HEARTBEAT_SECONDS", DEFAULT_HEARTBEAT_SECONDS
        )
    )


def output_tail_bytes():
    return int(
        getattr(
            settings,
            "RUNSCHEDULES_OUTPUT_TAIL_BYTES",
            DEFAULT_OUTPUT_TAIL_BYTES,
        )
    )


def confirm_required_actions():
    """Action names that require typing the name to confirm (destructive)."""
    return set(
        getattr(settings, "RUNSCHEDULES_CONFIRM_ACTIONS", []) or []
    )


def worker_python():
    """Interpreter for the worker subprocess.

    Resolution order:

    1. ``RUNSCHEDULES_WORKER_PYTHON`` setting (explicit operator override)
    2. ``sys.executable`` when it is a python binary (venv-based servers)
    3. first ``python3``/``python`` on PATH

    Case (3) covers embedded web servers (Apache/mod_wsgi), where
    ``sys.executable`` is the *server* binary (e.g. /usr/sbin/apache2):
    spawning [apache2, manage.py, runschedules_worker, ...] dies at exec
    with zero output — the exact "no worker log output" failure. A PATH
    python is not guaranteed to carry the project's dependencies, but a
    wrong-but-python interpreter at least produces an ImportError in the
    worker log (surfaced in the run detail), and runschedules_doctor
    reports the resolution so the operator can pin the right one via
    ``RUNSCHEDULES_WORKER_PYTHON``.
    """
    configured = getattr(settings, "RUNSCHEDULES_WORKER_PYTHON", "")
    if configured:
        return configured
    exe = sys.executable
    if exe and Path(exe).name.lower().startswith("python"):
        return exe
    for name in ("python3", "python"):
        found = shutil.which(name)
        if found:
            return found
    return exe


def worker_boot_timeout_seconds():
    """How long a pending run may wait for the worker's boot handshake."""
    return int(
        getattr(
            settings,
            "RUNSCHEDULES_WORKER_BOOT_TIMEOUT",
            DEFAULT_WORKER_BOOT_TIMEOUT,
        )
    )


def worker_lost_seconds():
    """Missed-heartbeat window after which a running worker counts as dead.

    A live worker heartbeats every ``RUNSCHEDULES_HEARTBEAT_SECONDS`` (15s
    default), so the 60s default tolerates four missed beats.
    """
    return int(
        getattr(
            settings,
            "RUNSCHEDULES_WORKER_LOST_SECONDS",
            DEFAULT_WORKER_LOST_SECONDS,
        )
    )


def worker_log_dir():
    """Directory for per-run worker logs (stdout/stderr of the subprocess)."""
    configured = getattr(settings, "RUNSCHEDULES_WORKER_LOG_DIR", "")
    if configured:
        return Path(configured)
    base = Path(settings.BASE_DIR) / "logs"
    try:
        base.mkdir(parents=True, exist_ok=True)
        return base
    except OSError:
        return Path(tempfile.gettempdir())


def worker_log_path(run_id):
    return worker_log_dir() / f"runschedules-worker-{int(run_id)}.log"


def worker_log_tail(run_id, max_chars=200):
    """Last chars of a run's worker log ('' when absent/unreadable)."""
    try:
        data = worker_log_path(run_id).read_bytes()[-4096:]
    except OSError:
        return ""
    text = data.decode("utf-8", errors="replace").strip()
    return text[-max_chars:] if text else ""


# ---------------------------------------------------------------------------
# Locking
# ---------------------------------------------------------------------------


def try_acquire_lock(key):
    """Return a new owner token, or None when a fresh claim exists.

    A stale claim (heartbeat older than the threshold) is taken over; the
    run it belonged to is marked failed so the audit trail never shows a
    forever-running row.
    """
    token = uuid.uuid4()
    now = timezone.now()
    try:
        with transaction.atomic():
            RunLock.objects.create(key=key, owner_token=token, heartbeat=now)
        return token
    except IntegrityError:
        pass

    stale_before = now - lock_stale_delta()
    stale = RunLock.objects.filter(key=key, heartbeat__lt=stale_before).first()
    if stale is None:
        return None
    if stale.run is not None and stale.run.status in ("pending", "running"):
        stale.run.status = "failed"
        stale.run.detail = "lock taken over after stale heartbeat (worker lost)"
        stale.run.finished_at = now
        stale.run.save(
            update_fields=["status", "detail", "finished_at"]
        )
    claimed = RunLock.objects.filter(
        key=key, heartbeat__lt=stale_before
    ).update(owner_token=token, heartbeat=now, run=None)
    return token if claimed else None


def release_lock(key, token):
    """Owner-conditional release; a stolen/expired claim is never deleted."""
    try:
        RunLock.objects.filter(key=key, owner_token=token).delete()
    except Exception:
        logger.exception("runschedules: could not release lock for %s", key)


def cleanup_stale_locks(now=None, dry_run=False):
    """Release locks whose heartbeat went stale; mark their runs failed.

    Returns a list of {"key", "run_id", "heartbeat"} dicts for the locks
    that were (or, with dry_run, would be) cleaned. Shared by the
    runschedules_cleanup command and the runschedulesCleanup automation
    task so both paths behave identically.
    """
    now = now or timezone.now()
    stale_before = now - lock_stale_delta()
    cleaned = []
    stale_locks = list(
        RunLock.objects.filter(heartbeat__lt=stale_before).select_related("run")
    )
    for lock in stale_locks:
        cleaned.append(
            {
                "key": lock.key,
                "run_id": getattr(lock.run, "id", None),
                "heartbeat": lock.heartbeat,
            }
        )
        if dry_run:
            continue
        run = lock.run
        if run is not None and run.status in ("pending", "running"):
            run.status = "failed"
            run.detail = _dead_worker_detail(
                run, "worker lost (stale lock cleaned up)"
            )
            run.finished_at = now
            run.lock_token = None
            run.save(
                update_fields=["status", "detail", "finished_at", "lock_token"]
            )
        release_lock(lock.key, lock.owner_token)
    return cleaned


def _heartbeat_loop(key, token, stop, lost):
    """Keep the claim alive while the run executes; flag loss on error."""
    try:
        while not stop.wait(heartbeat_seconds()):
            updated = RunLock.objects.filter(
                key=key, owner_token=token
            ).update(heartbeat=timezone.now())
            if not updated:
                lost.set()
                return
    except Exception:
        logger.exception("runschedules: heartbeat loop failed for %s", key)
        lost.set()


# ---------------------------------------------------------------------------
# Worker spawn (web process side)
# ---------------------------------------------------------------------------


def spawn_worker(run_id):
    """Spawn the detached worker subprocess for one RunRequest.

    stdout/stderr go to a per-run log file (NOT DEVNULL): when the worker
    dies at boot — wrong interpreter under mod_wsgi, missing environment,
    import error — that log is the only diagnostic, and reap_dead_worker()
    surfaces its tail in the run detail shown in the console. A spawn
    header (pid, interpreter, time) is written first so even a worker that
    produces zero output leaves evidence behind.
    """
    manage_py = Path(settings.BASE_DIR) / "manage.py"
    with open(worker_log_path(run_id), "ab") as log:
        proc = subprocess.Popen(
            [
                worker_python(),
                str(manage_py),
                "runschedules_worker",
                str(run_id),
            ],
            cwd=str(settings.BASE_DIR),
            stdin=subprocess.DEVNULL,
            stdout=log,
            stderr=subprocess.STDOUT,
            start_new_session=True,
            close_fds=True,
        )
        log.write(
            (
                f"=== runschedules worker spawn: pid={proc.pid} "
                f"interpreter={worker_python()} cwd={settings.BASE_DIR} "
                f"time={timezone.now().isoformat()} ===\n"
            ).encode("utf-8", errors="replace")
        )
        log.flush()
        return proc


def _dead_worker_detail(run, reason):
    """Failure detail for a dead worker, with log diagnostics attached.

    Shared by reap_dead_worker (fast path, status endpoints) and
    cleanup_stale_locks (hourly backstop) so EVERY failure path tells the
    operator where the evidence is.
    """
    log_path = worker_log_path(run.id)
    tail = worker_log_tail(run.id)
    if tail:
        loginfo = f"log: {tail}"
    elif log_path.exists():
        loginfo = f"log {log_path} exists but is empty"
    else:
        loginfo = f"no log file at {log_path}"
    return f"{reason}; {loginfo}"[:255]


def reap_dead_worker(run, now=None):
    """Fail fast when the worker process for ``run`` is gone.

    Called from the status endpoints. Without this, a worker that dies at
    boot leaves the run pending until the hourly cleanup command notices
    the stale lock — up to ~an hour later — and only then marks it
    "worker lost (stale lock cleaned up)" with no diagnostic. Returns True
    when the run was reaped.
    """
    if run.status not in ("pending", "running"):
        return False
    now = now or timezone.now()
    lock = None
    if run.lock_token:
        lock = RunLock.objects.filter(
            key=run.action_name, owner_token=run.lock_token
        ).first()
    if run.status == "pending":
        # The claim heartbeat was set at spawn time; the worker refreshes it
        # at boot (boot handshake in execute_run). No refresh within the boot
        # timeout means the worker never started.
        timeout = worker_boot_timeout_seconds()
        reference = lock.heartbeat if lock is not None else run.created_at
        reason = f"worker did not start within {timeout}s"
    else:
        # A live worker heartbeats every heartbeat_seconds(); several missed
        # beats mean the process is gone.
        timeout = worker_lost_seconds()
        reference = (
            lock.heartbeat
            if lock is not None
            else (run.started_at or run.created_at)
        )
        reason = f"worker lost (no heartbeat for {timeout}s)"
    if now - reference <= timedelta(seconds=timeout):
        return False
    detail = _dead_worker_detail(run, reason)
    run.status = "failed"
    run.detail = detail[:255]
    run.finished_at = now
    run.lock_token = None
    run.save(update_fields=["status", "detail", "finished_at", "lock_token"])
    if lock is not None:
        release_lock(lock.key, lock.owner_token)
    logger.warning(
        "runschedules: reaped dead worker for run %s: %s", run.id, detail
    )
    return True


# ---------------------------------------------------------------------------
# Worker side
# ---------------------------------------------------------------------------


class TailBuffer:
    """Writable text buffer that keeps only the last `max_chars` characters.

    Drop-in for the stdout/stderr streams Django's OutputWrapper and
    logging.StreamHandler expect (write/flush). Unlike io.StringIO the
    memory stays bounded no matter how chatty the automated task is; the
    stored audit tail was always bounded, the capture buffer must be too.
    """

    def __init__(self, max_chars):
        self.max_chars = max(0, int(max_chars))
        self._parts = []
        self._size = 0

    def write(self, s):
        s = str(s)
        if not s:
            return
        self._parts.append(s)
        self._size += len(s)
        # Trim from the front until within budget (amortized O(1) per write).
        while self._size > self.max_chars and self._parts:
            excess = self._size - self.max_chars
            first = self._parts[0]
            if len(first) <= excess:
                self._parts.pop(0)
                self._size -= len(first)
            else:
                self._parts[0] = first[excess:]
                self._size -= excess

    def flush(self):
        pass

    def getvalue(self):
        return "".join(self._parts)


def _core_result(action_name, history_mark):
    """Derive done/failed from the core History rows written during the run.

    `history_mark` is the max History id captured before the run; only rows
    with a higher id are considered, which narrows the attribution window to
    this run. Limitation (documented): a CONCURRENT core cron run of the same
    action inside that window still writes rows here and can flip the
    derived result — perfect attribution needs core changes.

    Returns (status, detail). The core command exits 0 even when a task
    raises (it records History status 2), so the exit code alone cannot
    decide the outcome.
    """
    from automation.history.models import History

    rows = History.objects.filter(
        scheduler__name=action_name, id__gt=history_mark
    ).order_by("id")
    statuses = list(rows.values_list("status", flat=True))
    if 2 in statuses:
        last_fail = rows.filter(status=2).last()
        return "failed", (last_fail.comment[:255] if last_fail else "task failed")
    if 1 in statuses:
        return "done", ""
    return "failed", "no execution recorded by core (task missing or inactive)"


def execute_run(run_id):
    """Worker entry point: execute one RunRequest end to end."""
    try:
        run = RunRequest.objects.get(pk=run_id)
    except RunRequest.DoesNotExist:
        logger.error("runschedules worker: run %s does not exist", run_id)
        return

    key = run.action_name
    token = run.lock_token
    now = timezone.now()

    lock = RunLock.objects.filter(key=key, owner_token=token).first()
    if lock is None or token is None:
        run.status = "skipped"
        run.detail = "lock not held by this worker (contention or takeover)"
        run.finished_at = now
        run.save(update_fields=["status", "detail", "finished_at"])
        return

    # Boot handshake: refresh the claim immediately so the status endpoints
    # can distinguish a live worker from one that never started
    # (reap_dead_worker fails pending runs whose heartbeat was never
    # refreshed within the boot timeout).
    RunLock.objects.filter(key=key, owner_token=token).update(heartbeat=now)

    # Remember the core schedule state before the run: the core command
    # sets Scheduler.last_execution on success, and unless the operator
    # opted in to postponing (run.postpone_schedule), we restore the
    # previous value afterwards so the regular schedule is preserved.
    from automation.scheduler.models import Scheduler

    scheduler = Scheduler.objects.filter(name=key).first()
    previous_last_execution = (
        scheduler.last_execution if scheduler is not None else None
    )

    # History id mark for result attribution (see _core_result).
    from automation.history.models import History
    from django.db.models import Max

    history_mark = History.objects.aggregate(m=Max("id"))["m"] or 0

    # Atomic claim: exactly one worker may execute a given run. A second
    # worker spawned for the same run_id (manual CLI invocation, errant
    # retry) sees status != pending and exits without running the task.
    claimed = RunRequest.objects.filter(pk=run_id, status="pending").update(
        status="running", started_at=now
    )
    if not claimed:
        logger.warning(
            "runschedules worker: run %s already claimed, not executing", run_id
        )
        return
    run.status = "running"
    run.started_at = now

    stop = threading.Event()
    lost = threading.Event()
    hb = threading.Thread(
        target=_heartbeat_loop, args=(key, token, stop, lost), daemon=True
    )
    hb.start()

    exit_code = 0
    error = ""
    tail = ""
    # Bounded text buffer: Django's OutputWrapper writes str, and the core
    # command mirrors task logs to self.stdout via a logging StreamHandler.
    buf = TailBuffer(output_tail_bytes())
    try:
        try:
            call_command(
                "automation", force=key, stdout=buf, stderr=buf
            )
        except Exception as e:  # command-level failure (import, DB ...)
            exit_code = 1
            error = f"{type(e).__name__}: {e}"[:255]
            logger.exception("runschedules worker: run %s crashed", run_id)
        tail = buf.getvalue()
    finally:
        stop.set()
        hb.join(timeout=5)

    finished = timezone.now()
    if error:
        status, detail = "failed", error
    else:
        status, detail = _core_result(key, history_mark)
    if lost.is_set():
        detail = (detail + " | " if detail else "") + "lock lost during run"[:255]

    # Preserve the regular schedule unless the operator opted in to
    # postponing it. The restore is conditional on the current value still
    # being the one this run (or a concurrent writer) left, so a schedule
    # update that happened in between is never clobbered. On a failed run
    # core never touched last_execution, making this a no-op.
    restored = False
    if not run.postpone_schedule and scheduler is not None:
        current = Scheduler.objects.filter(name=key).values_list(
            "last_execution", flat=True
        ).first()
        if current != previous_last_execution:
            restored = bool(
                Scheduler.objects.filter(
                    name=key, last_execution=current
                ).update(last_execution=previous_last_execution)
            )
    if restored:
        detail = (
            (detail + " | " if detail else "")
            + "last_execution restored (schedule preserved)"
        )[:255]

    run.status = status
    run.exit_code = exit_code
    run.output_tail = tail
    run.detail = detail[:255]
    run.finished_at = finished
    run.lock_token = None
    run.save(
        update_fields=[
            "status",
            "exit_code",
            "output_tail",
            "detail",
            "finished_at",
            "lock_token",
        ]
    )
    release_lock(key, token)
