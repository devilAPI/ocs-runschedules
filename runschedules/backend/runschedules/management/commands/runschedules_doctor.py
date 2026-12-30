"""Diagnostic command: verify everything the worker spawn depends on.

Usage: manage.py runschedules_doctor

One pasteable report for the "every manual run fails on my server" case.
Checks, in order: the resolved worker interpreter (the mod_wsgi failure
mode is sys.executable being the apache binary), manage.py, the log dir,
DB connectivity, lock/heartbeat settings, the installed registry
version, and a subprocess self-test of the interpreter itself. Any failed
check raises CommandError so a cron/script wrapper sees a non-zero exit.
"""

import json
import subprocess
from pathlib import Path

from django.conf import settings
from django.core.management.base import BaseCommand, CommandError
from django.db import connection

from ... import runner


class Command(BaseCommand):
    help = (
        "Verify the runschedules worker environment: interpreter, log dir,"
        " DB, settings, registry version, and an interpreter self-test"
    )

    def handle(self, *args, **options):
        failures = []

        exe = runner.sys.executable
        self.stdout.write(f"sys.executable: {exe}")
        resolved = runner.worker_python()
        if resolved != exe:
            self.stdout.write(
                f"worker python: {resolved} (sys.executable is NOT a python"
                " binary - typical for Apache/mod_wsgi; set"
                " RUNSCHEDULES_WORKER_PYTHON in Django settings if this is"
                " not the right one)"
            )
        else:
            self.stdout.write(f"worker python: {resolved}")

        base_dir = getattr(settings, "BASE_DIR", None)
        self.stdout.write(f"BASE_DIR: {base_dir}")
        manage_py = Path(base_dir) / "manage.py" if base_dir else None
        if manage_py is not None and manage_py.exists():
            self.stdout.write(f"manage.py: {manage_py} exists")
        else:
            self.stdout.write(f"manage.py: {manage_py} MISSING")
            failures.append("manage.py missing")

        log_dir = runner.worker_log_dir()
        try:
            log_dir.mkdir(parents=True, exist_ok=True)
            probe = log_dir / ".doctor-probe"
            probe.write_text("ok")
            probe.unlink()
            self.stdout.write(f"log dir: {log_dir} (exists, writable)")
        except OSError as e:
            self.stdout.write(f"log dir: {log_dir} (not writable: {e})")
            failures.append("log dir not writable")

        try:
            with connection.cursor() as cursor:
                cursor.execute("SELECT 1")
                cursor.fetchone()
            self.stdout.write("db connectivity: ok")
        except Exception as e:
            self.stdout.write(f"db connectivity: FAILED ({e})")
            failures.append("db connectivity failed")

        self.stdout.write(
            "lock settings: heartbeat={h}s stale_after={s}s boot_timeout={b}s"
            " max_concurrent={m}".format(
                h=runner.heartbeat_seconds(),
                s=runner.lock_stale_delta().seconds,
                b=runner.worker_boot_timeout_seconds(),
                m=runner.max_concurrent(),
            )
        )

        try:
            version = None
            with open(
                runner.Path(runner.__file__).parent / "extension.json"
            ) as f:
                version = json.load(f).get("version")
            self.stdout.write(f"extension version (code): {version}")
        except OSError:
            self.stdout.write("extension version (code): unreadable")

        try:
            from extension.models import Extension

            row = Extension.objects.filter(django_app="runschedules").first()
            self.stdout.write(
                f"registry version: {row.version if row else 'not registered'}"
            )
        except Exception as e:
            self.stdout.write(f"registry version: unavailable ({e})")

        # Self-test: the exact process shape spawn_worker uses, minus the
        # real run: interpreter -> python, then check it can execute.
        try:
            proc = subprocess.run(
                [resolved, "-c", "import sys; print(sys.version.split()[0])"],
                capture_output=True,
                text=True,
                timeout=30,
            )
        except OSError as e:
            proc = None
            self.stdout.write(f"self-test: FAILED (could not run {resolved}: {e})")
            failures.append("interpreter self-test failed")
        if proc is not None:
            if proc.returncode == 0:
                self.stdout.write(
                    f"self-test: ok ({resolved}, python {proc.stdout.strip()})"
                )
            else:
                self.stdout.write(
                    "self-test: FAILED ({} rc={} {})".format(
                        resolved,
                        proc.returncode,
                        (proc.stdout + proc.stderr).strip()[:200],
                    )
                )
                failures.append("interpreter self-test failed")

        if failures:
            raise CommandError(
                f"{len(failures)} check(s) failed: " + "; ".join(failures)
            )
        self.stdout.write("all checks passed")
