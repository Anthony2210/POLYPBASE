import logging
import re
import uuid

from django.conf import settings
from django.contrib.auth import (
    HASH_SESSION_KEY,
    authenticate,
    get_user_model,
    login,
    logout,
)
from django.contrib.auth.password_validation import validate_password
from django.contrib.auth.tokens import default_token_generator
from django.core.exceptions import ValidationError as DjangoValidationError
from django.db import IntegrityError, transaction
from django.db.models import Count
from django.http import Http404
from django.shortcuts import get_object_or_404
from django.utils import translation
from django.utils.dateparse import parse_date
from django.utils.decorators import method_decorator
from django.utils.http import urlsafe_base64_decode
from django.utils.translation import gettext as _
from django.views.decorators.csrf import csrf_protect, ensure_csrf_cookie
from django.views.decorators.debug import sensitive_post_parameters, sensitive_variables
from rest_framework import status
from rest_framework.exceptions import APIException, PermissionDenied, ValidationError
from rest_framework.permissions import AllowAny
from rest_framework.response import Response
from rest_framework.views import APIView

from apps.accounts.permissions import (
    get_active_admin_organization_ids,
    get_active_organization_from_request,
    get_admin_organizations,
    get_authorized_organizations,
    get_required_active_organization_from_request,
    user_can_administer_organization,
    user_can_manage_admin_memberships,
    user_can_relinquish_responsable,
    user_is_org_admin,
)
from apps.audit.models import AuditLog
from apps.audit.services import (
    AUDIT_FAMILIES,
    impactful_audit_logs,
    legacy_measurement_lookup_key,
    paginate_audit_logs,
    parse_audit_pagination,
    readable_account_label,
    related_measurement_action_counts,
    resolve_audit_accounts,
    resolve_audit_box_references,
    resolve_audit_measurements,
    resolve_audit_subculture_children,
    resolve_legacy_audit_measurements,
    serialize_audit_context,
    serialize_box_reference,
    serialize_business_details,
    serialize_personal_audit_log,
)
from apps.audit.zone_projection import project_audit_zone_visibility
from apps.organizations.models import Organization

from . import invitations
from .identity import serialize_user_identity
from .invitations import (
    INVITATION_STATUS_EXPIRED,
    get_invitation,
    invitation_status,
    issue_invitation,
    pending_invitation_memberships,
    unaccepted_invitation_q,
)
from .models import AccountInvitation, OrganizationMembership, UserPreference
from .password_emails import queue_password_reset_email, send_password_email
from .serializers import (
    UserPreferenceSerializer,
    UserProfileSerializer,
    available_interface_languages,
)
from .session_control import owns_session, revoke_other_sessions, valid_session
from .throttling import (
    LOGIN_CLIENT_ACCOUNT_SCOPE,
    LOGIN_IP_SCOPE,
    PASSWORD_RESET_ACCOUNT_SCOPE,
    PASSWORD_RESET_IP_SCOPE,
    admit_event,
    commit_event,
    get_client_ip,
    login_client_policy,
    login_ip_policy,
    password_reset_account_policy,
    password_reset_ip_policy,
    release_and_clear_events,
    release_event,
    reserve_event,
)
from .tokens import (
    INVITATION_TOKEN_PREFIX,
    invitation_token_generator,
)


logger = logging.getLogger(__name__)


EMAIL_LOCAL_PATTERN = re.compile(r"^[A-Za-z0-9.!#$%&'*+/=?^_`{|}~-]+$")
EMAIL_DOMAIN_PATTERN = re.compile(
    r"^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?"
    r"(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$"
)


def _ascii_lower(value):
    return str(value or "").translate(
        str.maketrans("ABCDEFGHIJKLMNOPQRSTUVWXYZ", "abcdefghijklmnopqrstuvwxyz")
    )


def _canonical_email(value):
    candidate = str(value or "").strip()
    if candidate.count("@") != 1:
        return None
    local, domain = candidate.split("@")
    local = _ascii_lower(local)
    if (
        not local
        or local.startswith(".")
        or local.endswith(".")
        or ".." in local
        or not local.isascii()
        or not EMAIL_LOCAL_PATTERN.fullmatch(local)
    ):
        return None
    try:
        ascii_domain = domain.encode("idna").decode("ascii").lower()
    except UnicodeError:
        return None
    if not EMAIL_DOMAIN_PATTERN.fullmatch(ascii_domain):
        return None
    canonical = f"{local}@{ascii_domain}"
    return canonical if len(canonical) <= 254 else None


def normalize_email(value):
    """Normalize an email identity, preserving invalid input for safe lookup."""
    candidate = str(value or "").strip()
    canonical = _canonical_email(candidate)
    return canonical if canonical is not None else _ascii_lower(candidate)


def validate_email_identity(value):
    """Validate and canonicalize the Polypbase email identity domain."""
    email = _canonical_email(value)
    if email is None:
        raise ValidationError("Enter a valid email address.")
    return email


class AccountPermissionDenied(PermissionDenied):
    """Return a stable code so the frontend can translate expected denials."""

    def __init__(self, detail, *, error_code):
        super().__init__({"detail": detail, "code": error_code})


class EmailDeliveryUnavailable(APIException):
    status_code = status.HTTP_503_SERVICE_UNAVAILABLE
    default_detail = (
        "L'envoi d'email n'est pas disponible. Configurez le serveur SMTP avant "
        "de créer un accès."
    )
    default_code = "email_delivery_unavailable"


class InvitationConflict(APIException):
    """The invitation is not in a state that allows a resend."""

    status_code = status.HTTP_409_CONFLICT

    def __init__(self, detail, *, error_code):
        super().__init__({"detail": detail, "code": error_code})


def _too_many_attempts(retry_seconds):
    response = Response(
        {"detail": _("Trop de tentatives. Réessayez plus tard.")},
        status=status.HTTP_429_TOO_MANY_REQUESTS,
    )
    response["Retry-After"] = str(max(1, retry_seconds))
    return response


def _service_unavailable():
    """Uniform temporary-unavailability answer (reset queue saturated or
    submission failed). Reuses the localized retry-later message and carries
    no account information, so it cannot distinguish known from unknown
    addresses."""
    response = Response(
        {"detail": _("Trop de tentatives. Réessayez plus tard.")},
        status=status.HTTP_503_SERVICE_UNAVAILABLE,
    )
    response["Retry-After"] = "60"
    return response


def _client_account_identifier(client_ip, email):
    """Throttle key of one (client, submitted address) pair.

    SECURITY: the key uses the submitted identifier for known and unknown
    addresses alike, so both get an identical response sequence, and guessing
    is bounded per source. The account alone is never a throttle key, so
    failures from one client cannot lock the account for the real user on
    another client.
    """
    return f"{client_ip}|{email}"


def _record_failed_login(*, account, email, client_ip):
    """Audit and log every failed sign-in; the password is never recorded."""
    logger.warning(
        "Failed login attempt",
        extra={
            "email": email,
            "client_ip": client_ip,
            "account_id": account.pk if account is not None else None,
        },
    )
    AuditLog.objects.create(
        user=account,
        action=AuditLog.Action.LOGIN,
        object_type="account",
        object_id=account.get_username() if account is not None else "",
        description="Failed login attempt",
        metadata={"client_ip": client_ip},
    )


@method_decorator(ensure_csrf_cookie, name="dispatch")
@method_decorator(csrf_protect, name="dispatch")
@method_decorator(sensitive_post_parameters("password"), name="dispatch")
@method_decorator(sensitive_variables("password"), name="dispatch")
class SessionLoginAPIView(APIView):
    """Create a Django session for the React login form."""

    permission_classes = [AllowAny]
    authentication_classes = []

    def get(self, request):
        if settings.DEMO_MODE:
            return Response(
                {"detail": "CSRF cookie set.", "demo_mode": True},
                headers={"Cache-Control": "no-store"},
            )
        return Response({"detail": "CSRF cookie set."})

    def post(self, request):
        email = normalize_email(request.data.get("email"))
        password = str(request.data.get("password", ""))
        client_ip = get_client_ip(request)

        # Atomic admission with a temporary reservation: a blocked key, or a
        # key whose budget (committed failures + in-flight reservations) is
        # exhausted, is refused before any password work and never reaches
        # the per-identifier scope, so a blocked IP cannot create identifier
        # rows. An admitted request holds one in-flight reservation that only
        # a failed password converts into a committed failure — a successful
        # login releases it, so successes never consume the shared-IP budget
        # and never reset other users' accumulated failures.
        retry_seconds = reserve_event(LOGIN_IP_SCOPE, client_ip, login_ip_policy())
        if retry_seconds:
            return _too_many_attempts(retry_seconds)
        client_account = _client_account_identifier(client_ip, email) if email else None
        if client_account is not None:
            retry_seconds = reserve_event(
                LOGIN_CLIENT_ACCOUNT_SCOPE,
                client_account,
                login_client_policy(),
            )
            if retry_seconds:
                release_event(LOGIN_IP_SCOPE, client_ip)
                return _too_many_attempts(retry_seconds)

        user_model = get_user_model()
        matching_accounts = (
            list(user_model.objects.filter(email=email, is_active=True).only("pk")[:2])
            if email
            else []
        )
        if len(matching_accounts) > 1:
            logger.error("Ambiguous email identity encountered during login.")
        account = matching_accounts[0] if len(matching_accounts) == 1 else None

        user = authenticate(
            request,
            username=account.get_username() if account is not None else "",
            password=password,
        )

        if user is None or not user.is_active:
            _record_failed_login(account=account, email=email, client_ip=client_ip)
            retry_seconds = commit_event(LOGIN_IP_SCOPE, client_ip, login_ip_policy())
            if client_account is not None:
                retry_seconds = max(
                    retry_seconds,
                    commit_event(
                        LOGIN_CLIENT_ACCOUNT_SCOPE,
                        client_account,
                        login_client_policy(),
                    ),
                )
            if retry_seconds:
                return _too_many_attempts(retry_seconds)
            return Response(
                {"detail": "Invalid credentials."},
                status=status.HTTP_400_BAD_REQUEST,
            )

        # Success: release the shared-IP reservation and, for this client's
        # own (client, identifier) key, release only this request's
        # reservation while resetting the key's committed failures; other
        # in-flight reservations on the same key are never touched.
        release_event(LOGIN_IP_SCOPE, client_ip)
        if client_account is not None:
            release_and_clear_events(LOGIN_CLIENT_ACCOUNT_SCOPE, client_account)
        login(request, user)
        preference, _created = UserPreference.objects.get_or_create(user=user)
        request.session["interface_language"] = preference.interface_language
        translation.activate(preference.interface_language)
        request.LANGUAGE_CODE = preference.interface_language
        return Response({"interface_language": preference.interface_language})


class SessionLogoutAPIView(APIView):
    """End the current Django session from the React profile page."""

    def post(self, request):
        logout(request)
        return Response(status=status.HTTP_204_NO_CONTENT)


@method_decorator(ensure_csrf_cookie, name="dispatch")
@method_decorator(csrf_protect, name="dispatch")
class PasswordResetRequestAPIView(APIView):
    """Email a reset link to whoever owns the address.

    The answer is deliberately identical whether or not an account exists: a
    different response, or a response that waits for the email send, would let
    anyone probe which addresses are registered. The reset email is queued on a
    bounded worker pool and the worker resolves the account, so the request
    path does no account-dependent work. A saturated queue answers 503
    uniformly for known and unknown addresses.
    """

    permission_classes = [AllowAny]
    authentication_classes = []

    def get(self, request):
        return Response({"detail": "CSRF cookie set."})

    def post(self, request):
        return self._request_link(request, normalize_email(request.data.get("email")))

    @staticmethod
    def _request_link(request, email, *, account_id=None):
        client_ip = get_client_ip(request)

        # Atomic admission and counter update, honoured before the email
        # submission. A blocked IP is refused before the per-address scope is
        # touched, so hammering from a blocked IP cannot create rows.
        retry_seconds = admit_event(
            PASSWORD_RESET_IP_SCOPE,
            client_ip,
            password_reset_ip_policy(),
        )
        if retry_seconds:
            return _too_many_attempts(retry_seconds)
        if email:
            # Same throttle work for known and unknown addresses: the account
            # scope is keyed by the submitted address itself.
            retry_seconds = admit_event(
                PASSWORD_RESET_ACCOUNT_SCOPE,
                email,
                password_reset_account_policy(),
            )
            if retry_seconds:
                return _too_many_attempts(retry_seconds)

        if email and settings.EMAIL_DELIVERY_ENABLED:
            # Queue admission happens before any account-dependent work and the
            # worker resolves the account, so the request path — queries,
            # status, headers, timing — is identical for known and unknown
            # addresses. A saturated queue or a failed submission answers 503
            # uniformly; it never silently drops a request behind a normal 204.
            accepted = (
                queue_password_reset_email(email)
                if account_id is None
                else queue_password_reset_email(email, account_id=account_id)
            )
            if not accepted:
                return _service_unavailable()
        elif account_id is not None:
            # The signed-in user already knows their account email. Don't claim
            # to have queued a link when delivery is disabled or it is missing.
            return _service_unavailable()

        return Response(status=status.HTTP_204_NO_CONTENT)


class ProfilePasswordLinkAPIView(APIView):
    """Request a reset link for the authenticated account's own address."""

    def post(self, request):
        return PasswordResetRequestAPIView._request_link(
            request, normalize_email(request.user.email), account_id=request.user.pk
        )


@method_decorator(ensure_csrf_cookie, name="dispatch")
@method_decorator(csrf_protect, name="dispatch")
@method_decorator(sensitive_post_parameters("password", "token"), name="dispatch")
@method_decorator(sensitive_variables("password", "token"), name="dispatch")
class PasswordResetConfirmAPIView(APIView):
    """Set a new password from a link produced by the request endpoint."""

    permission_classes = [AllowAny]
    authentication_classes = []

    def get(self, request):
        return Response({"detail": "CSRF cookie set."})

    def post(self, request):
        uid = str(request.data.get("uid", ""))
        token = str(request.data.get("token", ""))
        password = str(request.data.get("password", ""))

        user = self._get_user(uid)
        # Cheap check without locks, only to reject bad links early. The write
        # below re-validates against locked, current state.
        if user is None or self._valid_user(user, token, lock=False) is None:
            return self._invalid_link()

        try:
            validate_password(password, user)
        except DjangoValidationError as error:
            return Response(
                {"password": list(error.messages)}, status=status.HTTP_400_BAD_REQUEST
            )

        with transaction.atomic():
            user = self._valid_user(user, token, lock=True)
            if user is None:
                # Superseded by a resend, accepted or reset meanwhile.
                return self._invalid_link()
            if not token.startswith(INVITATION_TOKEN_PREFIX):
                current = request.session
                keep_current = valid_session(current, user)
                revoke_other_sessions(
                    user, current.session_key if keep_current else None
                )
                if not keep_current and owns_session(current, user):
                    current.flush()
            else:
                keep_current = False

            user.set_password(password)
            user.save(update_fields=["password"])
            if keep_current:
                # Preserve only an already-authenticated session for this account.
                # Consuming an emailed link alone never signs a browser in.
                current.cycle_key()
                current[HASH_SESSION_KEY] = user.get_session_auth_hash()

            # Saving the new password changes the hash the token is derived from, so
            # the link stops working here: it can only be used once.
            AuditLog.objects.create(
                user=user,
                action=AuditLog.Action.UPDATE,
                object_type="account",
                object_id=user.get_username(),
                description="Password reset from the login page",
            )

        return Response(status=status.HTTP_204_NO_CONTENT)

    def _invalid_link(self):
        return Response(
            {"detail": "Ce lien est invalide ou a expire. Demandez-en un nouveau."},
            status=status.HTTP_400_BAD_REQUEST,
        )

    def _valid_user(self, user, token, *, lock):
        """Return the user the token may set a password for, or None.

        With `lock`, rows are locked in the shared invitation order
        (Organization, AccountInvitation, User) before the authoritative check.
        A password reset only locks the User and never needs an invitation row.
        """
        user_model = get_user_model()
        if not token.startswith(INVITATION_TOKEN_PREFIX):
            if lock:
                user = (
                    user_model.objects.select_for_update()
                    .filter(pk=user.pk, is_active=True)
                    .first()
                )
            if user is None or not default_token_generator.check_token(user, token):
                return None
            return user

        invitation_token = token.removeprefix(INVITATION_TOKEN_PREFIX)
        invitation_id = invitation_token_generator.parse_invitation_id(invitation_token)
        if invitation_id is None:
            return None
        invitations_of_user = AccountInvitation.objects.filter(
            pk=invitation_id,
            membership__user_id=user.pk,
        )
        organization_id = invitations_of_user.values_list(
            "membership__organization_id", flat=True
        ).first()
        if organization_id is None:
            return None
        if lock:
            Organization.objects.select_for_update().filter(pk=organization_id).first()
            invitation = invitations_of_user.select_for_update(of=("self",)).first()
            if invitation is None:
                return None
            user = (
                user_model.objects.select_for_update()
                .filter(pk=user.pk, is_active=True)
                .first()
            )
            if user is None:
                return None
        else:
            invitation = invitations_of_user.first()
            if invitation is None:
                return None
        membership = OrganizationMembership.objects.get(pk=invitation.membership_id)
        membership.user = user
        invitation.membership = membership
        if not invitation_token_generator.check_token(
            invitation,
            invitation_token,
            now=invitations.invitation_now(),
        ):
            return None
        return user

    def _get_user(self, uid):
        user_model = get_user_model()
        try:
            pk = urlsafe_base64_decode(uid).decode()
            return user_model.objects.get(pk=pk, is_active=True)
        except (TypeError, ValueError, OverflowError, user_model.DoesNotExist):
            return None


@method_decorator(ensure_csrf_cookie, name="dispatch")
class UserProfileAPIView(APIView):
    """Return and update the current user's account preferences."""

    def get(self, request):
        preference = self._get_preference(request.user)
        return Response(self._profile_data(request, preference))

    def patch(self, request):
        preference = self._get_preference(request.user)
        serializer = UserPreferenceSerializer(
            preference,
            data=request.data,
            partial=True,
        )
        serializer.is_valid(raise_exception=True)
        preference = serializer.save()

        request.session["interface_language"] = preference.interface_language
        translation.activate(preference.interface_language)
        request.LANGUAGE_CODE = preference.interface_language

        return Response(self._profile_data(request, preference))

    def _get_preference(self, user):
        preference, _created = UserPreference.objects.get_or_create(user=user)
        return preference

    def _profile_data(self, request, preference):
        user = request.user
        organizations = get_authorized_organizations(user).order_by("name")
        active_organization = get_active_organization_from_request(request)
        memberships = list(
            OrganizationMembership.objects.filter(
                user=user,
                is_active=True,
                organization__is_active=True,
            )
            .select_related("organization")
            .order_by("organization__name")
        )
        active_membership_org_ids = {
            membership.organization_id for membership in memberships
        }
        default_organization_id = (
            preference.default_organization_id
            if preference.default_organization_id in active_membership_org_ids
            else None
        )
        serializer = UserProfileSerializer(
            {
                "id": user.id,
                "email": user.email,
                "first_name": user.first_name,
                "last_name": user.last_name,
                "is_superuser": user.is_superuser,
                "interface_language": preference.interface_language,
                "overview_grouping": preference.overview_grouping,
                "box_search_filter_desktop": preference.box_search_filter_desktop,
                "box_search_filter_tablet": preference.box_search_filter_tablet,
                "box_search_filter_phone": preference.box_search_filter_phone,
                "default_organization_id": default_organization_id,
                "organizations": organizations,
                "admin_organization_ids": get_admin_organizations(user)
                .order_by("id")
                .values_list("id", flat=True),
                "active_organization": active_organization,
                "memberships": [
                    {
                        "organization": {
                            "id": membership.organization.id,
                            "name": membership.organization.name,
                            "slug": membership.organization.slug,
                        },
                        "role": membership.role,
                        "role_label": membership.get_role_display(),
                        "is_responsable": membership.is_responsable,
                    }
                    for membership in memberships
                ],
                "available_languages": available_interface_languages(),
            }
        )
        return serializer.data


def _role_choices(*, can_manage_admin_memberships):
    """Return roles the current actor may assign to a membership."""
    choices = OrganizationMembership.Role.choices
    if not can_manage_admin_memberships:
        choices = [
            choice
            for choice in choices
            if choice[0] != OrganizationMembership.Role.ADMIN
        ]
    return [{"value": value, "label": str(label)} for value, label in choices]


def _account_management_capabilities(user, organization):
    can_manage_admin_memberships = user_can_manage_admin_memberships(
        user,
        organization,
    )
    return {
        "roles": _role_choices(
            can_manage_admin_memberships=can_manage_admin_memberships,
        ),
        "can_manage_admin_memberships": can_manage_admin_memberships,
        "can_relinquish_responsable": user_can_relinquish_responsable(
            user,
            organization,
        ),
    }


def _changed_values(before, after):
    """Return only values changed by an admin action."""
    return {
        key: {"avant": before.get(key), "apres": after_value}
        for key, after_value in after.items()
        if before.get(key) != after_value
    }


def _member_data(membership, *, current_user):
    """Serialize one membership into the account-management payload."""
    user = membership.user
    full_name = " ".join(
        part for part in [user.first_name, user.last_name] if part
    ).strip()
    return {
        "membership_id": membership.id,
        "user_id": user.id,
        "full_name": full_name,
        "first_name": user.first_name,
        "last_name": user.last_name,
        "email": user.email,
        "organization": {
            "id": membership.organization.id,
            "name": membership.organization.name,
        },
        "role": membership.role,
        "role_label": membership.get_role_display(),
        "is_responsable": membership.is_responsable,
        "is_active": membership.is_active,
        "last_login": user.last_login.isoformat() if user.last_login else None,
        "is_self": user.id == current_user.id,
    }


def _invitation_data(membership, *, can_manage_admins, now, invitation=None):
    """Serialize one pending invitation without any link, uid or token."""
    user = membership.user
    if invitation is None:
        invitation = get_invitation(membership)
    invitation_state = invitation_status(invitation, now)
    full_name = " ".join(
        part for part in [user.first_name, user.last_name] if part
    ).strip()
    return {
        # The membership id is the stable invitation identifier: legacy
        # invitations have no stored row until their first resend.
        "id": membership.id,
        "full_name": full_name,
        "first_name": user.first_name,
        "last_name": user.last_name,
        "email": user.email,
        "role": membership.role,
        "role_label": membership.get_role_display(),
        "status": invitation_state,
        "expires_at": (
            invitation.expires_at.isoformat()
            if invitation is not None and invitation.expires_at is not None
            else None
        ),
        "can_resend": (
            invitation_state == INVITATION_STATUS_EXPIRED
            and (
                membership.role != OrganizationMembership.Role.ADMIN
                or can_manage_admins
            )
        ),
    }


def _member_audit_values(membership):
    """Keep account-management audit entries readable for administrators."""
    user = membership.user
    full_name = " ".join(
        part for part in [user.first_name, user.last_name] if part
    ).strip()
    return {
        "nom": full_name or user.get_username(),
        "email": user.email,
        "structure": membership.organization.name,
        "role": membership.role,
        "is_responsable": membership.is_responsable,
        "acces_actif": membership.is_active,
    }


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


def _deliver_invitation_email(user, invitation):
    try:
        sent_count = send_password_email(user, invitation=invitation)
    except Exception as error:
        raise EmailDeliveryUnavailable() from error
    if sent_count != 1:
        raise EmailDeliveryUnavailable()


def _lock_invitation_organization(actor, organization, *, role):
    try:
        locked_organization = Organization.objects.select_for_update().get(
            pk=organization.pk,
            is_active=True,
        )
    except Organization.DoesNotExist as error:
        raise AccountPermissionDenied(
            "This account cannot manage members for the selected organization.",
            error_code="membership_admin_required",
        ) from error
    if not user_can_administer_organization(actor, locked_organization):
        raise AccountPermissionDenied(
            "This account cannot manage members for the selected organization.",
            error_code="membership_admin_required",
        )
    if (
        role == OrganizationMembership.Role.ADMIN
        and not user_can_manage_admin_memberships(actor, locked_organization)
    ):
        raise AccountPermissionDenied(
            "Only an institution Responsable can assign the Admin role.",
            error_code="responsable_required",
        )
    return locked_organization


def _require_active_admin_organization(request):
    if not user_is_org_admin(request.user):
        raise PermissionDenied("This account cannot manage members.")
    organization_ids = get_active_admin_organization_ids(request)
    if not organization_ids:
        raise PermissionDenied(
            "This account cannot manage members for the selected organization."
        )
    return Organization.objects.get(pk=organization_ids[0])


@method_decorator(ensure_csrf_cookie, name="dispatch")
class OrganizationInvitationListAPIView(APIView):
    """List pending and expired invitations of the active organization."""

    def get(self, request):
        organization = _require_active_admin_organization(request)
        now = invitations.invitation_now()
        can_manage_admins = user_can_manage_admin_memberships(
            request.user, organization
        )
        # Hidden memberships are a display exclusion only: resend and every
        # permission or safety check still see them.
        memberships = (
            pending_invitation_memberships(organization)
            .filter(is_hidden_from_team=False)
            .order_by("user__last_name", "user__first_name", "user__email")
        )
        return Response(
            {
                "invitations": [
                    _invitation_data(
                        membership,
                        can_manage_admins=can_manage_admins,
                        now=now,
                    )
                    for membership in memberships
                ],
                "server_time": now.isoformat(),
            }
        )


@method_decorator(ensure_csrf_cookie, name="dispatch")
class OrganizationInvitationResendAPIView(APIView):
    """Reissue an expired invitation and supersede every earlier link."""

    def post(self, request, pk):
        organization = _require_active_admin_organization(request)
        if not settings.EMAIL_DELIVERY_ENABLED:
            raise EmailDeliveryUnavailable()

        with transaction.atomic():
            # Lock order: Organization, membership, invitation, user. Every check
            # below reads the locked, current state, never state read earlier.
            organization = _lock_invitation_organization(
                request.user,
                organization,
                role=None,
            )
            membership = (
                OrganizationMembership.objects.select_for_update()
                .filter(pk=pk, organization=organization)
                .first()
            )
            if membership is None:
                raise Http404
            can_manage_admins = user_can_manage_admin_memberships(
                request.user, organization
            )
            if (
                membership.role == OrganizationMembership.Role.ADMIN
                and not can_manage_admins
            ):
                raise AccountPermissionDenied(
                    "Only an institution Responsable can manage an Admin invitation.",
                    error_code="responsable_required",
                )
            if not pending_invitation_memberships(organization).filter(pk=pk).exists():
                raise InvitationConflict(
                    "This invitation is no longer pending.",
                    error_code="invitation_not_pending",
                )
            invitation = (
                AccountInvitation.objects.select_for_update()
                .filter(membership=membership)
                .first()
            )
            user = (
                get_user_model().objects.select_for_update().get(pk=membership.user_id)
            )
            if user.has_usable_password() or not user.is_active:
                raise InvitationConflict(
                    "This invitation is no longer pending.",
                    error_code="invitation_not_pending",
                )
            membership.user = user
            now = invitations.invitation_now()
            if invitation_status(invitation, now) != INVITATION_STATUS_EXPIRED:
                raise InvitationConflict(
                    "This invitation is still valid.",
                    error_code="invitation_still_valid",
                )

            invitation = issue_invitation(membership, now=now)
            AuditLog.objects.create(
                organization=organization,
                user=request.user,
                action=AuditLog.Action.UPDATE,
                object_type="account",
                object_id=user.get_username(),
                description="Member invitation resent",
                metadata={
                    "user_id": user.id,
                    "membership_id": membership.id,
                    "valeurs": _member_audit_values(membership),
                },
            )
            _deliver_invitation_email(user, invitation)
            # Built from the committed mutation state: a later acceptance or
            # deactivation must not turn this successful resend into an error.
            data = _invitation_data(
                membership,
                invitation=invitation,
                can_manage_admins=can_manage_admins,
                now=now,
            )

        return Response(
            {
                "invitation": data,
                "server_time": invitations.invitation_now().isoformat(),
            }
        )


@method_decorator(ensure_csrf_cookie, name="dispatch")
class OrganizationMemberListCreateAPIView(APIView):
    """List and create memberships within the organizations the user administers."""

    def get(self, request):
        if not user_is_org_admin(request.user):
            raise PermissionDenied("This account cannot manage members.")

        organization_ids = get_active_admin_organization_ids(request)
        if not organization_ids:
            raise PermissionDenied(
                "This account cannot manage members for the selected organization."
            )
        # Hidden memberships and accounts that have not accepted their invitation
        # yet are product-display exclusions only; permissions still see them.
        visible_memberships = OrganizationMembership.objects.filter(
            organization_id__in=organization_ids,
            is_hidden_from_team=False,
        )
        memberships = (
            visible_memberships.exclude(unaccepted_invitation_q())
            .select_related("organization", "user")
            .order_by(
                "organization__name",
                "user__last_name",
                "user__first_name",
                "user__email",
            )
        )
        organizations = (
            get_admin_organizations(request.user)
            .filter(id__in=organization_ids)
            .order_by("name")
        )
        active_organization = organizations.get(pk=organization_ids[0])

        return Response(
            {
                "members": [
                    _member_data(membership, current_user=request.user)
                    for membership in memberships
                ],
                "manageable_organizations": [
                    {"id": organization.id, "name": organization.name}
                    for organization in organizations
                ],
                **_account_management_capabilities(
                    request.user,
                    active_organization,
                ),
            }
        )

    def post(self, request):
        if not user_is_org_admin(request.user):
            raise PermissionDenied("This account cannot manage members.")

        admin_org_ids = get_active_admin_organization_ids(request)
        if not admin_org_ids:
            raise PermissionDenied(
                "This account cannot manage members for the selected organization."
            )
        data = request.data
        if "is_responsable" in data:
            raise ValidationError(
                {
                    "is_responsable": "Responsable status cannot be assigned by invitation."
                }
            )

        organization = self._get_managed_organization(
            data.get("organization_id"), admin_org_ids
        )
        capabilities = _account_management_capabilities(request.user, organization)
        role = self._validate_role(
            data.get("role"),
            allowed_roles={choice["value"] for choice in capabilities["roles"]},
        )

        email = normalize_email(data.get("email"))
        if not email:
            raise ValidationError({"email": "Une adresse email est requise."})
        try:
            email = validate_email_identity(email)
        except ValidationError as error:
            raise ValidationError({"email": error.detail})
        if data.get("password") not in (None, ""):
            raise ValidationError(
                {
                    "password": "Un mot de passe ne peut pas être défini par un administrateur."
                }
            )
        if not settings.EMAIL_DELIVERY_ENABLED:
            raise EmailDeliveryUnavailable()

        user_model = get_user_model()
        with transaction.atomic():
            organization = self._lock_invitation_organization(
                request.user,
                organization,
                role=role,
            )
            self._validate_new_user_identity(user_model, email)
            user = self._create_user(user_model, email, data)

            membership = OrganizationMembership.objects.create(
                user=user,
                organization=organization,
                role=role,
                is_active=True,
            )

            UserPreference.objects.get_or_create(user=user)
            invitation = issue_invitation(membership)
            AuditLog.objects.create(
                organization=organization,
                user=request.user,
                action=AuditLog.Action.CREATION,
                object_type="account",
                object_id=user.get_username(),
                description="Member access created",
                metadata={
                    "user_id": user.id,
                    "membership_id": membership.id,
                    "valeurs": _member_audit_values(membership),
                },
            )
            _deliver_invitation_email(user, invitation)
            now = invitations.invitation_now()

        return Response(
            {
                **_member_data(membership, current_user=request.user),
                "invitation": _invitation_data(
                    membership,
                    invitation=invitation,
                    can_manage_admins=user_can_manage_admin_memberships(
                        request.user, organization
                    ),
                    now=now,
                ),
            },
            status=status.HTTP_201_CREATED,
        )

    def _get_managed_organization(self, organization_id, admin_org_ids):
        if organization_id in (None, ""):
            if len(admin_org_ids) == 1:
                organization_id = admin_org_ids[0]
            else:
                raise ValidationError({"organization_id": "La structure est requise."})
        try:
            organization_id = int(organization_id)
        except (TypeError, ValueError):
            raise ValidationError({"organization_id": "Structure invalide."})
        if organization_id not in admin_org_ids:
            raise PermissionDenied("You cannot manage members for this organization.")
        return Organization.objects.get(id=organization_id)

    def _lock_invitation_organization(self, actor, organization, *, role):
        return _lock_invitation_organization(actor, organization, role=role)

    def _validate_new_user_identity(self, user_model, email):
        if user_model.objects.filter(email=email).exists():
            raise ValidationError({"email": "Cette adresse email est déjà utilisée."})

    def _validate_role(self, role, *, allowed_roles):
        stored_roles = {value for value, _label in OrganizationMembership.Role.choices}
        if role not in stored_roles:
            raise ValidationError({"role": "Rôle invalide."})
        if role not in allowed_roles:
            raise AccountPermissionDenied(
                "Only an institution Responsable can assign the Admin role.",
                error_code="responsable_required",
            )
        return role

    def _create_user(self, user_model, email, data):
        for _attempt in range(5):
            user = user_model(
                username=f"internal_{uuid.uuid4().hex}",
                email=email,
                first_name=_format_first_name(data.get("first_name")),
                last_name=_format_last_name(data.get("last_name")),
            )
            user.set_unusable_password()
            try:
                with transaction.atomic():
                    user.save(force_insert=True)
            except IntegrityError:
                if user_model.objects.filter(email=email).exists():
                    raise ValidationError(
                        {"email": "Cette adresse email est déjà utilisée."}
                    )
                continue
            return user
        raise ValidationError(
            {"detail": "Unable to create the account. Please try again."}
        )


@method_decorator(ensure_csrf_cookie, name="dispatch")
class OrganizationMembershipDetailAPIView(APIView):
    """Update a membership after validating its complete final state."""

    @transaction.atomic
    def patch(self, request, pk):
        if not user_is_org_admin(request.user):
            raise PermissionDenied("This account cannot manage members.")

        admin_org_ids = get_active_admin_organization_ids(request)
        if not admin_org_ids:
            raise PermissionDenied(
                "This account cannot manage members for the selected organization."
            )
        try:
            initial_membership = OrganizationMembership.objects.only(
                "organization_id"
            ).get(pk=pk)
        except OrganizationMembership.DoesNotExist:
            raise ValidationError({"detail": "Membre introuvable."})

        if initial_membership.organization_id not in admin_org_ids:
            raise PermissionDenied("You cannot manage members for this organization.")

        organization = Organization.objects.select_for_update().get(
            pk=initial_membership.organization_id
        )
        actor = get_user_model().objects.get(pk=request.user.pk)
        actor_membership = self._get_fresh_actor_membership(actor, organization)
        membership = OrganizationMembership.objects.select_related(
            "organization", "user"
        ).get(pk=pk, organization=organization)

        if "is_responsable" in request.data:
            raise ValidationError(
                {"is_responsable": "Responsable status requires a controlled action."}
            )
        if "status" in request.data:
            raise ValidationError({"status": "Statut invalide."})

        final_role = membership.role
        if "role" in request.data:
            final_role = self._validate_stored_role(request.data.get("role"))

        final_is_active = membership.is_active
        if "is_active" in request.data:
            final_is_active = request.data.get("is_active")
            if not isinstance(final_is_active, bool):
                raise ValidationError({"is_active": "Statut invalide."})

        self._validate_final_state(
            actor=actor,
            actor_membership=actor_membership,
            membership=membership,
            final_role=final_role,
            final_is_active=final_is_active,
        )

        before_values = _member_audit_values(membership)
        updated_fields = []
        if final_role != membership.role:
            membership.role = final_role
            updated_fields.append("role")
        if final_is_active != membership.is_active:
            membership.is_active = final_is_active
            updated_fields.append("is_active")

        if updated_fields:
            membership.save(update_fields=updated_fields)
            after_values = _member_audit_values(membership)
            AuditLog.objects.create(
                organization=membership.organization,
                user=actor,
                action=AuditLog.Action.UPDATE,
                object_type="account",
                object_id=membership.user.get_username(),
                description="Member access updated",
                metadata={
                    "user_id": membership.user_id,
                    "membership_id": membership.id,
                    "valeurs": after_values,
                    "modifications": _changed_values(before_values, after_values),
                },
            )

        return Response(_member_data(membership, current_user=actor))

    def _get_fresh_actor_membership(self, actor, organization):
        if not organization.is_active:
            raise AccountPermissionDenied(
                "This account cannot manage members for the selected organization.",
                error_code="membership_admin_required",
            )
        if actor.is_superuser:
            return None
        try:
            return OrganizationMembership.objects.get(
                user=actor,
                organization=organization,
                is_active=True,
                role=OrganizationMembership.Role.ADMIN,
            )
        except OrganizationMembership.DoesNotExist as error:
            raise AccountPermissionDenied(
                "This account cannot manage members for the selected organization.",
                error_code="membership_admin_required",
            ) from error

    def _validate_final_state(
        self,
        *,
        actor,
        actor_membership,
        membership,
        final_role,
        final_is_active,
    ):
        role_changes = final_role != membership.role
        activation_changes = final_is_active != membership.is_active
        if not role_changes and not activation_changes:
            return

        if membership.is_responsable:
            raise AccountPermissionDenied(
                "Responsable status can only be changed through a controlled action.",
                error_code="responsable_membership_protected",
            )

        actor_can_manage_admins = actor.is_superuser or actor_membership.is_responsable
        target_is_self = membership.user_id == actor.id
        original_is_admin = membership.role == OrganizationMembership.Role.ADMIN
        final_is_admin = final_role == OrganizationMembership.Role.ADMIN

        if not actor_can_manage_admins:
            if target_is_self:
                if activation_changes and not final_is_active:
                    raise PermissionDenied(
                        "Vous ne pouvez pas désactiver votre propre accès."
                    )
                if role_changes and not original_is_admin:
                    raise PermissionDenied(
                        "You cannot change your own membership role."
                    )
            elif original_is_admin and (role_changes or activation_changes):
                if activation_changes and not role_changes:
                    raise PermissionDenied(
                        "Un administrateur ne peut pas désactiver un autre administrateur."
                    )
                raise AccountPermissionDenied(
                    "An ordinary Admin cannot modify another Admin membership.",
                    error_code="responsable_required",
                )

            if not original_is_admin and final_is_admin:
                raise AccountPermissionDenied(
                    "Only an institution Responsable can assign the Admin role.",
                    error_code="responsable_required",
                )

        removes_active_admin = (
            membership.is_active
            and original_is_admin
            and not (final_is_active and final_is_admin)
        )
        if removes_active_admin and not self._other_active_admin_exists(membership):
            if role_changes:
                raise PermissionDenied(
                    "Le dernier administrateur actif de cette structure ne peut pas être rétrogradé."
                )
            raise PermissionDenied(
                "Le dernier administrateur actif de cette structure ne peut pas être désactivé."
            )

    def _other_active_admin_exists(self, membership):
        return (
            OrganizationMembership.objects.filter(
                organization=membership.organization,
                is_active=True,
                role=OrganizationMembership.Role.ADMIN,
            )
            .exclude(pk=membership.pk)
            .exists()
        )

    def _validate_stored_role(self, role):
        valid_roles = {value for value, _label in OrganizationMembership.Role.choices}
        if role not in valid_roles:
            raise ValidationError({"role": "Rôle invalide."})
        return role


@method_decorator(ensure_csrf_cookie, name="dispatch")
class InstitutionResponsableRelinquishAPIView(APIView):
    """Let an active Responsable relinquish only their own status."""

    def post(self, request):
        initial_organization = get_required_active_organization_from_request(request)

        with transaction.atomic():
            organization = Organization.objects.select_for_update().get(
                pk=initial_organization.pk
            )
            actor = get_user_model().objects.get(pk=request.user.pk)
            membership = self._get_active_responsable_membership(actor, organization)
            self._ensure_another_active_responsable(membership)

            before_values = _member_audit_values(membership)
            membership.is_responsable = False
            membership.save(update_fields=["is_responsable"])
            after_values = _member_audit_values(membership)
            AuditLog.objects.create(
                organization=organization,
                user=actor,
                action=AuditLog.Action.UPDATE,
                object_type="account",
                object_id=membership.user.get_username(),
                description="Institution Responsable relinquished",
                metadata={
                    "user_id": actor.id,
                    "membership_id": membership.id,
                    "valeurs": after_values,
                    "modifications": _changed_values(before_values, after_values),
                },
            )

            membership = OrganizationMembership.objects.select_related(
                "organization",
                "user",
            ).get(pk=membership.pk)
            return Response(
                {
                    "member": _member_data(membership, current_user=actor),
                    **_account_management_capabilities(actor, organization),
                }
            )

    def _get_active_responsable_membership(self, actor, organization):
        if actor.is_superuser or not organization.is_active:
            raise AccountPermissionDenied(
                "This account is not an active institution Responsable.",
                error_code="active_responsable_required",
            )
        try:
            return OrganizationMembership.objects.select_related(
                "organization",
                "user",
            ).get(
                user=actor,
                organization=organization,
                is_active=True,
                role=OrganizationMembership.Role.ADMIN,
                is_responsable=True,
            )
        except OrganizationMembership.DoesNotExist as error:
            raise AccountPermissionDenied(
                "This account is not an active institution Responsable.",
                error_code="active_responsable_required",
            ) from error

    def _ensure_another_active_responsable(self, membership):
        if (
            not OrganizationMembership.objects.filter(
                organization=membership.organization,
                is_active=True,
                role=OrganizationMembership.Role.ADMIN,
                is_responsable=True,
            )
            .exclude(pk=membership.pk)
            .exists()
        ):
            raise AccountPermissionDenied(
                "The last active institution Responsable cannot relinquish status.",
                error_code="last_active_responsable",
            )


class PersonalAuditLogListAPIView(APIView):
    """Return the current user's supported actions in the active organization."""

    def get(self, request):
        organization = get_required_active_organization_from_request(request)
        limit, offset = parse_audit_pagination(request.query_params)
        logs_query = impactful_audit_logs(
            organization_id=organization.id,
            actor=request.user,
            exclude_technical=True,
        )
        logs, has_more = paginate_audit_logs(
            logs_query.select_related("organization", "user", "edited_by"),
            limit=limit,
            offset=offset,
        )
        logs = project_audit_zone_visibility(logs, organization_id=organization.id)
        boxes_by_code = resolve_audit_box_references(
            logs,
            organization_id=organization.id,
        )
        measurements_by_id = resolve_audit_measurements(
            logs,
            organization_id=organization.id,
        )
        subculture_children_by_log_id = resolve_audit_subculture_children(
            logs,
            organization_id=organization.id,
        )
        accounts_by_log_id = resolve_audit_accounts(
            logs,
            organization_id=organization.id,
        )
        return Response(
            {
                "results": [
                    serialize_personal_audit_log(
                        log,
                        box=boxes_by_code.get(log.object_id),
                        measurement=measurements_by_id.get(
                            (log.metadata or {}).get("measurement_id")
                            if isinstance(log.metadata, dict)
                            else None
                        ),
                        subculture_children=subculture_children_by_log_id.get(log.id),
                        account=accounts_by_log_id.get(log.id),
                    )
                    for log in logs
                ],
                "limit": limit,
                "offset": offset,
                "has_more": has_more,
                "next_offset": offset + len(logs) if has_more else None,
            }
        )


@method_decorator(ensure_csrf_cookie, name="dispatch")
class AdminAuditLogListAPIView(APIView):
    """Return recent audit trail entries for organizations administered by the user."""

    def get(self, request, pk=None):
        if not user_is_org_admin(request.user):
            raise PermissionDenied("This account cannot view the audit log.")

        limit, offset = parse_audit_pagination(request.query_params)

        organization_ids = get_active_admin_organization_ids(request)
        if not organization_ids:
            raise PermissionDenied(
                "This account cannot view the audit log for the selected organization."
            )
        logs_query = impactful_audit_logs(organization_id=organization_ids[0])

        date_filter = request.query_params.get("date", "").strip()
        if date_filter:
            selected_date = parse_date(date_filter)
            if selected_date is None:
                raise ValidationError({"date": "Date invalide."})
            logs_query = logs_query.filter(created_at__date=selected_date)

        include_options = request.query_params.get("include_options") == "1"
        include_total = request.query_params.get("include_total") == "1"
        action_options = []
        family_options = []
        if include_options:
            action_labels = dict(AuditLog.Action.choices)
            action_options = [
                {
                    "value": row["action"],
                    "label": action_labels.get(row["action"], row["action"]),
                    "count": row["count"],
                }
                for row in logs_query.values("action")
                .annotate(count=Count("id"))
                .order_by("action")
            ]
            family_counts = {
                row["business_family"]: row["count"]
                for row in logs_query.values("business_family").annotate(
                    count=Count("id")
                )
            }
            family_options = [
                {"key": family, "count": family_counts.get(family, 0)}
                for family in AUDIT_FAMILIES
            ]

        action_filter = request.query_params.get("action", "").strip()
        if action_filter:
            selected_actions = [
                action.strip() for action in action_filter.split(",") if action.strip()
            ]
            valid_actions = {value for value, _label in AuditLog.Action.choices}
            invalid_actions = [
                action for action in selected_actions if action not in valid_actions
            ]
            if invalid_actions:
                raise ValidationError({"action": "Type d'action invalide."})
            logs_query = logs_query.filter(action__in=selected_actions)

        family_filter = request.query_params.get("family", "").strip()
        if family_filter:
            selected_families = [
                family.strip() for family in family_filter.split(",") if family.strip()
            ]
            invalid_families = [
                family for family in selected_families if family not in AUDIT_FAMILIES
            ]
            if invalid_families:
                raise ValidationError({"family": "Famille d'action invalide."})
            logs_query = logs_query.filter(business_family__in=selected_families)

        logs, has_more = paginate_audit_logs(
            logs_query.select_related("organization", "user", "edited_by"),
            limit=limit,
            offset=offset,
            # edited_at remains part of the Administration compatibility contract
            # for rows produced by the legacy mutable measurement-audit behavior.
            legacy_effective_order=True,
        )
        logs = project_audit_zone_visibility(logs, organization_id=organization_ids[0])
        measurements_by_id = resolve_audit_measurements(
            logs,
            organization_id=organization_ids[0],
        )
        related_action_counts = related_measurement_action_counts(
            logs,
            organization_id=organization_ids[0],
            valid_measurement_ids=measurements_by_id.keys(),
        )
        legacy_measurements_by_key = resolve_legacy_audit_measurements(
            logs,
            organization_id=organization_ids[0],
        )
        boxes_by_code = resolve_audit_box_references(
            logs,
            organization_id=organization_ids[0],
        )
        subculture_children_by_log_id = resolve_audit_subculture_children(
            logs,
            organization_id=organization_ids[0],
        )

        accounts_by_log_id = resolve_audit_accounts(
            logs,
            organization_id=organization_ids[0],
        )
        payload = {
            "results": [
                self._serialize_log(
                    log,
                    measurements_by_id,
                    legacy_measurements_by_key,
                    boxes_by_code,
                    subculture_children_by_log_id,
                    related_action_count=related_action_counts.get(log.id, 0),
                    account=accounts_by_log_id.get(log.id),
                )
                for log in logs
            ],
            "limit": limit,
            "offset": offset,
            "has_more": has_more,
            "next_offset": offset + len(logs) if has_more else None,
        }
        if include_total:
            payload["total_count"] = logs_query.count()
        if include_options:
            payload["action_options"] = action_options
            payload["family_options"] = family_options

        return Response(payload)

    def _serialize_log(
        self,
        log,
        measurements_by_id,
        legacy_measurements_by_key,
        boxes_by_code,
        subculture_children_by_log_id,
        *,
        related_action_count=0,
        account=None,
    ):
        measurement = self._resolve_measurement(
            log,
            measurements_by_id,
            legacy_measurements_by_key,
        )
        return {
            "id": log.id,
            "created_at": log.created_at,
            "organization": log.organization.name if log.organization else None,
            "user": log.user.get_username() if log.user else None,
            # Readable actor for the history UI. The raw username stays available
            # for compatibility, but it is an opaque internal_<uuid> for accounts
            # created by the application, so it must never be displayed.
            "user_display": readable_account_label(log.user),
            "user_identity": serialize_user_identity(log.user),
            "account_identity": serialize_user_identity(account),
            "action": log.action,
            "action_label": log.get_action_display(),
            "family": log.business_family,
            "object_type": log.object_type,
            "object_id": log.object_id,
            "description": log.description,
            # Legacy mutable rows may still have a later effective_at. New
            # append-only events use their own created_at for both values.
            "effective_at": getattr(log, "effective_at", None) or log.created_at,
            "edited_at": log.edited_at,
            "edited_by": log.edited_by.get_username() if log.edited_by else None,
            "edited_by_display": readable_account_label(log.edited_by),
            "edited_by_identity": serialize_user_identity(log.edited_by),
            "metadata": self._enriched_metadata(log, measurement),
            "business_details": serialize_business_details(
                log,
                measurement=measurement,
                subculture_children=subculture_children_by_log_id.get(log.id),
            ),
            "box_reference": serialize_box_reference(boxes_by_code.get(log.object_id)),
            "context": serialize_audit_context(
                log,
                measurement=measurement,
                subculture_children=subculture_children_by_log_id.get(log.id),
            ),
            # Lets the history open the measurement itself for correction,
            # instead of sending the user off to the box sheet.
            "editable_measurement": self._editable_measurement(log, measurement),
            "related_action_count": related_action_count,
        }

    @staticmethod
    def _explicit_measurement_id(log):
        metadata = log.metadata if isinstance(log.metadata, dict) else {}
        measurement_id = metadata.get("measurement_id")
        if type(measurement_id) is int and measurement_id > 0:
            return measurement_id
        return None

    def _resolve_measurement(
        self,
        log,
        measurements_by_id,
        legacy_measurements_by_key,
    ):
        metadata = log.metadata if isinstance(log.metadata, dict) else {}
        if "measurement_id" in metadata:
            measurement_id = metadata["measurement_id"]
            if type(measurement_id) is not int or measurement_id <= 0:
                return None
            return measurements_by_id.get(measurement_id)
        return legacy_measurements_by_key.get(legacy_measurement_lookup_key(log))

    def _editable_measurement(self, log, measurement):
        """Only a real measurement entry may be corrected from the history.

        Exports, transfers, account changes and the like are never editable
        here. The date-matching fallback used to enrich the display is not
        trusted for this: an export mentioning a date could otherwise be tied to
        an unrelated measurement. An explicit measurement_id is required.
        """
        if measurement is None:
            return None

        if log.action not in {AuditLog.Action.ENTRY, AuditLog.Action.UPDATE}:
            return None

        metadata = log.metadata if isinstance(log.metadata, dict) else {}
        if metadata.get("measurement_id") != measurement.id:
            return None
        return {
            "id": measurement.id,
            "box_id": measurement.box_id,
            "box_code": measurement.box.global_code,
            "measured_on": measurement.measured_on.isoformat(),
            "polyp_count": measurement.polyp_count,
            "ephyrae_count": measurement.ephyrae_count,
            "salinity_psu": (
                str(measurement.salinity_psu)
                if measurement.salinity_psu is not None
                else ""
            ),
            "notes": measurement.notes or "",
        }

    def _enriched_metadata(self, log, measurement):
        metadata = dict(log.metadata or {})
        if measurement is None:
            # Do not expose an explicit foreign, deleted, or otherwise invalid
            # measurement reference from the institution-scoped response.
            metadata.pop("measurement_id", None)
        if "valeurs" in metadata:
            return metadata

        if measurement is not None:
            metadata["valeurs"] = {
                "date": measurement.measured_on.isoformat(),
                "polypes": measurement.polyp_count,
                "ephyrules": measurement.ephyrae_count,
                "strobiles": measurement.strobila_count,
                "salinite_psu": str(measurement.salinity_psu)
                if measurement.salinity_psu is not None
                else None,
                "statut_culture": measurement.culture_status,
                "a_verifier": measurement.needs_attention,
                "note": measurement.notes,
            }
        return metadata


class AdminAuditLogLinkedAPIView(AdminAuditLogListAPIView):
    """Return one complete structured measurement audit chain."""

    def get(self, request, pk=None):
        if pk is None:
            raise Http404
        if not user_is_org_admin(request.user):
            raise PermissionDenied("This account cannot view the audit log.")

        organization_ids = get_active_admin_organization_ids(request)
        if not organization_ids:
            raise PermissionDenied(
                "This account cannot view the audit log for the selected organization."
            )
        organization_id = organization_ids[0]
        root = get_object_or_404(
            impactful_audit_logs(organization_id=organization_id).select_related(
                "organization",
                "user",
                "edited_by",
            ),
            pk=pk,
        )
        measurement_id = self._explicit_measurement_id(root)
        if (
            root.action not in {AuditLog.Action.ENTRY, AuditLog.Action.UPDATE}
            or root.business_family != "measurements"
            or measurement_id is None
        ):
            raise Http404

        measurements_by_id = resolve_audit_measurements(
            [root],
            organization_id=organization_id,
        )
        measurement = measurements_by_id.get(measurement_id)
        if measurement is None:
            raise Http404

        logs = list(
            impactful_audit_logs(organization_id=organization_id)
            .filter(
                action__in=(AuditLog.Action.ENTRY, AuditLog.Action.UPDATE),
                business_family="measurements",
                metadata__measurement_id=measurement_id,
            )
            .select_related("organization", "user", "edited_by")
            .order_by("created_at", "id")
        )
        boxes_by_code = resolve_audit_box_references(
            logs,
            organization_id=organization_id,
        )
        related_action_count = max(len(logs) - 1, 0)
        logs = project_audit_zone_visibility(logs, organization_id=organization_id)
        return Response(
            {
                "results": [
                    self._serialize_log(
                        log,
                        measurements_by_id,
                        {},
                        boxes_by_code,
                        {},
                        related_action_count=related_action_count,
                    )
                    for log in logs
                ]
            }
        )
