"""AppConfig for the runschedules extension."""

import logging

from django.apps import AppConfig

logger = logging.getLogger("extensions.runschedules")


class RunschedulesConfig(AppConfig):
    default_auto_field = "django.db.models.BigAutoField"
    name = "extensions.runschedules"
    verbose_name = "RunSchedules"

    def ready(self):
        # Nothing to register: the extension drives the core `automation`
        # management command as a subprocess and never injects task classes
        # into the core namespace.
        pass
