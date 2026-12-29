"""One-time setup: create the runschedulesCleanup Scheduler row.

Idempotent and non-destructive: an existing row (including an
administrator's active/recurrence changes) is never modified; the row is
created only when missing. Mirrors the winupdate_setup convention.

Usage: manage.py runschedules_setup
"""

from automation.scheduler.models import Scheduler
from django.core.management.base import BaseCommand

from ...tasks import SCHEDULER_DESCRIPTION, SCHEDULER_NAME


class Command(BaseCommand):
    help = "Create the runschedulesCleanup scheduler row if missing"

    def handle(self, *args, **options):
        row, created = Scheduler.objects.get_or_create(
            name=SCHEDULER_NAME,
            defaults={
                "description": SCHEDULER_DESCRIPTION,
                "active": True,
                "recurrence": "hourly",
            },
        )
        if created:
            self.stdout.write(f"created scheduler row: {SCHEDULER_NAME}")
        else:
            self.stdout.write(
                f"scheduler row {SCHEDULER_NAME} already exists (left unchanged)"
            )
