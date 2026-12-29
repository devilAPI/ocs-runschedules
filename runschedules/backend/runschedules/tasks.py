"""RunSchedules' own automation task: stale-lock cleanup, core-scheduled.

Registered in the core `automation.tasks` namespace at runtime (the same
mechanism extension tasks such as winupdateIngest use — no core file
edits), so an operator can schedule stale-lock cleanup through the core
scheduler instead of (or in addition to) a cron job:

    Scheduler row "runschedulesCleanup" -> core `automation` command ->
    RunschedulesCleanup.execute() -> runner.cleanup_stale_locks()

`manage.py runschedules_setup` creates the Scheduler row idempotently.
"""

import logging
import sys
import types

from automation.tasks.abstractTask import AbstractTask

from .runner import cleanup_stale_locks

logger = logging.getLogger("extensions.runschedules")

TASK_NAME = "runschedulesCleanup"
TASK_CLASS_NAME = "RunschedulesCleanup"
SCHEDULER_NAME = TASK_NAME
SCHEDULER_DESCRIPTION = (
    "RunSchedules: release stale manual-run locks and mark lost runs failed"
)


class RunschedulesCleanup(AbstractTask):
    def execute(self):
        cleaned = cleanup_stale_locks()
        if cleaned:
            logger.info(
                "runschedules cleanup: released %d stale lock(s): %s",
                len(cleaned),
                ", ".join(c["key"] for c in cleaned),
            )
        else:
            logger.info("runschedules cleanup: no stale locks")


def register_task():
    """Register the core-convention task path at runtime, idempotently."""
    import automation.tasks

    setattr(automation.tasks, TASK_NAME, RunschedulesCleanup)
    module_name = f"automation.tasks.{TASK_NAME}"
    if module_name not in sys.modules:
        module = types.ModuleType(module_name)
        module.__doc__ = "Runtime-registered runschedules automation task module."
        setattr(module, TASK_CLASS_NAME, RunschedulesCleanup)
        sys.modules[module_name] = module
