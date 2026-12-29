"""Worker command: execute one RunRequest (spawned detached by the API).

Usage: manage.py runschedules_worker <run_id>

The web process spawns this as a detached subprocess so a run survives a
runserver autoreload and holds no web worker thread. All logic lives in
runner.execute_run so it can be unit-tested in-process.
"""

from django.core.management.base import BaseCommand, CommandError

from ...runner import execute_run


class Command(BaseCommand):
    help = "Execute one pending runschedules RunRequest (internal worker)"

    def add_arguments(self, parser):
        parser.add_argument("run_id", type=int)

    def handle(self, *args, **options):
        run_id = options["run_id"]
        if run_id <= 0:
            raise CommandError("run_id must be a positive integer")
        execute_run(run_id)
