import uuid
from decimal import Decimal
from zoneinfo import ZoneInfo, ZoneInfoNotFoundError

from django.core.exceptions import ValidationError
from django.db import models, router, transaction
from django.utils.translation import gettext_lazy as _

DEFAULT_TEMPERATURE_WATCH_THRESHOLD_C = Decimal("0.5")
DEFAULT_TEMPERATURE_OUT_THRESHOLD_C = Decimal("1.5")
DEFAULT_INSTITUTION_TIME_ZONE = "Europe/Paris"


def validate_institution_time_zone(value):
    try:
        if (
            not isinstance(value, str)
            or len(value) > 64
            or value in {"localtime", "posixrules"}
            or value.startswith(("posix/", "right/"))
        ):
            raise ValueError
        ZoneInfo(value)
    except (TypeError, ValueError, ZoneInfoNotFoundError) as error:
        raise ValidationError(
            _("Enter a valid IANA time zone."), code="invalid_time_zone"
        ) from error


def _time_zone_locked():
    return ValidationError(
        _("The time zone cannot be changed after creation."), code="time_zone_locked"
    )


class OrganizationQuerySet(models.QuerySet):
    def update(self, **kwargs):
        if "time_zone" in kwargs:
            raise _time_zone_locked()
        return super().update(**kwargs)

    def bulk_update(self, objs, fields, batch_size=None):
        if "time_zone" in fields:
            raise _time_zone_locked()
        return super().bulk_update(objs, fields, batch_size=batch_size)

    def bulk_create(self, objs, batch_size=None, *, update_fields=None, **kwargs):
        if update_fields and "time_zone" in update_fields:
            raise _time_zone_locked()
        objs = list(objs)
        for obj in objs:
            validate_institution_time_zone(obj.time_zone)
        return super().bulk_create(
            objs, batch_size=batch_size, update_fields=update_fields, **kwargs
        )


class Organization(models.Model):
    portable_id = models.UUIDField(default=uuid.uuid4, unique=True, editable=False)
    name = models.CharField(max_length=150, unique=True)
    slug = models.SlugField(max_length=120, unique=True, null=True, blank=True)
    city = models.CharField(max_length=120, blank=True)
    country = models.CharField(max_length=120, blank=True)
    contact_email = models.EmailField(blank=True)
    is_active = models.BooleanField(default=True)
    notes = models.TextField(blank=True)
    time_zone = models.CharField(
        _("Time zone"),
        max_length=64,
        default=DEFAULT_INSTITUTION_TIME_ZONE,
        db_default=DEFAULT_INSTITUTION_TIME_ZONE,
        editable=False,
        validators=[validate_institution_time_zone],
    )

    objects = OrganizationQuerySet.as_manager()

    # Absolute deviation of a location's 4-hour mean from its target, in °C:
    # normal up to the watch threshold (included), "watch" up to the out
    # threshold (included), out of range beyond. Only institution admins edit them.
    # COMPAT: db_default keeps inserts by the code running before deploy valid.
    temperature_watch_threshold_c = models.DecimalField(
        max_digits=3,
        decimal_places=1,
        default=DEFAULT_TEMPERATURE_WATCH_THRESHOLD_C,
        db_default=DEFAULT_TEMPERATURE_WATCH_THRESHOLD_C,
    )
    temperature_out_threshold_c = models.DecimalField(
        max_digits=3,
        decimal_places=1,
        default=DEFAULT_TEMPERATURE_OUT_THRESHOLD_C,
        db_default=DEFAULT_TEMPERATURE_OUT_THRESHOLD_C,
    )

    class Meta:
        constraints = [
            models.CheckConstraint(
                condition=models.Q(temperature_watch_threshold_c__gt=0),
                name="organization_temperature_watch_threshold_positive",
            ),
            models.CheckConstraint(
                condition=models.Q(
                    temperature_out_threshold_c__gt=models.F(
                        "temperature_watch_threshold_c"
                    )
                ),
                name="organization_temperature_thresholds_ordered",
            ),
        ]

    def save(
        self,
        *,
        force_insert=False,
        force_update=False,
        using=None,
        update_fields=None,
        _allow_pending_time_zone_update=False,
    ):
        if update_fields is not None:
            update_fields = frozenset(update_fields)
        if self._state.adding and not force_update and update_fields is None:
            # An explicit primary key must not turn creation into an update.
            force_insert = True
        save_options = {
            "force_insert": force_insert,
            "force_update": force_update,
            "update_fields": update_fields,
        }
        if force_insert:
            validate_institution_time_zone(self.time_zone)
            return super().save(using=using, **save_options)
        if update_fields is not None and "time_zone" not in update_fields:
            return super().save(using=using, **save_options)

        using = using or router.db_for_write(type(self), instance=self)
        with transaction.atomic(using=using):
            stored = (
                Organization.objects.using(using)
                .select_for_update()
                .filter(pk=self.pk)
                .values_list("time_zone", flat=True)
                .first()
            )
            if stored is None:
                # No row could be locked. Never update a row inserted after this lookup.
                if force_update or update_fields is not None:
                    raise Organization.DoesNotExist
                validate_institution_time_zone(self.time_zone)
                save_options["force_insert"] = True
            elif self.time_zone != stored:
                if not _allow_pending_time_zone_update:
                    raise _time_zone_locked()
                # INVARIANT: Time zone may only be corrected while an open
                # Responsable invitation exists, under the locked institution row.
                from apps.accounts.models import InstitutionInvitation

                has_open_invitation = (
                    InstitutionInvitation.objects.using(using)
                    .filter(
                        organization_id=self.pk,
                        accepted_at__isnull=True,
                        cancelled_at__isnull=True,
                    )
                    .exists()
                )
                if not has_open_invitation:
                    raise _time_zone_locked()
                validate_institution_time_zone(self.time_zone)
            return super().save(using=using, **save_options)

    def __str__(self):
        return self.name


class PartnerInstitution(models.Model):
    name = models.CharField(max_length=180, unique=True)
    city = models.CharField(max_length=120, blank=True)
    country = models.CharField(max_length=120, blank=True)
    contact_name = models.CharField(max_length=150, blank=True)
    contact_email = models.EmailField(blank=True)
    notes = models.TextField(blank=True)

    def __str__(self):
        return self.name


class SharingAgreement(models.Model):
    class Status(models.TextChoices):
        DRAFT = "draft", "Draft"
        ACTIVE = "active", "Active"
        PAUSED = "paused", "Paused"
        ENDED = "ended", "Ended"

    owner_organization = models.ForeignKey(
        Organization,
        on_delete=models.CASCADE,
        related_name="outgoing_sharing_agreements",
    )
    partner_organization = models.ForeignKey(
        Organization,
        on_delete=models.CASCADE,
        related_name="incoming_sharing_agreements",
    )
    status = models.CharField(
        max_length=20, choices=Status.choices, default=Status.DRAFT
    )
    can_view_inventory = models.BooleanField(default=True)
    can_view_measurements = models.BooleanField(default=False)
    can_export_data = models.BooleanField(default=False)
    starts_on = models.DateField(null=True, blank=True)
    ends_on = models.DateField(null=True, blank=True)
    notes = models.TextField(blank=True)

    class Meta:
        constraints = [
            models.UniqueConstraint(
                fields=["owner_organization", "partner_organization"],
                name="unique_sharing_agreement_between_organizations",
            ),
            models.CheckConstraint(
                condition=~models.Q(
                    owner_organization=models.F("partner_organization")
                ),
                name="sharing_agreement_uses_two_organizations",
            ),
        ]

    def __str__(self):
        return f"{self.owner_organization} -> {self.partner_organization}"
