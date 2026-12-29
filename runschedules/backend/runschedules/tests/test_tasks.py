"""Tests for the runschedulesCleanup automation task and setup command.

Covers: runtime registration in the core namespace (no core edits), task
execution releasing stale locks, the real core command path running the
task through `automation --force`, and the setup command's idempotency
(an administrator's scheduler-row changes are never reset).
"""

import sys
from datetime import timedelta

import pytest
from django.core.management import call_command
from django.utils import timezone

from extensions.runschedules.models import RunLock, RunRequest
from extensions.runschedules.runner import try_acquire_lock
from extensions.runschedules.tasks import (
    SCHEDULER_NAME,
    TASK_NAME,
    RunschedulesCleanup,
    register_task,
)


def test_register_task_is_idempotent(db):
    register_task()
    register_task()
    import automation.tasks

    assert getattr(automation.tasks, TASK_NAME) is RunschedulesCleanup
    assert f"automation.tasks.{TASK_NAME}" in sys.modules


def test_task_execution_releases_stale_locks(db):
    from automation.scheduler.models import Scheduler

    Scheduler.objects.create(
        name="victimAction", description="d", active=True, recurrence="daily"
    )
    token = try_acquire_lock("victimAction")
    run = RunRequest.objects.create(
        action_name="victimAction", status="running", lock_token=token
    )
    RunLock.objects.filter(key="victimAction").update(
        run=run, heartbeat=timezone.now() - timedelta(seconds=3600)
    )

    RunschedulesCleanup().execute()

    assert not RunLock.objects.filter(key="victimAction").exists()
    run.refresh_from_db()
    assert run.status == "failed"


def test_real_core_command_runs_the_cleanup_task(db):
    """The task is reachable through the core `automation --force` path."""
    from automation.scheduler.models import Scheduler

    register_task()
    Scheduler.objects.get_or_create(
        name=SCHEDULER_NAME,
        defaults={
            "description": "cleanup",
            "active": True,
            "recurrence": "hourly",
        },
    )
    token = try_acquire_lock("victimAction2")
    RunLock.objects.filter(key="victimAction2").update(
        heartbeat=timezone.now() - timedelta(seconds=3600)
    )

    call_command("automation", force=SCHEDULER_NAME)

    assert not RunLock.objects.filter(key="victimAction2").exists()


def test_setup_command_is_idempotent_and_non_destructive(db):
    from automation.scheduler.models import Scheduler

    call_command("runschedules_setup")
    row = Scheduler.objects.get(name=SCHEDULER_NAME)
    assert row.active is True
    assert row.recurrence == "hourly"

    # an administrator's changes must survive a re-run
    row.active = False
    row.recurrence = "weekly"
    row.save()
    call_command("runschedules_setup")
    row.refresh_from_db()
    assert row.active is False
    assert row.recurrence == "weekly"
