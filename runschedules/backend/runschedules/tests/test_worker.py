"""Tests for the worker execution path (runner.execute_run).

The core `automation` command is stubbed: these tests verify the extension's
own responsibilities — lock validation, status transitions, output capture,
result derivation from core History rows, and lock release. The real core
command path is covered by test_core_command_integration (marked slow,
runs the actual `automation --force` against a registered test task).
"""

import pytest
from django.utils import timezone

from extensions.runschedules.models import RunLock, RunRequest
from extensions.runschedules import runner


@pytest.fixture
def action(db):
    from automation.scheduler.models import Scheduler

    return Scheduler.objects.create(
        name="testAction",
        description="test action",
        active=True,
        recurrence="daily",
    )


def _make_run(action_name="testAction", status="pending"):
    token = runner.try_acquire_lock(action_name)
    assert token is not None
    run = RunRequest.objects.create(
        action_name=action_name, status=status, lock_token=token
    )
    RunLock.objects.filter(key=action_name).update(run=run)
    return run


def _fake_call_command_factory(history_status, output="hello output"):
    """Build a call_command stub that writes core-style History rows."""

    def fake_call_command(name, force=None, stdout=None, stderr=None):
        assert name == "automation"
        from automation.history.models import History
        from automation.scheduler.models import Scheduler

        scheduler = Scheduler.objects.get(name=force)
        History.objects.create(
            scheduler=scheduler, status=0, comment="Starting task"
        )
        if stdout is not None:
            stdout.write(output)
        History.objects.create(
            scheduler=scheduler,
            status=history_status,
            comment="finished" if history_status == 1 else "boom",
        )

    return fake_call_command


def test_execute_done(action, monkeypatch):
    run = _make_run()
    monkeypatch.setattr(
        "extensions.runschedules.runner.call_command",
        _fake_call_command_factory(1),
    )

    runner.execute_run(run.id)

    run.refresh_from_db()
    assert run.status == "done"
    assert run.exit_code == 0
    assert "hello output" in run.output_tail
    assert run.started_at is not None
    assert run.finished_at is not None
    assert run.duration_seconds() is not None
    assert run.lock_token is None
    assert not RunLock.objects.filter(key="testAction").exists()


def test_execute_failed_from_core_history(action, monkeypatch):
    run = _make_run()
    monkeypatch.setattr(
        "extensions.runschedules.runner.call_command",
        _fake_call_command_factory(2),
    )

    runner.execute_run(run.id)

    run.refresh_from_db()
    assert run.status == "failed"
    assert "boom" in run.detail


def test_execute_command_crash(action, monkeypatch):
    run = _make_run()

    def boom(*args, **kwargs):
        raise RuntimeError("kaboom")

    monkeypatch.setattr("extensions.runschedules.runner.call_command", boom)

    runner.execute_run(run.id)

    run.refresh_from_db()
    assert run.status == "failed"
    assert run.exit_code == 1
    assert "kaboom" in run.detail
    # lock released even on crash
    assert not RunLock.objects.filter(key="testAction").exists()


def test_execute_no_history_marks_failed(action, monkeypatch):
    run = _make_run()
    monkeypatch.setattr(
        "extensions.runschedules.runner.call_command", lambda *a, **k: None
    )

    runner.execute_run(run.id)

    run.refresh_from_db()
    assert run.status == "failed"
    assert "no execution recorded" in run.detail


def test_execute_without_lock_skips(action):
    run = RunRequest.objects.create(action_name="testAction", status="pending")
    # no lock held by anyone
    runner.execute_run(run.id)
    run.refresh_from_db()
    assert run.status == "skipped"


def test_execute_with_foreign_lock_skips(action):
    # someone else holds the lock for this action
    other_token = runner.try_acquire_lock("testAction")
    run = RunRequest.objects.create(
        action_name="testAction", status="pending", lock_token=other_token
    )
    # the run's token was replaced in the lock by a takeover
    import uuid

    RunLock.objects.filter(key="testAction").update(owner_token=uuid.uuid4())

    runner.execute_run(run.id)
    run.refresh_from_db()
    assert run.status == "skipped"
    # the foreign lock is untouched
    assert RunLock.objects.filter(key="testAction").exists()


def test_output_tail_is_bounded(action, monkeypatch, settings):
    settings.RUNSCHEDULES_OUTPUT_TAIL_BYTES = 16
    run = _make_run()
    monkeypatch.setattr(
        "extensions.runschedules.runner.call_command",
        _fake_call_command_factory(1, output="x" * 1000),
    )

    runner.execute_run(run.id)

    run.refresh_from_db()
    assert run.status == "done"
    assert len(run.output_tail) <= 16
    assert run.output_tail == "x" * 16


def test_tail_buffer_keeps_only_the_tail():
    """Memory stays bounded no matter how much is written."""
    from extensions.runschedules.runner import TailBuffer

    buf = TailBuffer(10)
    for i in range(1000):
        buf.write(f"line-{i}\n")
    value = buf.getvalue()
    assert len(value) <= 10
    assert value.endswith(f"line-{999}\n"[-10:])
    # flush is a no-op but must exist for logging.StreamHandler
    buf.flush()


def test_second_worker_does_not_execute_a_claimed_run(action, monkeypatch):
    """Atomic claim: a second worker for the same run_id must not re-run."""
    run = _make_run()
    # simulate the first worker having claimed the run
    RunRequest.objects.filter(pk=run.pk).update(status="running")

    called = []

    def spy(*args, **kwargs):
        called.append(args)

    monkeypatch.setattr("extensions.runschedules.runner.call_command", spy)

    runner.execute_run(run.id)

    assert called == []
    run.refresh_from_db()
    assert run.status == "running"  # untouched by the second worker
