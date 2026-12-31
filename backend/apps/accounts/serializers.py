from rest_framework import serializers

from apps.organizations.serializers import OrganizationSummarySerializer

from .models import InterfaceLanguage, OrganizationMembership, UserPreference


def available_interface_languages():
    """Return the languages exposed in account settings."""
    return [
        {"code": code, "label": str(label)}
        for code, label in UserPreference.InterfaceLanguage.choices
    ]


class InvitationEmailLanguageSerializer(serializers.Serializer):
    """Optional invitation email language; absent or null means not chosen."""

    email_language = serializers.ChoiceField(
        choices=InterfaceLanguage.choices,
        required=False,
        allow_null=True,
    )


def validated_invitation_email_language(data):
    """Return the chosen invitation email language, or None when none was sent.

    Raises a 400 ValidationError for a value outside the interface languages.
    """
    serializer = InvitationEmailLanguageSerializer(data=data)
    serializer.is_valid(raise_exception=True)
    return serializer.validated_data.get("email_language")


class UserPreferenceSerializer(serializers.ModelSerializer):
    available_languages = serializers.SerializerMethodField()
    default_organization_id = serializers.IntegerField(
        allow_null=True,
        required=False,
    )

    class Meta:
        model = UserPreference
        fields = [
            "interface_language",
            "overview_grouping",
            "locations_grouping",
            "box_search_filter_desktop",
            "box_search_filter_tablet",
            "box_search_filter_phone",
            "default_organization_id",
            "available_languages",
        ]

    def get_available_languages(self, obj):
        return available_interface_languages()

    def validate_default_organization_id(self, value):
        if value is None:
            return None
        if value <= 0:
            raise serializers.ValidationError(
                "Default institution must be one of your active memberships."
            )
        user = self.instance.user if self.instance is not None else None
        if user is None:
            raise serializers.ValidationError(
                "Default institution must be one of your active memberships."
            )
        has_active_membership = OrganizationMembership.objects.filter(
            user=user,
            organization_id=value,
            is_active=True,
            organization__is_active=True,
        ).exists()
        if not has_active_membership:
            raise serializers.ValidationError(
                "Default institution must be one of your active memberships."
            )
        return value

    def update(self, instance, validated_data):
        update_fields = []
        for field_name, value in validated_data.items():
            setattr(instance, field_name, value)
            if field_name == "default_organization_id":
                update_fields.append("default_organization")
            else:
                update_fields.append(field_name)
        if update_fields:
            update_fields.append("updated_at")
            instance.save(update_fields=update_fields)
        return instance


class UserProfileSerializer(serializers.Serializer):
    id = serializers.IntegerField()
    email = serializers.EmailField(allow_blank=True)
    first_name = serializers.CharField(allow_blank=True)
    last_name = serializers.CharField(allow_blank=True)
    is_superuser = serializers.BooleanField()
    can_create_institutions = serializers.BooleanField(read_only=True)
    password_reset_timeout_seconds = serializers.IntegerField(read_only=True)
    interface_language = serializers.CharField()
    overview_grouping = serializers.CharField()
    locations_grouping = serializers.CharField()
    box_search_filter_desktop = serializers.CharField()
    box_search_filter_tablet = serializers.CharField()
    box_search_filter_phone = serializers.CharField()
    default_organization_id = serializers.IntegerField(allow_null=True)
    organizations = OrganizationSummarySerializer(many=True)
    admin_organization_ids = serializers.ListField(
        child=serializers.IntegerField(), read_only=True
    )
    active_organization = OrganizationSummarySerializer(allow_null=True)
    memberships = serializers.ListField()
    available_languages = serializers.ListField()
