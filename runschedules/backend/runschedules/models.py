"""Models for the runschedules extension.

Two tables, both extension-owned (``runschedules_`` prefix):

- ``RunRequest`` — the audit trail of every manual run: who asked, when,
  what the outcome was, and a bounded tail of the captured output.
- ``RunLock`` — the mutual-exclusion claim per action name, using an
  owner token + heartbeat. Core ``Scheduler.last_execution`` is never
  used as a mutex: it is a scheduling hint written by the core command,
  not a lock, and two core ``automation`` processes can run the same
  task concurrently without it changing.
"""

import uuid

from django.conf import settings
from django.db import models


class RunRequest(models.Model):
    """One manual trigger of an automated action."""

    STATUS_CHOICES = (
        ("pending", "pending"),
        ("running", "running"),
        ("done", "done"),
        ("failed", "failed"),
        ("skipped", "skipped"),
    )

    action_name = models.CharField(max_length=100, db_index=True)
    requested_by = models.ForeignKey(
        settings.AUTH_USER_MODEL,
        null=True,
        blank=True,
        on_delete=models.SET_NULL,
        related_name="+",
    )
    status = models.CharField(
        max_length=16, choices=STATUS_CHOICES, default="pending", db_index=True
    )
    created_at = models.DateTimeField(auto_now_add=True)
    started_at = models.DateTimeField(null=True, blank=True)
    finished_at = models.DateTimeField(null=True, blank=True)
    exit_code = models.IntegerField(null=True, blank=True)
    # Bounded tail (last N bytes) of the captured stdout/stderr of the run.
    output_tail = models.TextField(blank=True, default="")
    # Short human-readable summary (error, skip reason, lost lock ...).
    detail = models.CharField(max_length=255, blank=True, default="")
    # Owner token of the RunLock held for this run (None after release).
    lock_token = models.UUIDField(null=True, blank=True, default=None)
    # Whether the run may update core Scheduler.last_execution (postponing
    # the next scheduled run). Default False: the worker restores the
    # previous last_execution after the run so the regular schedule is
    # preserved. Core always sets last_execution on a successful forced
    # run, so "off" means an explicit restore, not the absence of a write.
    postpone_schedule = models.BooleanField(default=False)

    class Meta:
        ordering = ["-created_at"]

    def duration_seconds(self):
        if self.started_at and self.finished_at:
            return round(
                (self.finished_at - self.started_at).total_seconds(), 3
            )
        return None


class RunLock(models.Model):
    """Owner-token + heartbeat claim for one action name."""

    key = models.CharField(max_length=100, unique=True)
    owner_token = models.UUIDField(default=uuid.uuid4)
    heartbeat = models.DateTimeField()
    run = models.ForeignKey(
        RunRequest,
        null=True,
        blank=True,
        on_delete=models.SET_NULL,
        related_name="+",
    )

    class Meta:
        ordering = ["key"]
