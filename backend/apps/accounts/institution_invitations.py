"""Domain services for institution creation and Responsable invitations.

Global lock order across every flow touching institution invitations:

    Organization -> OrganizationMembership -> InstitutionInvitation -> User -> InstitutionCreatorPrivilege

Creation inserts a brand-new Organization and InstitutionInvitation after
locking the actor's User and InstitutionCreatorPrivilege. Resend, cancel, and
accept all lock Organization first, so concurrent accepts, resends, and
cancellations serialize cleanly without deadlocks.

Email delivery runs strictly after the database transaction commits so slow
SMTP relays never hold locks and failures are recorded visibly on the
invitation for retry via resend.
"""

from datetime import timedelta
import logging
import re
from unicodedata import category
import uuid

from django.conf import settings
from django.contrib.auth import get_user_model
from django.contrib.auth.password_validation import validate_password
from django.core.exceptions import ValidationError as DjangoValidationError
from django.db import IntegrityError, transaction
from django.db.models import Exists, OuterRef
from django.db.models.deletion import ProtectedError
from rest_framework.exceptions import ValidationError as DRFValidationError

from apps.audit.models import AuditLog
from apps.audit.writer import (
    resolve_person_fact,
    write_institution_invitation_action,
)
from apps.organizations.institution_creation import (
    InstitutionCreationInvalid,
    create_institution,
    validate_institution_creation,
)
from apps.organizations.models import Organization

from . import invitations
from .auth_responses import canonical_email, normalize_email
from .models import (
    INVITATION_DEFAULT_EMAIL_LANGUAGE,
    InstitutionCreatorPrivilege,
    InstitutionInvitation,
    OrganizationMembership,
    UserPreference,
)
from .password_emails import (
    institution_invitation_link,
    send_institution_invitation_email,
)
from .permissions import user_can_create_institutions
from .serializers import validated_invitation_email_language
from .tokens import (
    INSTITUTION_INVITATION_TOKEN_TIMEOUT,
    institution_invitation_token_generator,
    invitation_is_expired,
)

logger = logging.getLogger(__name__)

STATUS_PENDING = "pending"
STATUS_EXPIRED = "expired"
STATUS_ACCEPTED = "accepted"
STATUS_CANCELLED = "cancelled"

# Relations that do not make a newly created pending institution non-empty.
# Every other model referencing Organization blocks cancellation.
_NON_CONTENT_ORG_RELATIONS = frozenset(
    {
        ("accounts", "institutioninvitation", "organization"),
        ("accounts", "userpreference", "default_organization"),
        ("audit", "auditlog", "organization"),
    }
)


class InstitutionInvitationError(Exception):
    """Expected refusal with a stable error code and HTTP status."""

    def __init__(self, code, status, detail, **extra):
        super().__init__(code)
        self.code = code
        self.status = status
        self.detail = detail
        self.extra = extra


def _privilege_required():
    return InstitutionInvitationError(
        "institution_creator_privilege_required",
        403,
        "This account cannot create institutions.",
    )


def _invitation_not_found():
    return InstitutionInvitationError(
        "institution_invitation_not_found",
        404,
        "This institution invitation does not exist.",
    )


def _invitation_unavailable():
    # SECURITY: Uniform refusal for malformed, unknown, superseded, cancelled,
    # and already-used tokens so callers cannot probe invitation states.
    return InstitutionInvitationError(
        "invitation_unavailable",
        404,
        "This invitation is not available.",
    )


def _invitation_expired():
    return InstitutionInvitationError(
        "invitation_expired",
        410,
        "This invitation has expired.",
    )


def _recipient_mismatch():
    return InstitutionInvitationError(
        "invitation_recipient_mismatch",
        403,
        "This invitation was issued for another account.",
    )


def _now():
    return invitations.invitation_now().replace(microsecond=0)


def exclude_pending_institutions(queryset):
    """Filter out institutions whose initial Responsable invitation is still open."""
    open_invitations = InstitutionInvitation.objects.filter(
        organization_id=OuterRef("pk"),
        accepted_at__isnull=True,
        cancelled_at__isnull=True,
    )
    return queryset.filter(~Exists(open_invitations))


def _format_first_name(value):
    name = " ".join(str(value or "").strip().split()).lower()
    return re.sub(
        r"(^|[\s'-])([^\W\d_])",
        lambda match: f"{match.group(1)}{match.group(2).upper()}",
        name,
        flags=re.UNICODE,
    )


def _format_last_name(value):
    return " ".join(str(value or "").strip().split()).upper()


def _validate_required_person_name(raw, *, field, max_length):
    if raw is None or (isinstance(raw, str) and not raw.strip()):
        raise InstitutionInvitationError(
            "invalid_request",
            400,
            "The request is not valid.",
            errors={field: "required"},
        )
    if not isinstance(raw, str):
        raise InstitutionInvitationError(
            "invalid_request",
            400,
            "The request is not valid.",
            errors={field: "invalid"},
        )
    if any(category(char) == "Cc" for char in raw):
        raise InstitutionInvitationError(
            "invalid_request",
            400,
            "The request is not valid.",
            errors={field: "invalid"},
        )
    cleaned = raw.strip()
    if len(cleaned) > max_length:
        raise InstitutionInvitationError(
            "invalid_request",
            400,
            "The request is not valid.",
            errors={field: "too_long"},
        )
    return cleaned


def _validate_email_input(raw):
    email = canonical_email(raw)
    if email is None:
        raise InstitutionInvitationError(
            "invalid_request",
            400,
            "Enter a valid email address.",
            errors={"email": "invalid"},
        )
    return email


def _validate_language_input(data):
    try:
        return validated_invitation_email_language(data)
    except DRFValidationError as error:
        raise InstitutionInvitationError(
            "invalid_request",
            400,
            "Enter a valid invitation email language.",
            errors=error.detail,
        ) from error


def _require_privilege_unlocked(actor):
    if not user_can_create_institutions(actor):
        raise _privilege_required()


def _lock_privileged_actor(actor):
    """Lock the actor's User and InstitutionCreatorPrivilege and recheck authority."""
    if actor is None or not getattr(actor, "is_authenticated", False):
        raise _privilege_required()
    user_model = get_user_model()
    locked_actor = user_model.objects.select_for_update().filter(pk=actor.pk).first()
    if locked_actor is None or not locked_actor.is_active:
        raise _privilege_required()
    privilege = (
        InstitutionCreatorPrivilege.objects.select_for_update()
        .filter(user_id=locked_actor.pk, is_active=True)
        .first()
    )
    if privilege is None:
        raise _privilege_required()
    return locked_actor


def _invitation_state(invitation, now):
    if invitation.accepted_at is not None:
        return STATUS_ACCEPTED
    if invitation.cancelled_at is not None:
        return STATUS_CANCELLED
    if invitation_is_expired(invitation, now):
        return STATUS_EXPIRED
    return STATUS_PENDING


def serialize_holder_invitation(invitation, *, now):
    """Serialize an institution invitation for a privilege holder.

    Never exposes tokens, links, or whether the invited address has an account.
    """
    organization = invitation.organization
    return {
        "id": invitation.pk,
        "status": _invitation_state(invitation, now),
        "invited_email": invitation.invited_email,
        "email_language": invitation.email_language,
        "generation": invitation.generation,
        "issued_at": invitation.issued_at.isoformat(),
        "expires_at": invitation.expires_at.isoformat(),
        "created_at": invitation.created_at.isoformat(),
        "accepted_at": (
            invitation.accepted_at.isoformat() if invitation.accepted_at else None
        ),
        "cancelled_at": (
            invitation.cancelled_at.isoformat() if invitation.cancelled_at else None
        ),
        "delivery": {
            "status": invitation.delivery_status,
            "error_code": invitation.delivery_error_code or None,
            "updated_at": (
                invitation.delivery_updated_at.isoformat()
                if invitation.delivery_updated_at
                else None
            ),
        },
        "institution": (
            None
            if organization is None
            else {
                "id": organization.pk,
                "name": organization.name,
                "city": organization.city,
                "country": organization.country,
                "time_zone": organization.time_zone,
            }
        ),
    }


def deliver_institution_invitation_email(invitation_id, generation):
    """Send one committed invitation email without holding any DB lock, then record outcome.

    Only sends and records for the exact open generation; a concurrent resend,
    cancellation, or acceptance prevents sending or overwriting newer state.
    """
    open_rows = InstitutionInvitation.objects.filter(
        pk=invitation_id,
        generation=generation,
        accepted_at__isnull=True,
        cancelled_at__isnull=True,
        organization__isnull=False,
    )
    invitation = open_rows.select_related("organization").first()
    if invitation is None:
        return None

    organization_id = invitation.organization_id
    link = institution_invitation_link(invitation)
    if not settings.EMAIL_DELIVERY_ENABLED:
        delivery_status = InstitutionInvitation.DeliveryStatus.FAILED
        error_code = "email_delivery_unavailable"
    else:
        try:
            sent_count = send_institution_invitation_email(
                invitation,
                institution_name=invitation.organization.name,
                link=link,
            )
            if sent_count == 1:
                delivery_status = InstitutionInvitation.DeliveryStatus.SENT
                error_code = ""
            else:
                delivery_status = InstitutionInvitation.DeliveryStatus.FAILED
                error_code = "email_send_failed"
        except Exception as exc:  # noqa: BLE001 - SMTP/network outcome recorded visibly
            # SECURITY: Never log email addresses, tokens, or links.
            logger.warning(
                "Institution invitation %s email delivery failed (%s).",
                invitation_id,
                type(exc).__name__,
            )
            delivery_status = InstitutionInvitation.DeliveryStatus.FAILED
            error_code = "email_send_failed"

    try:
        with transaction.atomic():
            # Follow common lock order: Organization before InstitutionInvitation.
            Organization.objects.select_for_update().filter(pk=organization_id).first()
            open_rows.update(
                delivery_status=delivery_status,
                delivery_error_code=error_code,
                delivery_updated_at=_now(),
            )
    except Exception:  # noqa: BLE001 - leave delivery status pending if recording fails
        logger.exception(
            "Institution invitation %s delivery status could not be recorded.",
            invitation_id,
        )
    return delivery_status


def list_pending_institution_invitations(*, actor):
    """Return all open (unaccepted, uncancelled) institution invitations for a holder."""
    _require_privilege_unlocked(actor)
    now = _now()
    rows = (
        InstitutionInvitation.objects.filter(
            accepted_at__isnull=True,
            cancelled_at__isnull=True,
            organization__isnull=False,
        )
        .select_related("organization")
        .order_by("-created_at", "-pk")
    )
    return [serialize_holder_invitation(item, now=now) for item in rows], now


def create_institution_with_invitation(*, actor, data):
    """Create one empty institution and its 7-day Responsable invitation atomically.

    Sends the invitation email after the transaction commits and returns the
    serialized invitation including the delivery outcome. Never checks or
    discloses whether the invited email already belongs to an account.
    """
    _require_privilege_unlocked(actor)
    if not isinstance(data, dict):
        raise InstitutionInvitationError(
            "invalid_request", 400, "The request is not valid."
        )
    email = _validate_email_input(data.get("email"))
    email_language = _validate_language_input(data) or INVITATION_DEFAULT_EMAIL_LANGUAGE
    try:
        validated = validate_institution_creation(
            name=data.get("name"),
            city=data.get("city"),
            country=data.get("country"),
            time_zone=data.get("time_zone"),
            check_duplicate=True,
        )
    except InstitutionCreationInvalid as error:
        raise InstitutionInvitationError(
            "invalid_institution",
            400,
            error.format_messages(),
            errors=error.errors,
        ) from error

    with transaction.atomic():
        locked_actor = _lock_privileged_actor(actor)
        try:
            organization = create_institution(
                name=validated.name,
                city=validated.city,
                country=validated.country,
                time_zone=validated.time_zone,
                actor=locked_actor,
            )
        except InstitutionCreationInvalid as error:
            raise InstitutionInvitationError(
                "invalid_institution",
                400,
                error.format_messages(),
                errors=error.errors,
            ) from error

        now = _now()
        invitation = InstitutionInvitation.objects.create(
            organization=organization,
            invited_email=email,
            email_language=email_language,
            generation=1,
            issued_at=now,
            expires_at=now + timedelta(seconds=INSTITUTION_INVITATION_TOKEN_TIMEOUT),
            delivery_status=InstitutionInvitation.DeliveryStatus.PENDING,
            created_by=locked_actor,
        )
        write_institution_invitation_action(
            "institution_invitation_created",
            organization=organization,
            actor=locked_actor,
            action=AuditLog.Action.CREATION,
            invitation_id=invitation.pk,
            description="Institution manager invitation created",
            metadata={
                "invitation_id": invitation.pk,
                "generation": invitation.generation,
            },
        )

    # Transaction committed and all locks released: send email now.
    deliver_institution_invitation_email(invitation.pk, invitation.generation)
    refreshed = InstitutionInvitation.objects.select_related("organization").get(
        pk=invitation.pk
    )
    now = _now()
    return serialize_holder_invitation(refreshed, now=now), now


def resend_institution_invitation(*, actor, invitation_id, data=None):
    """Bump invitation generation, extend expiry by 7 days, and resend email after commit.

    Invalidates every earlier link for this institution. Also serves as retry
    after a failed email delivery.
    """
    _require_privilege_unlocked(actor)
    payload = {} if data is None else data
    if not isinstance(payload, dict):
        raise InstitutionInvitationError(
            "invalid_request", 400, "The request is not valid."
        )
    email_language = _validate_language_input(payload)

    with transaction.atomic():
        organization_id = (
            InstitutionInvitation.objects.filter(pk=invitation_id)
            .values_list("organization_id", flat=True)
            .first()
        )
        if organization_id is not None:
            Organization.objects.select_for_update().filter(pk=organization_id).first()
        invitation = (
            InstitutionInvitation.objects.select_for_update(of=("self",))
            .select_related("organization")
            .filter(pk=invitation_id)
            .first()
        )
        locked_actor = _lock_privileged_actor(actor)
        if invitation is None:
            raise _invitation_not_found()
        if invitation.accepted_at is not None:
            raise InstitutionInvitationError(
                "invitation_already_accepted",
                409,
                "This institution invitation has already been accepted.",
            )
        if invitation.cancelled_at is not None or invitation.organization is None:
            raise InstitutionInvitationError(
                "invitation_not_pending",
                409,
                "This institution invitation is no longer pending.",
            )

        now = _now()
        invitation.generation += 1
        invitation.issued_at = now
        invitation.expires_at = now + timedelta(
            seconds=INSTITUTION_INVITATION_TOKEN_TIMEOUT
        )
        if email_language is not None:
            invitation.email_language = email_language
        invitation.delivery_status = InstitutionInvitation.DeliveryStatus.PENDING
        invitation.delivery_error_code = ""
        invitation.delivery_updated_at = None
        invitation.save(
            update_fields=[
                "generation",
                "issued_at",
                "expires_at",
                "email_language",
                "delivery_status",
                "delivery_error_code",
                "delivery_updated_at",
                "updated_at",
            ]
        )
        write_institution_invitation_action(
            "institution_invitation_resent",
            organization=invitation.organization,
            actor=locked_actor,
            action=AuditLog.Action.UPDATE,
            invitation_id=invitation.pk,
            description="Institution manager invitation resent",
            metadata={
                "invitation_id": invitation.pk,
                "generation": invitation.generation,
            },
        )
        generation = invitation.generation

    deliver_institution_invitation_email(invitation_id, generation)
    refreshed = InstitutionInvitation.objects.select_related("organization").get(
        pk=invitation_id
    )
    now = _now()
    return serialize_holder_invitation(refreshed, now=now), now


def _institution_has_content(organization):
    """Return True if any domain/operational row references this organization."""
    for rel in Organization._meta.related_objects:
        key = (
            rel.related_model._meta.app_label,
            rel.related_model._meta.model_name,
            rel.field.name,
        )
        if key in _NON_CONTENT_ORG_RELATIONS:
            continue
        if rel.related_model._base_manager.filter(
            **{rel.field.name: organization.pk}
        ).exists():
            return True
    return False


def cancel_institution_invitation(*, actor, invitation_id):
    """Cancel an unaccepted invitation and delete the institution only if still empty.

    Preserves all historical AuditLog rows by detaching them from the deleted
    institution before deletion, then writes the cancellation audit row.
    """
    _require_privilege_unlocked(actor)

    with transaction.atomic():
        organization_id = (
            InstitutionInvitation.objects.filter(pk=invitation_id)
            .values_list("organization_id", flat=True)
            .first()
        )
        organization = None
        if organization_id is not None:
            organization = (
                Organization.objects.select_for_update()
                .filter(pk=organization_id)
                .first()
            )
        invitation = (
            InstitutionInvitation.objects.select_for_update()
            .filter(pk=invitation_id)
            .first()
        )
        locked_actor = _lock_privileged_actor(actor)
        if invitation is None:
            raise _invitation_not_found()
        if invitation.accepted_at is not None:
            raise InstitutionInvitationError(
                "invitation_already_accepted",
                409,
                "An accepted institution cannot be cancelled; deactivate it by command.",
            )
        if invitation.cancelled_at is not None or organization is None:
            raise InstitutionInvitationError(
                "invitation_not_pending",
                409,
                "This institution invitation is no longer pending.",
            )
        if _institution_has_content(organization):
            raise InstitutionInvitationError(
                "institution_not_empty",
                409,
                "Only an empty pending institution can be cancelled.",
            )

        now = _now()
        org_pk = organization.pk
        org_name = organization.name
        invitation.cancelled_at = now
        invitation.cancelled_by = locked_actor
        invitation.organization = None
        invitation.save(
            update_fields=[
                "cancelled_at",
                "cancelled_by",
                "organization",
                "updated_at",
            ]
        )
        # Preserve every audit entry created for this institution (and prevent
        # AuditJournalProjection PROTECT errors) before deleting the empty row.
        AuditLog.objects.filter(organization_id=org_pk).update(organization=None)
        try:
            organization.delete()
        except ProtectedError as error:
            raise InstitutionInvitationError(
                "institution_not_empty",
                409,
                "Only an empty pending institution can be cancelled.",
            ) from error

        write_institution_invitation_action(
            "institution_invitation_cancelled",
            organization=None,
            actor=locked_actor,
            action=AuditLog.Action.ARCHIVE,
            invitation_id=invitation.pk,
            description="Pending institution creation cancelled",
            metadata={
                "invitation_id": invitation.pk,
                "organization_id": org_pk,
                "organization_name": org_name,
            },
        )
        payload = serialize_holder_invitation(invitation, now=now)

    return payload, now


def _resolve_open_invitation(token, *, lock):
    """Validate token and return `(invitation, organization, now)` or raise."""
    if not isinstance(token, str) or not token:
        raise _invitation_unavailable()
    invitation_id = institution_invitation_token_generator.parse_invitation_id(token)
    if invitation_id is None:
        raise _invitation_unavailable()

    if lock:
        organization_id = (
            InstitutionInvitation.objects.filter(pk=invitation_id)
            .values_list("organization_id", flat=True)
            .first()
        )
        if organization_id is None:
            raise _invitation_unavailable()
        organization = (
            Organization.objects.select_for_update()
            .filter(pk=organization_id, is_active=True)
            .first()
        )
        if organization is None:
            raise _invitation_unavailable()
        invitation = (
            InstitutionInvitation.objects.select_for_update()
            .filter(pk=invitation_id, organization_id=organization.pk)
            .first()
        )
    else:
        invitation = (
            InstitutionInvitation.objects.select_related("organization")
            .filter(pk=invitation_id)
            .first()
        )
        organization = invitation.organization if invitation is not None else None
        if organization is None or not organization.is_active:
            raise _invitation_unavailable()

    if not institution_invitation_token_generator.verify_signature(invitation, token):
        raise _invitation_unavailable()
    now = _now()
    if invitation_is_expired(invitation, now):
        raise _invitation_expired()
    return invitation, organization, now


def inspect_institution_invitation(*, user, token):
    """Publicly describe an open invitation without revealing account existence.

    SECURITY: Performs zero User-table lookups. Anonymous callers receive
    `viewer_state="anonymous"` identically whether or not `invited_email`
    already belongs to an account. A signed-in caller only learns
    `viewer_state="matching_account"` after proving ownership by signing in as
    that exact email; a different signed-in account receives 403.
    """
    invitation, organization, _now_value = _resolve_open_invitation(token, lock=False)
    is_signed_in = user is not None and getattr(user, "is_authenticated", False)
    if is_signed_in:
        if (
            not user.is_active
            or normalize_email(user.email) != invitation.invited_email
        ):
            raise _recipient_mismatch()
        viewer_state = "matching_account"
    else:
        viewer_state = "anonymous"

    return {
        "invited_email": invitation.invited_email,
        "expires_at": invitation.expires_at.isoformat(),
        "email_language": invitation.email_language,
        "viewer_state": viewer_state,
        "institution": {
            "name": organization.name,
            "city": organization.city,
            "country": organization.country,
            "time_zone": organization.time_zone,
        },
    }


def _validated_institution_edits(organization, data):
    raw_name = data["name"] if "name" in data else organization.name
    raw_city = data["city"] if "city" in data else organization.city
    raw_country = data["country"] if "country" in data else organization.country
    raw_time_zone = data["time_zone"] if "time_zone" in data else organization.time_zone
    try:
        return validate_institution_creation(
            name=raw_name,
            city=raw_city,
            country=raw_country,
            time_zone=raw_time_zone,
            check_duplicate=True,
            exclude_organization_id=organization.pk,
        )
    except InstitutionCreationInvalid as error:
        raise InstitutionInvitationError(
            "invalid_institution",
            400,
            error.format_messages(),
            errors=error.errors,
        ) from error


def _create_responsable_user(user_model, *, email, first_name, last_name, password):
    for _attempt in range(5):
        candidate = user_model(
            username=f"internal_{uuid.uuid4().hex}",
            email=email,
            first_name=_format_first_name(first_name),
            last_name=_format_last_name(last_name),
            is_active=True,
        )
        candidate.set_password(password)
        try:
            with transaction.atomic():
                candidate.save(force_insert=True)
        except IntegrityError:
            if user_model.objects.filter(email=email).exists():
                raise InstitutionInvitationError(
                    "account_registration_unavailable",
                    409,
                    "Unable to create an account with this invitation. "
                    "If you already have an account, sign in and try again.",
                ) from None
            continue
        return candidate
    raise InstitutionInvitationError(
        "account_creation_failed",
        500,
        "Unable to create the account. Please try again.",
    )


def accept_institution_invitation(*, user, data):
    """Accept an institution invitation with a new or signed-in existing account.

    Allows correcting name, city, country, and time zone before marking the
    invitation accepted (which locks the time zone permanently). Returns
    ``(payload, accepted_user, account_created)``.
    """
    if not isinstance(data, dict):
        raise InstitutionInvitationError(
            "invalid_request", 400, "The request is not valid."
        )
    token = data.get("token")
    # Cheap unlocked validation first; authoritative check runs under lock below.
    invitation, organization, _unlocked_now = _resolve_open_invitation(
        token, lock=False
    )
    is_signed_in = user is not None and getattr(user, "is_authenticated", False)
    user_model = get_user_model()
    first_name_max = user_model._meta.get_field("first_name").max_length
    last_name_max = user_model._meta.get_field("last_name").max_length

    if is_signed_in:
        if (
            not user.is_active
            or normalize_email(user.email) != invitation.invited_email
        ):
            raise _recipient_mismatch()
        if user.is_superuser:
            raise InstitutionInvitationError(
                "superuser_cannot_be_responsable",
                403,
                "A Django superuser account cannot accept an institution Responsable invitation.",
            )
        if data.get("password") not in (None, ""):
            raise InstitutionInvitationError(
                "password_not_allowed",
                400,
                "Do not provide a password when accepting with a signed-in account.",
            )
        first_name = ""
        last_name = ""
        password = None
    else:
        first_name = _validate_required_person_name(
            data.get("first_name"), field="first_name", max_length=first_name_max
        )
        last_name = _validate_required_person_name(
            data.get("last_name"), field="last_name", max_length=last_name_max
        )
        raw_password = data.get("password")
        if not isinstance(raw_password, str) or not raw_password:
            raise InstitutionInvitationError(
                "invalid_password",
                400,
                "A password is required to create an account.",
                errors={"password": ["This field is required."]},
            )
        password = raw_password
        # Validate password strength without querying existing accounts.
        temp_user = user_model(
            username="pending",
            email=invitation.invited_email,
            first_name=_format_first_name(first_name),
            last_name=_format_last_name(last_name),
        )
        try:
            validate_password(password, temp_user)
        except DjangoValidationError as error:
            raise InstitutionInvitationError(
                "invalid_password",
                400,
                "Enter a valid password.",
                errors={"password": list(error.messages)},
            ) from error

    _validated_institution_edits(organization, data)

    with transaction.atomic():
        invitation, organization, now = _resolve_open_invitation(token, lock=True)
        validated_org = _validated_institution_edits(organization, data)

        if is_signed_in:
            accepted_user = (
                user_model.objects.select_for_update().filter(pk=user.pk).first()
            )
            if (
                accepted_user is None
                or not accepted_user.is_active
                or normalize_email(accepted_user.email) != invitation.invited_email
            ):
                raise _recipient_mismatch()
            if accepted_user.is_superuser:
                raise InstitutionInvitationError(
                    "superuser_cannot_be_responsable",
                    403,
                    "A Django superuser account cannot accept an institution Responsable invitation.",
                )
            account_created = False
        else:
            # SECURITY: Only disclose the registration conflict after validating
            # the token under lock, including if account creation races. The link
            # is sent only to the invited address, and its holder needs to know
            # to sign in rather than create a duplicate account.
            if user_model.objects.filter(email=invitation.invited_email).exists():
                raise InstitutionInvitationError(
                    "account_registration_unavailable",
                    409,
                    "Unable to create an account with this invitation. "
                    "If you already have an account, sign in and try again.",
                )
            accepted_user = _create_responsable_user(
                user_model,
                email=invitation.invited_email,
                first_name=first_name,
                last_name=last_name,
                password=password,
            )
            UserPreference.objects.get_or_create(user=accepted_user)
            account_created = True

        if OrganizationMembership.objects.filter(
            user=accepted_user, organization=organization
        ).exists():
            raise InstitutionInvitationError(
                "membership_already_exists",
                409,
                "This account already has a membership in this institution.",
            )

        modifications = {}
        update_fields = []
        for field_name, new_value in (
            ("name", validated_org.name),
            ("city", validated_org.city),
            ("country", validated_org.country),
            ("time_zone", validated_org.time_zone),
        ):
            old_value = getattr(organization, field_name)
            if old_value != new_value:
                modifications[field_name] = {"avant": old_value, "apres": new_value}
                setattr(organization, field_name, new_value)
                update_fields.append(field_name)

        if update_fields:
            try:
                with transaction.atomic():
                    organization.save(
                        update_fields=update_fields,
                        _allow_pending_time_zone_update="time_zone" in update_fields,
                    )
            except IntegrityError as error:
                if (
                    Organization.objects.filter(name__iexact=validated_org.name)
                    .exclude(pk=organization.pk)
                    .exists()
                ):
                    raise InstitutionInvitationError(
                        "invalid_institution",
                        400,
                        "name: An institution with this name already exists.",
                        errors={"name": "duplicate"},
                    ) from error
                raise

        membership = OrganizationMembership.objects.create(
            user=accepted_user,
            organization=organization,
            role=OrganizationMembership.Role.ADMIN,
            is_responsable=True,
            is_active=True,
        )
        invitation.accepted_at = now
        invitation.accepted_by = accepted_user
        invitation.membership = membership
        invitation.save(
            update_fields=["accepted_at", "accepted_by", "membership", "updated_at"]
        )

        person = resolve_person_fact(accepted_user)
        facts = {"person": person} if person is not None else {}
        metadata = {
            "invitation_id": invitation.pk,
            "user_id": accepted_user.pk,
            "membership_id": membership.pk,
            "account_created": account_created,
        }
        if modifications:
            metadata["modifications"] = modifications
        write_institution_invitation_action(
            "institution_invitation_accepted",
            organization=organization,
            actor=accepted_user,
            action=AuditLog.Action.UPDATE,
            invitation_id=invitation.pk,
            description="Institution manager invitation accepted",
            facts=facts,
            metadata=metadata,
        )

    payload = {
        "organization": {
            "id": organization.pk,
            "name": organization.name,
            "city": organization.city,
            "country": organization.country,
            "time_zone": organization.time_zone,
        },
        "membership": {
            "id": membership.pk,
            "role": membership.role,
            "is_responsable": membership.is_responsable,
        },
        "account_created": account_created,
    }
    return payload, accepted_user, account_created
