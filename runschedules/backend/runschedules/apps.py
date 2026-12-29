"""AppConfig for the runschedules extension."""

import logging

from django.apps import AppConfig

logger = logging.getLogger("extensions.runschedules")


class RunschedulesConfig(AppConfig):
    default_auto_field = "django.db.models.BigAutoField"
    name = "extensions.runschedules"
    verbose_name = "RunSchedules"

    def ready(self):
        # Runtime-only registration of the runschedulesCleanup automation
        # task in the core automation.tasks namespace (no core file edits).
        # Defensive: a core without the automation app must not prevent the
        # extension from loading; the failure is logged loudly instead.
        try:
            from .tasks import register_task

            register_task()
        except Exception:
            logger.exception("runschedules: could not register the automation task")
