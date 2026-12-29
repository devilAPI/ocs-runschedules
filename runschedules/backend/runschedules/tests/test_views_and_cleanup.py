"""Tests for the read endpoints and the cleanup command.

Views are called directly through APIRequestFactory (see
test_run_endpoint.py for why). Covers: actions list (lock state, last run),
runs list filters and bounds, run detail with output tail, settings view,
permission enforcement on reads, and runschedules_cleanup (stale lock
release, lost-run marking, pruning, dry-run).
"""

from datetime import timedelta

import pytest
from django.contrib.auth.models import Permission, User
from django.core.management import call_command
from django.utils import timezone
from rest_framework.test import APIRequestFactory, force_authenticate

from extensions.runschedules.models import RunLock, RunRequest
from extensions.runschedules.runner import try_acquire_lock
from extensions.runschedules.views import (
    ActionsView,
    RunDetailView,
    RunsListView,
    SettingsView,
)


def _user(*codenames, username="viewer", superuser=False):
    if superuser:
        return User.objects.create_superuser(username, "v@a.a", "pw")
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


def test_actions_list(db, action):
    response = _get(ActionsView, _user("view_runrequest"), "/runschedules/actions/")
    assert response.status_code == 200
    results = response.data["results"]
    names = [r["name"] for r in results]
    assert "testAction" in names
    entry = next(r for r in results if r["name"] == "testAction")
    assert entry["active"] is True
    assert entry["locked"] is False
    assert entry["last_run"] is None


def test_actions_list_shows_lock_and_last_run(db, action):
    token = try_acquire_lock("testAction")
    run = RunRequest.objects.create(
        action_name="testAction", status="running", lock_token=token
    )
    RunLock.objects.filter(key="testAction").update(run=run)

    response = _get(ActionsView, _user("view_runrequest"), "/runschedules/actions/")
    entry = next(
        r for r in response.data["results"] if r["name"] == "testAction"
    )
    assert entry["locked"] is True
    assert entry["last_run"]["id"] == run.id
    assert entry["last_run"]["status"] == "running"


def test_actions_list_requires_permission(db, action):
    response = _get(ActionsView, _user(), "/runschedules/actions/")
    assert response.status_code == 403


def test_actions_list_anonymous_denied(db, action):
    response = _get(ActionsView, None, "/runschedules/actions/")
    assert response.status_code in (401, 403)


def test_actions_list_last_run_survives_many_newer_runs(db, action):
    """Regression: a fixed [:500] slice hid older actions' last runs."""
    own = RunRequest.objects.create(action_name="testAction", status="done")
    RunRequest.objects.bulk_create(
        RunRequest(action_name="filler", status="done") for _ in range(600)
    )

    response = _get(ActionsView, _user("view_runrequest"), "/runschedules/actions/")
    entry = next(
        r for r in response.data["results"] if r["name"] == "testAction"
    )
    assert entry["last_run"] is not None
    assert entry["last_run"]["id"] == own.id


def test_runs_list_filters(db, action):
    RunRequest.objects.create(action_name="testAction", status="done")
    RunRequest.objects.create(action_name="testAction", status="failed")
    RunRequest.objects.create(action_name="other", status="done")
    user = _user("view_runrequest")

    response = _get(RunsListView, user, "/runschedules/runs/?action=testAction")
    assert response.data["count"] == 2

    response = _get(RunsListView, user, "/runschedules/runs/?status=failed")
    assert response.data["count"] == 1

    response = _get(RunsListView, user, "/runschedules/runs/?limit=1")
    assert len(response.data["results"]) == 1

    response = _get(RunsListView, user, "/runschedules/runs/?limit=99999")
    assert response.status_code == 400


def test_runs_list_requires_permission(db, action):
    response = _get(RunsListView, _user(), "/runschedules/runs/")
    assert response.status_code == 403


def test_run_detail_includes_output(db, action):
    run = RunRequest.objects.create(
        action_name="testAction",
        status="done",
        output_tail="some captured output",
        exit_code=0,
    )
    user = _user("view_runrequest")
    response = _get(
        RunDetailView, user, f"/runschedules/runs/{run.id}/", run_id=run.id
    )
    assert response.status_code == 200
    assert response.data["output_tail"] == "some captured output"

    # list serializer must NOT include the tail
    response = _get(RunsListView, user, "/runschedules/runs/")
    assert "output_tail" not in response.data["results"][0]


def test_run_detail_404(db):
    response = _get(
        RunDetailView, _user("view_runrequest"), "/runschedules/runs/999999/",
        run_id=999999,
    )
    assert response.status_code == 404


def test_settings_view_any_authenticated_user(db):
    # deliberately readable by a plain user without extension permissions
    response = _get(SettingsView, _user(), "/runschedules/settings/")
    assert response.status_code == 200
    assert "installed_version" in response.data
    assert response.data["runner"]["max_concurrent"] >= 1


def test_settings_view_anonymous_denied(db):
    response = _get(SettingsView, None, "/runschedules/settings/")
    assert response.status_code in (401, 403)


def test_cleanup_releases_stale_lock(db, action):
    token = try_acquire_lock("testAction")
    run = RunRequest.objects.create(
        action_name="testAction", status="running", lock_token=token
    )
    RunLock.objects.filter(key="testAction").update(
        run=run, heartbeat=timezone.now() - timedelta(seconds=3600)
    )

    call_command("runschedules_cleanup")

    assert not RunLock.objects.filter(key="testAction").exists()
    run.refresh_from_db()
    assert run.status == "failed"
    assert "stale" in run.detail


def test_cleanup_keeps_fresh_lock(db, action):
    try_acquire_lock("testAction")
    call_command("runschedules_cleanup")
    assert RunLock.objects.filter(key="testAction").exists()


def test_cleanup_dry_run_changes_nothing(db, action):
    try_acquire_lock("testAction")
    RunLock.objects.filter(key="testAction").update(
        heartbeat=timezone.now() - timedelta(seconds=3600)
    )
    call_command("runschedules_cleanup", dry_run=True)
    assert RunLock.objects.filter(key="testAction").exists()


def test_cleanup_prunes_old_runs(db):
    old = RunRequest.objects.create(action_name="a", status="done")
    RunRequest.objects.filter(pk=old.pk).update(
        created_at=timezone.now() - timedelta(days=400)
    )
    RunRequest.objects.create(action_name="b", status="done")

    call_command("runschedules_cleanup", prune_days=90)

    remaining = set(RunRequest.objects.values_list("action_name", flat=True))
    assert remaining == {"b"}
