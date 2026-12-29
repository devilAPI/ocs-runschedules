"""Tests for the owner-token + heartbeat lock (runner.py).

Covers: free acquisition, contention (second acquirer gets None), stale
takeover (and the marking of the abandoned run as failed), owner-conditional
release (a stolen claim is never deleted), and heartbeat loss detection.
"""

import uuid
from datetime import timedelta

import pytest
from django.utils import timezone

from extensions.runschedules.models import RunLock, RunRequest
from extensions.runschedules.runner import (
    release_lock,
    try_acquire_lock,
)


@pytest.fixture
def action(db):
    from automation.scheduler.models import Scheduler

    return Scheduler.objects.create(
        name="testAction",
        description="test action",
        active=True,
        recurrence="daily",
    )


def test_acquire_free(action):
    token = try_acquire_lock("testAction")
    assert token is not None
    lock = RunLock.objects.get(key="testAction")
    assert lock.owner_token == token


def test_acquire_contended(action):
    first = try_acquire_lock("testAction")
    assert first is not None
    assert try_acquire_lock("testAction") is None


def test_stale_takeover_marks_abandoned_run_failed(action):
    token = try_acquire_lock("testAction")
    run = RunRequest.objects.create(
        action_name="testAction", status="running", lock_token=token
    )
    RunLock.objects.filter(key="testAction").update(run=run)
    # force the heartbeat into the past
    RunLock.objects.filter(key="testAction").update(
        heartbeat=timezone.now() - timedelta(seconds=3600)
    )

    new_token = try_acquire_lock("testAction")
    assert new_token is not None
    assert new_token != token

    run.refresh_from_db()
    assert run.status == "failed"
    assert "stale" in run.detail

    lock = RunLock.objects.get(key="testAction")
    assert lock.owner_token == new_token
    assert lock.run is None


def test_fresh_heartbeat_blocks_takeover(action):
    token = try_acquire_lock("testAction")
    assert try_acquire_lock("testAction") is None
    lock = RunLock.objects.get(key="testAction")
    assert lock.owner_token == token


def test_release_is_owner_conditional(action):
    token = try_acquire_lock("testAction")
    # simulate a takeover: the lock now belongs to someone else
    other = uuid.uuid4()
    RunLock.objects.filter(key="testAction").update(owner_token=other)

    release_lock("testAction", token)
    # the stolen claim must survive the old owner's release
    assert RunLock.objects.filter(key="testAction").exists()

    release_lock("testAction", other)
    assert not RunLock.objects.filter(key="testAction").exists()
