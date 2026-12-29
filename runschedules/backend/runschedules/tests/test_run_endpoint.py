"""Tests for the run trigger endpoint (RunActionView).

Views are called directly through APIRequestFactory (the winupdate test
convention): the core mounts extension URLs only for extensions whose
registry row is enabled, which a fresh test DB does not have. Calling the
view directly exercises the same permission classes, validation and runner
wiring as the mounted endpoint.

Covers: permission enforcement (view vs add codenames, anonymous), unknown
action, inactive action, the destructive-action confirm guard, the global
concurrency cap, lock contention (409), successful trigger (202 + worker
spawn + audit row), and spawn-failure cleanup.
"""

import pytest
from django.contrib.auth.models import Permission, User
from django.core.cache import cache
from rest_framework.test import APIRequestFactory, force_authenticate

from extensions.runschedules.models import RunLock, RunRequest
from extensions.runschedules.views import RunActionView


@pytest.fixture(autouse=True)
def high_throttle(settings):
    """Keep the run throttle out of unrelated tests; the throttle test
    overrides the rate and clears the cache itself. (Test-DB rollbacks
    reuse user pks, so throttle cache keys would otherwise collide.)"""
    settings.RUNSCHEDULES_RUN_THROTTLE = "1000/min"
    cache.clear()


def _user(*codenames, username="runner", superuser=False):
    if superuser:
        return User.objects.create_superuser(username, "r@a.a", "pw")
    user = User.objects.create_user(username, "r@a.a", "pw")
    if codenames:
        perms = Permission.objects.filter(
            codename__in=codenames, content_type__app_label="runschedules"
        )
        user.user_permissions.set(perms)
    return user


def _post(user, action_name="testAction", data=None):
    request = APIRequestFactory().post(
        f"/runschedules/run/{action_name}/", data or {}, format="json"
    )
    if user is not None:
        force_authenticate(request, user=user)
    return RunActionView.as_view()(request, action_name=action_name)


@pytest.fixture
def action(db):
    from automation.scheduler.models import Scheduler

    return Scheduler.objects.create(
        name="testAction",
        description="test action",
        active=True,
        recurrence="daily",
    )


@pytest.fixture
def inactive_action(db):
    from automation.scheduler.models import Scheduler

    return Scheduler.objects.create(
        name="inactiveAction",
        description="inactive",
        active=False,
        recurrence="daily",
    )


def test_anonymous_denied(db, action):
    response = _post(None)
    assert response.status_code in (401, 403)


def test_no_permission_denied(db, action):
    response = _post(_user("view_runrequest"))
    assert response.status_code == 403


def test_view_permission_does_not_allow_run(db, action):
    response = _post(_user("view_runrequest", username="viewer"))
    assert response.status_code == 403
    assert not RunRequest.objects.exists()


def test_unknown_action_404(db):
    response = _post(_user("add_runrequest", superuser=False), "noSuchAction")
    assert response.status_code == 404


def test_inactive_action_400(db, inactive_action):
    response = _post(_user("add_runrequest"), "inactiveAction")
    assert response.status_code == 400
    assert not RunRequest.objects.exists()


def test_trigger_success(db, action, monkeypatch):
    spawned = []

    class FakeProc:
        pid = 4242

    def fake_spawn(run_id):
        spawned.append(run_id)
        return FakeProc()

    monkeypatch.setattr(
        "extensions.runschedules.views.spawn_worker", fake_spawn
    )

    user = _user("add_runrequest")
    response = _post(user)
    assert response.status_code == 202
    run = RunRequest.objects.get()
    assert run.action_name == "testAction"
    assert run.status == "pending"
    assert run.requested_by == user
    assert run.lock_token is not None
    assert run.postpone_schedule is False  # default off: preserve schedule
    assert spawned == [run.id]
    assert RunLock.objects.filter(key="testAction").exists()


def test_trigger_with_postpone_opt_in(db, action, monkeypatch):
    monkeypatch.setattr(
        "extensions.runschedules.views.spawn_worker", lambda run_id: None
    )
    response = _post(_user("add_runrequest"), data={"postpone": True})
    assert response.status_code == 202
    run = RunRequest.objects.get()
    assert run.postpone_schedule is True


def test_postpone_must_be_a_real_boolean(db, action, monkeypatch):
    """bool("false") is True — a string must be rejected, not misinterpreted."""
    monkeypatch.setattr(
        "extensions.runschedules.views.spawn_worker", lambda run_id: None
    )
    response = _post(_user("add_runrequest"), data={"postpone": "false"})
    assert response.status_code == 400
    assert not RunRequest.objects.exists()


def test_non_object_body_is_400_not_500(db, action, monkeypatch):
    monkeypatch.setattr(
        "extensions.runschedules.views.spawn_worker", lambda run_id: None
    )
    response = _post(_user("add_runrequest"), data=[1, 2, 3])
    assert response.status_code == 400
    assert not RunRequest.objects.exists()


def test_run_throttle_limits_repeated_triggers(db, monkeypatch, settings):
    """Eleven rapid triggers by one user: the 11th is throttled (429)."""
    settings.RUNSCHEDULES_MAX_CONCURRENT = 100
    settings.RUNSCHEDULES_RUN_THROTTLE = "10/min"
    cache.clear()
    from automation.scheduler.models import Scheduler

    for i in range(11):
        Scheduler.objects.create(
            name=f"throttleAction{i}", description="d", active=True, recurrence="daily"
        )
    monkeypatch.setattr(
        "extensions.runschedules.views.spawn_worker", lambda run_id: None
    )
    user = _user("add_runrequest")
    statuses = [
        _post(user, action_name=f"throttleAction{i}").status_code for i in range(11)
    ]
    assert statuses[:10] == [202] * 10
    assert statuses[10] == 429


def test_concurrent_trigger_409(db, action, monkeypatch):
    monkeypatch.setattr(
        "extensions.runschedules.views.spawn_worker", lambda run_id: None
    )
    user = _user("add_runrequest")
    first = _post(user)
    assert first.status_code == 202
    second = _post(user)
    assert second.status_code == 409
    assert RunRequest.objects.count() == 1


def test_concurrency_cap(db, action, monkeypatch, settings):
    settings.RUNSCHEDULES_MAX_CONCURRENT = 1
    monkeypatch.setattr(
        "extensions.runschedules.views.spawn_worker", lambda run_id: None
    )
    # one already-'running' row from another action exhausts the cap
    RunRequest.objects.create(action_name="other", status="running")
    response = _post(_user("add_runrequest"))
    assert response.status_code == 429


def test_confirm_guard(db, action, monkeypatch, settings):
    settings.RUNSCHEDULES_CONFIRM_ACTIONS = ["testAction"]
    monkeypatch.setattr(
        "extensions.runschedules.views.spawn_worker", lambda run_id: None
    )
    user = _user("add_runrequest")

    response = _post(user, data={"confirm": "wrong"})
    assert response.status_code == 400

    response = _post(user, data={"confirm": "testAction"})
    assert response.status_code == 202


def test_spawn_failure_releases_lock(db, action, monkeypatch):
    def boom(run_id):
        raise OSError("no exec")

    monkeypatch.setattr("extensions.runschedules.views.spawn_worker", boom)

    response = _post(_user("add_runrequest"))
    assert response.status_code == 500
    run = RunRequest.objects.get()
    assert run.status == "failed"
    assert run.lock_token is None
    assert not RunLock.objects.filter(key="testAction").exists()
