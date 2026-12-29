from django.urls import path

from .views import (
    ActionsView,
    RunActionView,
    RunDetailView,
    RunsListView,
    SettingsView,
)

# Plain paths only (no router): custom action paths can never be swallowed
# by a router detail route, and the URL table stays obvious.
urlpatterns = [
    path("actions/", ActionsView.as_view(), name="runschedules-actions"),
    path(
        "run/<str:action_name>/",
        RunActionView.as_view(),
        name="runschedules-run",
    ),
    path("runs/", RunsListView.as_view(), name="runschedules-runs"),
    path(
        "runs/<int:run_id>/",
        RunDetailView.as_view(),
        name="runschedules-run-detail",
    ),
    path("settings/", SettingsView.as_view(), name="runschedules-settings"),
]
