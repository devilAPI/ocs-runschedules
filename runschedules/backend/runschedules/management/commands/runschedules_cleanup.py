"""Cleanup command: stale locks, lost runs, optional history pruning.

Usage:
  manage.py runschedules_cleanup                 # release stale locks
  manage.py runschedules_cleanup --dry-run       # report only
  manage.py runschedules_cleanup --prune-days 90 # also delete old runs

A crashed worker leaves its lock behind; the heartbeat goes stale after
RUNSCHEDULES_LOCK_STALE_SECONDS (default 300). This command releases such
locks and marks the associated runs failed so the audit trail never shows
a forever-running row. The same logic is available as the
runschedulesCleanup automation task (core-scheduled); schedule either from
cron (e.g. */5 * * * *) or through the core scheduler.
"""

from datetime import timedelta

from django.core.management.base import BaseCommand
from django.utils import timezone

from ...models import RunRequest
from ...runner import cleanup_stale_locks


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

        cleaned = cleanup_stale_locks(now=now, dry_run=dry_run)
        for entry in cleaned:
            self.stdout.write(
                f"stale lock: {entry['key']} (heartbeat {entry['heartbeat']}, "
                f"run {entry['run_id']})"
            )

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

        if not cleaned and prune_days is None:
            self.stdout.write("nothing to clean")
