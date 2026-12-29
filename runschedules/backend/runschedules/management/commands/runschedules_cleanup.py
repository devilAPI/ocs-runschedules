"""Cleanup command: stale locks, lost runs, optional history pruning.

Usage:
  manage.py runschedules_cleanup                 # release stale locks
  manage.py runschedules_cleanup --dry-run       # report only
  manage.py runschedules_cleanup --prune-days 90 # also delete old runs

A crashed worker leaves its lock behind; the heartbeat goes stale after
RUNSCHEDULES_LOCK_STALE_SECONDS (default 300). This command releases such
locks and marks the associated runs failed so the audit trail never shows
a forever-running row. Schedule it from cron (e.g. */5 * * * *).
"""

from datetime import timedelta

from django.core.management.base import BaseCommand
from django.utils import timezone

from ...models import RunLock, RunRequest
from ...runner import lock_stale_delta, release_lock


class Command(BaseCommand):
    help = "Release stale runschedules locks and optionally prune old runs"

    def add_arguments(self, parser):
        parser.add_argument(
            "--dry-run",
            action="store_true",
            help="Report what would be cleaned, change nothing",
        )
        parser.add_argument(
            "--prune-days",
            type=int,
            default=None,
            help="Delete RunRequest rows older than this many days",
        )

    def handle(self, *args, **options):
        dry_run = options["dry_run"]
        now = timezone.now()
        stale_before = now - lock_stale_delta()

        stale_locks = list(
            RunLock.objects.filter(heartbeat__lt=stale_before).select_related(
                "run"
            )
        )
        for lock in stale_locks:
            run = lock.run
            self.stdout.write(
                f"stale lock: {lock.key} (heartbeat {lock.heartbeat}, "
                f"run {getattr(run, 'id', None)})"
            )
            if dry_run:
                continue
            if run is not None and run.status in ("pending", "running"):
                run.status = "failed"
                run.detail = "worker lost (stale lock cleaned up)"
                run.finished_at = now
                run.lock_token = None
                run.save(
                    update_fields=[
                        "status",
                        "detail",
                        "finished_at",
                        "lock_token",
                    ]
                )
            release_lock(lock.key, lock.owner_token)

        prune_days = options["prune_days"]
        if prune_days is not None:
            if prune_days < 1:
                self.stderr.write("--prune-days must be >= 1")
                return
            cutoff = now - timedelta(days=prune_days)
            qs = RunRequest.objects.filter(created_at__lt=cutoff)
            count = qs.count()
            self.stdout.write(
                f"prune: {count} run(s) older than {prune_days} day(s)"
            )
            if not dry_run and count:
                qs.delete()

        if not stale_locks and prune_days is None:
            self.stdout.write("nothing to clean")
