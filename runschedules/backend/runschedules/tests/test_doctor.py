"""Tests for the runschedules_doctor management command.

The doctor is the single command an operator pastes back when manual runs
fail on their server: it prints the resolved worker interpreter, log dir
writability, DB connectivity, lock/heartbeat settings, the installed
registry version, and a subprocess self-test of the interpreter.
"""

from io import StringIO

import pytest
from django.core.management import call_command
from django.test import override_settings

from extensions.runschedules import runner


def _run(**kwargs):
    out = StringIO()
    call_command("runschedules_doctor", stdout=out, **kwargs)
    return out.getvalue()


def test_doctor_reports_environment(db, tmp_path):
    with override_settings(RUNSCHEDULES_WORKER_LOG_DIR=str(tmp_path)):
        text = _run()
    assert "sys.executable" in text
    assert "worker python" in text
    assert "log dir" in text
    assert "writable" in text
    assert "db connectivity" in text
    assert "heartbeat" in text
    assert "self-test" in text


def test_doctor_self_test_passes_with_real_python(db):
    text = _run()
    assert "self-test: ok" in text


def test_doctor_fails_when_interpreter_is_broken(db):
    with override_settings(RUNSCHEDULES_WORKER_PYTHON="/bin/false"):
        with pytest.raises(Exception, match="failed"):
            _run()


def test_doctor_reports_unwritable_log_dir(db, tmp_path):
    # a log dir whose PARENT is a regular file cannot be created, even by
    # root (a chmod-based test passes as root, which ignores mode bits)
    blocker = tmp_path / "blocker"
    blocker.write_text("regular file")
    log_dir = blocker / "logs"
    out = StringIO()
    with override_settings(RUNSCHEDULES_WORKER_LOG_DIR=str(log_dir)):
        # unwritable log dir is fatal (spawn writes the worker log
        # there), so the command reports and exits non-zero
        with pytest.raises(Exception, match="log dir not writable"):
            call_command("runschedules_doctor", stdout=out)
    assert "not writable" in out.getvalue()


def test_doctor_reports_missing_manage_py(db, tmp_path, settings):
    settings.BASE_DIR = str(tmp_path)
    with pytest.raises(Exception, match="manage.py missing"):
        _run()
    # BASE_DIR being a plain string (as in core settings) must not crash
