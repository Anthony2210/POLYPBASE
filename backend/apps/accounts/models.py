import uuid

from django.conf import settings
from django.core.exceptions import ValidationError
from django.db import models
from django.utils import timezone
from django.utils.translation import gettext_lazy as _


class InterfaceLanguage(models.TextChoices):
    """Interface languages; also the languages offered for invitation emails."""

    FRENCH = "fr", "Français"
    ENGLISH = "en", _("Anglais")
    JAPANESE = "ja", "日本語"


# COMPAT: invitation emails were English-only before the inviter could choose.
INVITATION_DEFAULT_EMAIL_LANGUAGE = InterfaceLanguage.ENGLISH


class OrganizationMembership(models.Model):
    class Role(models.TextChoices):
        ADMIN = "admin", _("Administrateur")
        LAB_TECHNICIAN = "lab_technician", _("Technicien laboratoire")
        VIEWER = "viewer", _("Lecture seule")

    user = models.ForeignKey(settings.AUTH_USER_MODEL, on_delete=models.CASCADE)
    organization = models.ForeignKey(
        "organizations.Organization",
        on_delete=models.CASCADE,
        related_name="memberships",
    )
    role = models.CharField(max_length=30, choices=Role.choices, default=Role.VIEWER)
    is_responsable = models.BooleanField(default=False)
    is_active = models.BooleanField(default=True)
    # Product display only: a hidden membership stays fully real for permissions
    # and last-Admin/Responsable safety checks. Set by a controlled command.
    is_hidden_from_team = models.BooleanField(default=False)
    starts_on = models.DateField(default=timezone.localdate)
    ends_on = models.DateField(null=True, blank=True)

    class Meta:
        constraints = [
            models.UniqueConstraint(
                fields=["user", "organization"],
                name="unique_user_organization_membership",
            ),
            models.CheckConstraint(
                condition=(models.Q(is_responsable=False) | models.Q(role="admin")),
                name="responsable_requires_admin_role",
            ),
        ]

    def clean(self):
        super().clean()
        if self.is_responsable and self.role != self.Role.ADMIN:
            raise ValidationError(
                {
                    "is_responsable": "An institution Responsable must have the admin role."
                }
            )

    def __str__(self):
        return f"{self.user} - {self.organization} - {self.role}"


class AccountInvitation(models.Model):
    """Real issue state of the password-setup invitation of one membership.

    No secret is stored: the link is derived from this state and the user. A
    membership with an unusable password and no row (or no issue time) is a
    legacy invitation whose send time was never recorded, so it counts as expired.
    """

    membership = models.OneToOneField(
        OrganizationMembership,
        on_delete=models.CASCADE,
        related_name="invitation",
    )
    # Bumped by every issue so earlier links stop matching.
    generation = models.PositiveIntegerField(default=0)
    issued_at = models.DateTimeField(null=True, blank=True)
    expires_at = models.DateTimeField(null=True, blank=True)
    # Chosen by the inviter for this invitation's emails; never the invitee's
    # interface preference. db_default keeps existing rows and older workers'
    # INSERTs on English.
    email_language = models.CharField(
        max_length=5,
        choices=InterfaceLanguage.choices,
        default=INVITATION_DEFAULT_EMAIL_LANGUAGE,
        db_default=INVITATION_DEFAULT_EMAIL_LANGUAGE,
    )
    updated_at = models.DateTimeField(auto_now=True)

    class Meta:
        constraints = [
            models.CheckConstraint(
                condition=(
                    models.Q(issued_at__isnull=True, expires_at__isnull=True)
                    | models.Q(issued_at__isnull=False, expires_at__isnull=False)
                ),
                name="account_invitation_issue_times_together",
            ),
        ]

    def __str__(self):
        return f"Invitation for membership {self.membership_id}"


class UserProfilePhoto(models.Model):
    """Optional profile photo; shown to colleagues only when opted in."""

    user = models.OneToOneField(
        settings.AUTH_USER_MODEL,
        on_delete=models.CASCADE,
        primary_key=True,
        related_name="+",
    )
    version = models.UUIDField(default=uuid.uuid4, editable=False)
    jpeg = models.BinaryField(max_length=100_000)
    # Existing rows stay private until the owner chooses to show them;
    # db_default keeps older workers' INSERTs valid between migrate and deploy.
    visible_to_colleagues = models.BooleanField(default=False, db_default=False)


class UserPreference(models.Model):
    InterfaceLanguage = InterfaceLanguage

    class OverviewGrouping(models.TextChoices):
        WEEKDAY = "weekday", "Weekday"
        LOCATION = "location", "Location"
        SPECIES = "species", "Species"
        NONE = "none", "None"

    class LocationsGrouping(models.TextChoices):
        BLOCK = "block", "Block"
        TEMPERATURE = "temperature", "Temperature"

    class BoxSearchFilter(models.TextChoices):
        ACTIVE = "active", "Active"
        INACTIVE = "inactive", "Inactive"
        ALL = "all", "All"

    user = models.OneToOneField(
        settings.AUTH_USER_MODEL,
        on_delete=models.CASCADE,
        related_name="preference",
    )
    interface_language = models.CharField(
        max_length=5,
        choices=InterfaceLanguage.choices,
        default=InterfaceLanguage.FRENCH,
    )
    # db_default keeps older workers' INSERTs valid between migrate and deploy.
    overview_grouping = models.CharField(
        max_length=16,
        choices=OverviewGrouping.choices,
        default=OverviewGrouping.WEEKDAY,
        db_default=OverviewGrouping.WEEKDAY,
    )
    locations_grouping = models.CharField(
        max_length=16,
        choices=LocationsGrouping.choices,
        default=LocationsGrouping.TEMPERATURE,
        db_default=LocationsGrouping.TEMPERATURE,
    )
    box_search_filter_desktop = models.CharField(
        max_length=16,
        choices=BoxSearchFilter.choices,
        default=BoxSearchFilter.ACTIVE,
        db_default=BoxSearchFilter.ACTIVE,
    )
    box_search_filter_tablet = models.CharField(
        max_length=16,
        choices=BoxSearchFilter.choices,
        default=BoxSearchFilter.ACTIVE,
        db_default=BoxSearchFilter.ACTIVE,
    )
    box_search_filter_phone = models.CharField(
        max_length=16,
        choices=BoxSearchFilter.choices,
        default=BoxSearchFilter.ACTIVE,
        db_default=BoxSearchFilter.ACTIVE,
    )
    default_organization = models.ForeignKey(
        "organizations.Organization",
        on_delete=models.SET_NULL,
        null=True,
        blank=True,
        related_name="default_for_preferences",
    )
    updated_at = models.DateTimeField(auto_now=True)

    def __str__(self):
        return f"{self.user} preferences"


class AccountSession(models.Model):
    """Display metadata for a server-side session, not an authentication credential."""

    id = models.UUIDField(primary_key=True, default=uuid.uuid4, editable=False)
    user = models.ForeignKey(settings.AUTH_USER_MODEL, on_delete=models.CASCADE)
    # Older workers can still delete sessions during a rolling deploy or rollback.
    session = models.OneToOneField(
        "sessions.Session", on_delete=models.CASCADE, db_constraint=False
    )
    device = models.CharField(max_length=8)
    browser = models.CharField(max_length=16, null=True)
    os = models.CharField(max_length=16, null=True)
    signed_in_at = models.DateTimeField(null=True)
    last_activity_at = models.DateTimeField()


class AccountSessionInventory(models.Model):
    """One-time marker for importing live sessions predating metadata tracking."""

    user = models.OneToOneField(settings.AUTH_USER_MODEL, on_delete=models.CASCADE)
    legacy_sessions_scanned_at = models.DateTimeField(null=True, blank=True)


class AuthenticationThrottle(models.Model):
    """Shared authentication counters used by every application worker."""

    scope = models.CharField(max_length=40)
    key_hash = models.CharField(max_length=64)
    event_count = models.PositiveIntegerField(default=0)
    # Consecutive blocks on this key; drives the escalating block duration.
    # db_default keeps old workers' INSERTs valid between migrate and deploy.
    block_count = models.PositiveIntegerField(default=0, db_default=0)
    # In-flight admission reservations; only committed failures count as
    # events. Same db_default rule: old workers' INSERTs omit this column.
    reserved_count = models.PositiveIntegerField(default=0, db_default=0)
    window_started_at = models.DateTimeField()
    blocked_until = models.DateTimeField(null=True, blank=True)
    updated_at = models.DateTimeField(auto_now=True)

    class Meta:
        constraints = [
            models.UniqueConstraint(
                fields=["scope", "key_hash"],
                name="unique_authentication_throttle_key",
            )
        ]
        indexes = [
            models.Index(fields=["updated_at"], name="accounts_auth_updated_idx"),
        ]

    def __str__(self):
        return f"{self.scope}:{self.key_hash[:10]}"
