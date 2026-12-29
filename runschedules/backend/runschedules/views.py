"""DRF endpoints for the runschedules extension, mounted at /runschedules/.

- GET  actions/              list core scheduler actions + lock/last-run state
- POST run/<action_name>/    trigger a manual run (permission-gated, locked)
- GET  runs/                 audit history (filters: action, status, user)
- GET  runs/<id>/            one run, with the captured output tail
- GET  settings/             version + runner diagnostics (any authenticated)

Permissions mirror the core convention (DjangoModelPermissions codenames):
reading requires ``runschedules.view_runrequest``, triggering requires
``runschedules.add_runrequest``. Every endpoint enforces this server-side;
the console only hides what the backend would refuse anyway.
"""

import logging

from automation.scheduler.models import Scheduler
from django.conf import settings
from django.db.models import Max
from django.utils import timezone
from rest_framework import permissions, status
from rest_framework.response import Response
from rest_framework.throttling import UserRateThrottle
from rest_framework.views import APIView

from .models import RunLock, RunRequest
from .runner import (
    confirm_required_actions,
    lock_stale_delta,
    max_concurrent,
    reap_dead_worker,
    release_lock,
    spawn_worker,
    try_acquire_lock,
)
from .serializers import RunRequestDetailSerializer, RunRequestSerializer

logger = logging.getLogger("extensions.runschedules")

MAX_PAGE_OFFSET = 1_000_000
RUNS_PAGE_DEFAULT = 50
RUNS_PAGE_MAX = 200


class ViewRunsPermission(permissions.BasePermission):
    message = "Required permission: runschedules.view_runrequest"

    def has_permission(self, request, view):
        user = request.user
        return bool(
            user
            and user.is_authenticated
            and user.has_perm("runschedules.view_runrequest")
        )


class RunActionPermission(permissions.BasePermission):
    message = "Required permission: runschedules.add_runrequest"

    def has_permission(self, request, view):
        user = request.user
        return bool(
            user
            and user.is_authenticated
            and user.has_perm("runschedules.add_runrequest")
        )


def _bounded_page_params(request, default, maximum):
    try:
        limit = int(request.query_params.get("limit", default))
        offset = int(request.query_params.get("offset", 0))
    except (TypeError, ValueError):
        return None, None
    if limit < 1 or limit > maximum or offset < 0 or offset > MAX_PAGE_OFFSET:
        return None, None
    return limit, offset


def _installed_version():
    """Version from the core extension registry ('' when unknown)."""
    try:
        from django.apps import apps

        extension_model = apps.get_model("extension", "Extension")
        row = extension_model.objects.filter(django_app="runschedules").first()
        return str(getattr(row, "version", "") or "") if row else ""
    except Exception:
        logger.debug("runschedules: could not read the registry version")
        return ""


class ActionsView(APIView):
    """All automated actions (core + extension-registered) with run state."""

    permission_classes = [ViewRunsPermission]

    def get(self, request):
        locks = {lock.key: lock for lock in RunLock.objects.all()}
        # Latest run per action via a grouped query: no row cap (a fixed
        # slice would hide older actions' last runs) and no output_tail
        # load (defer keeps the per-request memory bounded).
        latest_ids = list(
            RunRequest.objects.values("action_name")
            .annotate(latest_id=Max("id"))
            .values_list("latest_id", flat=True)
        )
        latest_runs = {
            run.action_name: run
            for run in RunRequest.objects.filter(id__in=latest_ids).defer(
                "output_tail"
            )
        }

        actions = []
        for scheduler in Scheduler.objects.all().order_by("name"):
            lock = locks.get(scheduler.name)
            last_run = latest_runs.get(scheduler.name)
            actions.append(
                {
                    "id": scheduler.id,
                    "name": scheduler.name,
                    "description": scheduler.description,
                    "active": scheduler.active,
                    "recurrence": scheduler.recurrence,
                    "last_execution": scheduler.last_execution,
                    "is_protected": scheduler.is_protected,
                    "locked": bool(
                        lock
                        and lock.heartbeat
                        >= timezone.now() - lock_stale_delta()
                    ),
                    "last_run": (
                        RunRequestSerializer(last_run).data if last_run else None
                    ),
                }
            )
        return Response({"results": actions})


class RunRateThrottle(UserRateThrottle):
    """Bounds how often one user may trigger runs (audit/worker-queue flood).

    Rate is overridable with the RUNSCHEDULES_RUN_THROTTLE setting
    (DRF rate format, e.g. "10/min"); the default still allows ordinary
    operator use while blocking tight loops.
    """

    def __init__(self):
        self.rate = getattr(settings, "RUNSCHEDULES_RUN_THROTTLE", "10/min")
        super().__init__()


class RunActionView(APIView):
    """Trigger an immediate one-time execution of one automated action."""

    permission_classes = [RunActionPermission]
    throttle_classes = [RunRateThrottle]

    def post(self, request, action_name):
        # Strict body shape: a non-object JSON body (e.g. an array) must be
        # a 400, not an AttributeError/500, and "postpone" must be a real
        # boolean — bool("false") is True and would silently invert the
        # schedule-preservation toggle for API clients.
        data = request.data if isinstance(request.data, dict) else None
        if data is None:
            return Response(
                {"detail": "expected a JSON object body"},
                status=status.HTTP_400_BAD_REQUEST,
            )
        postpone = data.get("postpone", False)
        if not isinstance(postpone, bool):
            return Response(
                {"detail": "postpone must be a boolean"},
                status=status.HTTP_400_BAD_REQUEST,
            )

        scheduler = Scheduler.objects.filter(name=action_name).first()
        if scheduler is None:
            return Response(
                {"detail": "unknown action"}, status=status.HTTP_404_NOT_FOUND
            )
        if not scheduler.active:
            # core `automation --force` only runs ACTIVE tasks; mirror that
            # instead of accepting a run that would silently do nothing
            return Response(
                {"detail": "action is inactive; enable it first"},
                status=status.HTTP_400_BAD_REQUEST,
            )

        if action_name in confirm_required_actions():
            confirm = data.get("confirm")
            if confirm != action_name:
                return Response(
                    {
                        "detail": "destructive action: POST with "
                        '"confirm" equal to the action name'
                    },
                    status=status.HTTP_400_BAD_REQUEST,
                )

        # Best-effort cap: this check-then-act can be exceeded by one when
        # two requests for DIFFERENT actions race; the per-action lock is
        # the hard guarantee, the cap is a flood guard.
        active_runs = RunRequest.objects.filter(
            status__in=("pending", "running")
        ).count()
        if active_runs >= max_concurrent():
            return Response(
                {"detail": "global concurrency cap reached"},
                status=status.HTTP_429_TOO_MANY_REQUESTS,
            )

        token = try_acquire_lock(action_name)
        if token is None:
            return Response(
                {"detail": "action is already running"},
                status=status.HTTP_409_CONFLICT,
            )

        run = RunRequest.objects.create(
            action_name=action_name,
            requested_by=request.user if request.user.is_authenticated else None,
            status="pending",
            lock_token=token,
            # default off: the worker restores last_execution afterwards so
            # the regular schedule is preserved unless the operator opted in
            postpone_schedule=postpone,
        )
        RunLock.objects.filter(key=action_name, owner_token=token).update(run=run)

        try:
            spawn_worker(run.id)
        except Exception as e:
            logger.exception("runschedules: could not spawn worker")
            release_lock(action_name, token)
            run.status = "failed"
            run.detail = f"could not start worker: {e}"[:255]
            run.finished_at = timezone.now()
            run.lock_token = None
            run.save(
                update_fields=["status", "detail", "finished_at", "lock_token"]
            )
            return Response(
                {"detail": "could not start worker"},
                status=status.HTTP_500_INTERNAL_SERVER_ERROR,
            )

        return Response(
            RunRequestSerializer(run).data, status=status.HTTP_202_ACCEPTED
        )


class RunsListView(APIView):
    """Audit history of manual runs, filtered and bounded."""

    permission_classes = [ViewRunsPermission]

    def get(self, request):
        limit, offset = _bounded_page_params(
            request, RUNS_PAGE_DEFAULT, RUNS_PAGE_MAX
        )
        if limit is None:
            return Response(
                {"detail": "invalid limit/offset"},
                status=status.HTTP_400_BAD_REQUEST,
            )

        qs = RunRequest.objects.all()
        action = request.query_params.get("action")
        if action:
            qs = qs.filter(action_name=action)
        run_status = request.query_params.get("status")
        if run_status:
            qs = qs.filter(status=run_status)
        user = request.query_params.get("user")
        if user:
            qs = qs.filter(requested_by__username=user)

        total = qs.count()
        rows = list(qs[offset : offset + limit])
        # Fail fast on dead workers so the audit list never shows a
        # forever-pending row (bounded to the page being returned).
        for run in rows:
            if run.status in ("pending", "running"):
                reap_dead_worker(run)
        return Response(
            {
                "count": total,
                "limit": limit,
                "offset": offset,
                "results": RunRequestSerializer(rows, many=True).data,
            }
        )


class RunDetailView(APIView):
    """One run, including the captured output tail."""

    permission_classes = [ViewRunsPermission]

    def get(self, request, run_id):
        run = RunRequest.objects.filter(pk=run_id).first()
        if run is None:
            return Response(
                {"detail": "not found"}, status=status.HTTP_404_NOT_FOUND
            )
        # The console polls this endpoint every few seconds: reaping here
        # surfaces a dead worker within one boot/lost timeout instead of
        # waiting for the hourly cleanup command.
        reap_dead_worker(run)
        return Response(RunRequestDetailSerializer(run).data)


class SettingsView(APIView):
    """Version + runner diagnostics for the Version & updates card.

    Readable by any authenticated user: it exposes the extension version
    and runner knobs, never inventory or asset data.
    """

    permission_classes = [permissions.IsAuthenticated]

    def get(self, request):
        from .runner import heartbeat_seconds, output_tail_bytes

        return Response(
            {
                "installed_version": _installed_version(),
                "runner": {
                    "max_concurrent": max_concurrent(),
                    "lock_stale_seconds": int(
                        lock_stale_delta().total_seconds()
                    ),
                    "heartbeat_seconds": heartbeat_seconds(),
                    "output_tail_bytes": output_tail_bytes(),
                    "confirm_actions": sorted(confirm_required_actions()),
                },
            }
        )
