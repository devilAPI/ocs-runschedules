"""Serializers for the runschedules extension."""

from rest_framework import serializers

from .models import RunRequest


class RunRequestSerializer(serializers.ModelSerializer):
    """List representation: no output tail (bounded responses)."""

    requested_by_name = serializers.SerializerMethodField()
    duration_seconds = serializers.SerializerMethodField()

    class Meta:
        model = RunRequest
        fields = [
            "id",
            "action_name",
            "requested_by_name",
            "status",
            "created_at",
            "started_at",
            "finished_at",
            "duration_seconds",
            "exit_code",
            "detail",
            "postpone_schedule",
        ]

    def get_requested_by_name(self, obj):
        user = obj.requested_by
        if user is None:
            return None
        return getattr(user, "username", None) or str(user)

    def get_duration_seconds(self, obj):
        return obj.duration_seconds()


class RunRequestDetailSerializer(RunRequestSerializer):
    """Detail representation: includes the captured output tail."""

    class Meta(RunRequestSerializer.Meta):
        fields = RunRequestSerializer.Meta.fields + ["output_tail"]
