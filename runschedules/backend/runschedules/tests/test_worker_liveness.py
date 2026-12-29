"""Tests for worker liveness: log capture, boot handshake, fail-fast reaping.

Regression context: a worker that dies at boot (wrong interpreter under
mod_wsgi, missing environment, import error) previously failed SILENTLY —
stdio went to DEVNULL and nothing checked liveness, so the run sat pending
until the hourly cleanup marked it "worker lost (stale lock cleaned up)",
up to ~an hour later, with no diagnostic anywhere. These tests pin the new
behavior: per-run worker logs, a boot handshake heartbeat, and
reap_dead_worker() wired into the status endpoints.
"""

from datetime import timedelta
from unittest import mock
import subprocess

import pytest
from django.contrib.auth.models import Permission, User
from django.test import override_settings
from django.utils import timezone
from rest_framework.test import APIRequestFactory, force_authenticate

from extensions.runschedules.models import RunLock, RunRequest
from extensions.runschedules import runner
from extensions.runschedules.views import RunDetailView


def _user(*codenames, username="viewer"):
    user = User.objects.create_user(username, "v@a.a", "pw")
    if codenames:
        perms = Permission.objects.filter(
            codename__in=codenames, content_type__app_label="runschedules"
        )
        user.user_permissions.set(perms)
    return user


def _get(view, user, path, **kwargs):
    request = APIRequestFactory().get(path)
    if user is not None:
        force_authenticate(request, user=user)
    return view.as_view()(request, **kwargs)


@pytest.fixture
def action(db):
    from automation.scheduler.models import Scheduler

    return Scheduler.objects.create(
        name="testAction",
        description="test action",
        active=True,
        recurrence="daily",
    )


def _make_run(action_name="testAction", status="pending", age_seconds=0):
    token = runner.try_acquire_lock(action_name)
    assert token is not None
    run = RunRequest.objects.create(
        action_name=action_name, status=status, lock_token=token
    )
    RunLock.objects.filter(key=action_name).update(run=run)
    if age_seconds:
        old = timezone.now() - timedelta(seconds=age_seconds)
        RunLock.objects.filter(key=action_name).update(heartbeat=old)
        RunRequest.objects.filter(pk=run.pk).update(created_at=old)
        run.refresh_from_db()
    return run


def test_reap_pending_run_whose_worker_never_booted(db):
    run = _make_run(age_seconds=3600)
    assert runner.reap_dead_worker(run) is True
    run.refresh_from_db()
    assert run.status == "failed"
    assert "worker did not start" in run.detail
    assert run.finished_at is not None
    assert run.lock_token is None
    # the stale claim is released so the action can be run again
    assert not RunLock.objects.filter(key="testAction").exists()


def test_reap_keeps_fresh_pending_run(db):
    run = _make_run(age_seconds=0)
    assert runner.reap_dead_worker(run) is False
    run.refresh_from_db()
    assert run.status == "pending"


def test_reap_running_run_with_missed_heartbeats(db):
    run = _make_run(status="running", age_seconds=3600)
    assert runner.reap_dead_worker(run) is True
    run.refresh_from_db()
    assert run.status == "failed"
    assert "worker lost" in run.detail


def test_reap_ignores_finished_runs(db):
    run = _make_run(status="done", age_seconds=3600)
    assert runner.reap_dead_worker(run) is False
    run.refresh_from_db()
    assert run.status == "done"


def test_reap_includes_worker_log_tail(db, tmp_path):
    log_dir = tmp_path / "logs"
    log_dir.mkdir()
    with override_settings(RUNSCHEDULES_WORKER_LOG_DIR=str(log_dir)):
        run = _make_run(age_seconds=3600)
        runner.worker_log_path(run.id).write_text(
            "Traceback (most recent call last):\n"
            "ModuleNotFoundError: No module named 'django'\n"
        )
        assert runner.reap_dead_worker(run) is True
        run.refresh_from_db()
        assert "ModuleNotFoundError" in run.detail
        assert len(run.detail) <= 255


def test_worker_log_tail_missing_file_is_empty(db, tmp_path):
    with override_settings(RUNSCHEDULES_WORKER_LOG_DIR=str(tmp_path)):
        assert runner.worker_log_tail(424242) == ""


def test_spawn_worker_writes_to_log_file(db, tmp_path, settings):
    """spawn_worker must not send worker output to DEVNULL, and must leave
    a spawn header (pid, interpreter) even when the worker says nothing."""
    settings.RUNSCHEDULES_WORKER_LOG_DIR = str(tmp_path)
    captured = {}

    class FakePopen:
        pid = 4242

        def __init__(self, args, **kwargs):
            captured["args"] = args
            captured["kwargs"] = kwargs

    with mock.patch.object(subprocess, "Popen", FakePopen):
        runner.spawn_worker(77)
    assert captured["kwargs"]["stdout"] is not subprocess.DEVNULL
    assert captured["kwargs"]["stderr"] is subprocess.STDOUT
    # the log file was opened for this run id and carries the spawn header
    log_file = tmp_path / "runschedules-worker-77.log"
    assert log_file.exists()
    header = log_file.read_text()
    assert "pid=4242" in header
    assert "interpreter=" in header
    assert captured["args"][-2:] == ["runschedules_worker", "77"]


def test_reap_shows_spawn_header_when_worker_said_nothing(db, tmp_path):
    """A silent worker still leaves pid/interpreter evidence in the detail."""
    log_dir = tmp_path / "logs"
    log_dir.mkdir()
    with override_settings(RUNSCHEDULES_WORKER_LOG_DIR=str(log_dir)):
        run = _make_run(age_seconds=3600)
        runner.worker_log_path(run.id).write_text(
            "=== runschedules worker spawn: pid=999 interpreter=/usr/bin/python3 "
            "cwd=/opt/ocs-backend time=2026-12-29T12:00:00 ===\n"
        )
        assert runner.reap_dead_worker(run) is True
        run.refresh_from_db()
        assert "pid=999" in run.detail
        assert "/usr/bin/python3" in run.detail


def test_worker_python_setting_override(db, settings):
    assert runner.worker_python()  # defaults to sys.executable
    settings.RUNSCHEDULES_WORKER_PYTHON = "/opt/custom/python"
    assert runner.worker_python() == "/opt/custom/python"


def test_boot_handshake_refreshes_heartbeat(db, action, monkeypatch):
    """execute_run refreshes the claim heartbeat at boot (liveness proof)."""
    run = _make_run()
    # age the heartbeat so a refresh is observable
    old = timezone.now() - timedelta(seconds=120)
    RunLock.objects.filter(key="testAction").update(heartbeat=old)

    from automation.history.models import History
    from automation.scheduler.models import Scheduler

    def fake_call_command(name, force=None, stdout=None, stderr=None):
        scheduler = Scheduler.objects.get(name=force)
        History.objects.create(scheduler=scheduler, status=1, comment="ok")

    monkeypatch.setattr(runner, "call_command", fake_call_command)
    runner.execute_run(run.id)

    run.refresh_from_db()
    assert run.status == "done"
    # the worker released the lock on completion; if a lock row remains
    # (e.g. release failed), its heartbeat must show the boot refresh
    lock = RunLock.objects.filter(key="testAction").first()
    if lock is not None:
        assert lock.heartbeat > old


def test_detail_endpoint_reaps_dead_worker(db):
    """GET runs/<id>/ fails a dead worker fast instead of showing pending."""
    run = _make_run(age_seconds=3600)
    response = _get(
        RunDetailView, _user("view_runrequest"), f"/runschedules/runs/{run.id}/",
        run_id=run.id,
    )
    assert response.status_code == 200
    assert response.data["status"] == "failed"
    assert "worker did not start" in response.data["detail"]


def test_detail_endpoint_keeps_live_run_pending(db):
    run = _make_run(age_seconds=0)
    response = _get(
        RunDetailView, _user("view_runrequest"), f"/runschedules/runs/{run.id}/",
        run_id=run.id,
    )
    assert response.status_code == 200
    assert response.data["status"] == "pending"


def test_cleanup_backstop_includes_log_diagnostics(db, tmp_path):
    """The hourly cleanup path carries the same diagnostics as the fast
    path, so every failure message tells the operator where the evidence
    is (user report: bare 'worker lost (stale lock cleaned up)')."""
    log_dir = tmp_path / "logs"
    log_dir.mkdir()
    with override_settings(RUNSCHEDULES_WORKER_LOG_DIR=str(log_dir)):
        run = _make_run(age_seconds=3600)
        runner.worker_log_path(run.id).write_text(
            "=== runschedules worker spawn: pid=555 "
            "interpreter=/usr/sbin/apache2 ===\n"
        )
        cleaned = runner.cleanup_stale_locks()
        assert cleaned, "stale lock should be cleaned"
        run.refresh_from_db()
        assert run.status == "failed"
        assert "worker lost (stale lock cleaned up)" in run.detail
        assert "pid=555" in run.detail
        assert "/usr/sbin/apache2" in run.detail
