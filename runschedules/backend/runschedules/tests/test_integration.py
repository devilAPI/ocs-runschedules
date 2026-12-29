"""End-to-end test of the execution path against the REAL core command.

Registers a runtime automation task in the core namespace (the same
mechanism extension-provided tasks such as winupdateIngest use:
`setattr(automation.tasks, <name>, <TaskClass>)` — core resolves tasks via
`import_string("automation.tasks.<name>")`), creates the matching Scheduler
row, then runs runner.execute_run with the real
`call_command("automation", force=...)`. Verifies:

- the task actually executed (marker file written by the task),
- core wrote its History rows and updated Scheduler.last_execution,
- the RunRequest reflects done + captured output,
- the lock was released.

This is the acceptance-criteria-2 evidence at backend level: a run
triggered through the extension executes and is visible in the core
execution history.
"""

import sys
import types
from pathlib import Path

import pytest

from extensions.runschedules import runner
from extensions.runschedules.models import RunLock, RunRequest

TASK_NAME = "runschedulesTestTask"
TASK_CLASS_NAME = "RunschedulesTestTask"


def _register_task(monkeypatch, execute_fn):
    """Register a task class in the core namespace, winupdate-style."""
    import automation.tasks
    from automation.tasks.abstractTask import AbstractTask

    task_class = type(TASK_CLASS_NAME, (AbstractTask,), {"execute": execute_fn})
    monkeypatch.setattr(automation.tasks, TASK_NAME, task_class, raising=False)
    module_name = f"automation.tasks.{TASK_NAME}"
    module = types.ModuleType(module_name)
    setattr(module, TASK_CLASS_NAME, task_class)
    monkeypatch.setitem(sys.modules, module_name, module)
    return task_class


@pytest.fixture
def scheduled_task(db, monkeypatch, tmp_path):
    from automation.scheduler.models import Scheduler

    marker = tmp_path / "marker.txt"

    def execute(self):
        marker.write_text("ran", encoding="utf-8")
        print("runschedules test task executed")

    _register_task(monkeypatch, execute)
    scheduler = Scheduler.objects.create(
        name=TASK_NAME,
        description="runschedules integration test task",
        active=True,
        recurrence="daily",
    )
    return scheduler, marker


def _make_run(postpone_schedule=False):
    token = runner.try_acquire_lock(TASK_NAME)
    run = RunRequest.objects.create(
        action_name=TASK_NAME,
        status="pending",
        lock_token=token,
        postpone_schedule=postpone_schedule,
    )
    RunLock.objects.filter(key=TASK_NAME).update(run=run)
    return run


def test_real_core_command_executes(scheduled_task):
    scheduler, marker = scheduled_task
    # opt in to postponing: core last_execution stays updated
    run = _make_run(postpone_schedule=True)

    runner.execute_run(run.id)

    # the task really ran
    assert marker.exists()
    assert marker.read_text(encoding="utf-8") == "ran"

    # core history + last_execution are authoritative and were written
    from automation.history.models import History

    statuses = list(
        History.objects.filter(scheduler=scheduler).values_list(
            "status", flat=True
        )
    )
    assert 0 in statuses  # start row
    assert 1 in statuses  # success row
    scheduler.refresh_from_db()
    assert scheduler.last_execution is not None

    # the audit row reflects the outcome
    run.refresh_from_db()
    assert run.status == "done"
    assert run.exit_code == 0
    assert "completed successfully" in run.output_tail
    assert not RunLock.objects.filter(key=TASK_NAME).exists()


def test_schedule_preserved_by_default(scheduled_task):
    """Default (toggle off): last_execution is restored after the run."""
    scheduler, marker = scheduled_task
    run = _make_run()  # postpone_schedule defaults to False

    runner.execute_run(run.id)

    assert marker.exists()  # the task really ran
    scheduler.refresh_from_db()
    assert scheduler.last_execution is None  # restored to the previous value

    # core still wrote its history rows; only the schedule hint was restored
    from automation.history.models import History

    assert History.objects.filter(scheduler=scheduler, status=1).exists()

    run.refresh_from_db()
    assert run.status == "done"
    assert "schedule preserved" in run.detail
    assert not RunLock.objects.filter(key=TASK_NAME).exists()


def test_real_core_command_failure_is_derived(scheduled_task, monkeypatch):
    """A task that raises must surface as failed via core History status 2."""
    scheduler, _marker = scheduled_task

    def boom(self):
        raise ValueError("task exploded")

    _register_task(monkeypatch, boom)
    run = _make_run()

    runner.execute_run(run.id)

    run.refresh_from_db()
    assert run.status == "failed"
    assert "task exploded" in run.detail
    assert not RunLock.objects.filter(key=TASK_NAME).exists()
