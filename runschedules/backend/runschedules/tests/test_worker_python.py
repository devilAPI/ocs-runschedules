"""Tests for worker interpreter resolution (worker_python).

Regression context: under Apache/mod_wsgi the web process's
sys.executable is the server binary (e.g. /usr/sbin/apache2), not the
project's python. Spawning [apache2, manage.py, runschedules_worker, ...]
dies at exec with zero output, so every manual run failed with
"worker did not start within 60s; no worker log output" or was later
reaped by the hourly cleanup as "worker lost (stale lock cleaned up)".
worker_python() must therefore never return a non-python binary silently.
"""

from unittest import mock

from django.test import override_settings

from extensions.runschedules import runner


def test_configured_setting_wins(db):
    with override_settings(RUNSCHEDULES_WORKER_PYTHON="/opt/venv/bin/python"):
        assert runner.worker_python() == "/opt/venv/bin/python"


def test_sys_executable_used_when_it_is_python(db):
    with mock.patch.object(runner.sys, "executable", "/opt/venv/bin/python3"):
        assert runner.worker_python() == "/opt/venv/bin/python3"


def test_non_python_executable_falls_back_to_path(db):
    # mod_wsgi: sys.executable is the apache binary
    with mock.patch.object(runner.sys, "executable", "/usr/sbin/apache2"), \
         mock.patch.object(runner.shutil, "which", lambda name: f"/usr/bin/{name}"):
        assert runner.worker_python() == "/usr/bin/python3"


def test_non_python_executable_prefers_python3_over_python(db):
    calls = []

    def which(name):
        calls.append(name)
        return f"/usr/bin/{name}"

    with mock.patch.object(runner.sys, "executable", "/usr/sbin/httpd"), \
         mock.patch.object(runner.shutil, "which", which):
        assert runner.worker_python() == "/usr/bin/python3"
        assert calls[0] == "python3"


def test_non_python_executable_without_path_fallback_returns_original(db):
    with mock.patch.object(runner.sys, "executable", "/usr/sbin/apache2"), \
         mock.patch.object(runner.shutil, "which", lambda name: None):
        assert runner.worker_python() == "/usr/sbin/apache2"


def test_spawn_worker_uses_resolved_interpreter(db, tmp_path):
    run_id = 42
    with override_settings(RUNSCHEDULES_WORKER_LOG_DIR=str(tmp_path)), \
         mock.patch.object(runner.sys, "executable", "/usr/sbin/apache2"), \
         mock.patch.object(runner.shutil, "which", lambda name: "/usr/bin/python3"), \
         mock.patch.object(runner.subprocess, "Popen") as popen:
        popen.return_value.pid = 1234
        runner.spawn_worker(run_id)
        argv = popen.call_args[0][0]
        assert argv[0] == "/usr/bin/python3"
        assert argv[1].endswith("manage.py")
        assert argv[2:] == ["runschedules_worker", "42"]
        # the spawn header records the interpreter that was actually used
        header = (tmp_path / f"runschedules-worker-{run_id}.log").read_text()
        assert "interpreter=/usr/bin/python3" in header
