# Adds RunRequest.postpone_schedule (default False: preserve the core
# schedule by restoring last_execution after the run).
# Hand-written from models.py; verified with
# `manage.py makemigrations runschedules --check --dry-run`.

from django.db import migrations, models


class Migration(migrations.Migration):

    dependencies = [
        ("runschedules", "0001_initial"),
    ]

    operations = [
        migrations.AddField(
            model_name="runrequest",
            name="postpone_schedule",
            field=models.BooleanField(default=False),
        ),
    ]
