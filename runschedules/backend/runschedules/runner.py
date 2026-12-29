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

import io
import logging
import subprocess
import sys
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
            run.detail = "worker lost (stale lock cleaned up)"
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
    """Spawn the detached worker subprocess for one RunRequest."""
    manage_py = Path(settings.BASE_DIR) / "manage.py"
    return subprocess.Popen(
        [sys.executable, str(manage_py), "runschedules_worker", str(run_id)],
        cwd=str(settings.BASE_DIR),
        stdin=subprocess.DEVNULL,
        stdout=subprocess.DEVNULL,
        stderr=subprocess.DEVNULL,
        start_new_session=True,
        close_fds=True,
    )


# ---------------------------------------------------------------------------
# Worker side
# ---------------------------------------------------------------------------


def _read_tail(buf, max_bytes):
    """Last `max_bytes` characters of the captured output."""
    try:
        value = buf.getvalue()
    except Exception:
        return ""
    return value[-max_bytes:] if max_bytes > 0 else ""


def _core_result(action_name, started_at):
    """Derive done/failed from the core History rows written since start.

    Returns (status, detail). The core command exits 0 even when a task
    raises (it records History status 2), so the exit code alone cannot
    decide the outcome.
    """
    from automation.history.models import History

    rows = History.objects.filter(
        scheduler__name=action_name, date__gte=started_at
    ).order_by("date")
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

    # Remember the core schedule state before the run: the core command
    # sets Scheduler.last_execution on success, and unless the operator
    # opted in to postponing (run.postpone_schedule), we restore the
    # previous value afterwards so the regular schedule is preserved.
    from automation.scheduler.models import Scheduler

    scheduler = Scheduler.objects.filter(name=key).first()
    previous_last_execution = (
        scheduler.last_execution if scheduler is not None else None
    )

    run.status = "running"
    run.started_at = now
    run.save(update_fields=["status", "started_at"])

    stop = threading.Event()
    lost = threading.Event()
    hb = threading.Thread(
        target=_heartbeat_loop, args=(key, token, stop, lost), daemon=True
    )
    hb.start()

    exit_code = 0
    error = ""
    tail = ""
    # Text buffer: Django's OutputWrapper writes str, and the core command
    # mirrors task logs to self.stdout via a logging StreamHandler.
    buf = io.StringIO()
    try:
        try:
            call_command(
                "automation", force=key, stdout=buf, stderr=buf
            )
        except Exception as e:  # command-level failure (import, DB ...)
            exit_code = 1
            error = f"{type(e).__name__}: {e}"[:255]
            logger.exception("runschedules worker: run %s crashed", run_id)
        tail = _read_tail(buf, output_tail_bytes())
    finally:
        stop.set()
        hb.join(timeout=5)

    finished = timezone.now()
    if error:
        status, detail = "failed", error
    else:
        status, detail = _core_result(key, run.started_at)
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
