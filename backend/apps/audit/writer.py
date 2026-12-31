"""Preparation and writing boundaries for catalogue-backed audit events."""

from django.contrib.auth import get_user_model
from django.core.exceptions import ValidationError

from apps.accounts.identity import full_user_display_name
from apps.cultures.models import ThermalZone
from apps.measurements.models import Probe
from apps.taxonomy.models import InstitutionSpecies, Species, Strain

from .catalogue import _ResolvedLabel, _safe_text, validate_action_facts
from .models import AuditLog


ACCOUNT_SECURITY_DESCRIPTIONS = {
    "password_link_requested": "Password change link requested from Profile",
    "password_reset": "Password changed using an emailed link",
    "account_session_closed": "Account session closed from Profile",
    "other_account_sessions_closed": "Other account sessions closed from Profile",
}


def _loaded_text(instance, field):
    # Do not let a deferred field turn fact preparation into a database lookup.
    value = instance.__dict__.get(field)
    if _safe_text(value) and len(value) <= instance._meta.get_field(field).max_length:
        return value.strip()
    return None


def resolve_person_fact(user):
    """Take both names from a caller-authorized, resolved user; never use a fallback."""
    if not isinstance(user, get_user_model()) or user._state.adding or user.pk is None:
        return None
    first_name = _loaded_text(user, "first_name")
    last_name = _loaded_text(user, "last_name")
    if first_name is not None and last_name is not None:
        return _ResolvedLabel("person", full_user_display_name(user))
    return None


def _model_label(instance, model, field, kind):
    if isinstance(instance, model):
        value = _loaded_text(instance, field)
        if value is not None:
            return _ResolvedLabel(kind, value)
    return None


def resolve_species_fact(species):
    """Take the scientific name from the authorized reference or institutional row."""
    return _model_label(
        species, (Species, InstitutionSpecies), "scientific_name", "species"
    )


def resolve_location_fact(zone):
    """Take the name of the authorized zone, excluding its notes and institution."""
    return _model_label(zone, ThermalZone, "name", "location")


def resolve_probe_fact(probe):
    """Take the public code, not the serial or free-text location of the probe."""
    return _model_label(probe, Probe, "code", "probe_code")


def resolve_strain_fact(strain):
    """Take the stored code without applying new-allocation rules to legacy strains."""
    return _model_label(strain, Strain, "code", "strain_code")


def prepare_audit_action(code, *, action, object_type, facts):
    """Copy validated facts into an envelope for the caller's existing transaction.

    The caller must authorize and resolve all references in the active institution
    before preparing facts. Use the resolvers above for model labels and omit
    unavailable optional facts. This helper makes no queries or writes and does
    not replace descriptions or compatibility metadata.
    """
    try:
        version, validated = validate_action_facts(
            code, action=action, object_type=object_type, facts=facts
        )
    except ValueError as exc:
        raise ValidationError(str(exc)) from exc
    return {
        "code": str.__str__(code),
        "fact_schema_version": version,
        "facts": validated,
    }


def write_box_movement_inserted(*, box, actor, metadata):
    """Record and project the scoped movement receipt in its domain transaction."""
    from .journal_projection import ensure_journal_projections

    code = "box_movement_inserted"
    action = AuditLog.Action.UPDATE
    envelope = prepare_audit_action(
        code, action=action, object_type="box", facts={"boxCode": box.global_code}
    )
    audit = AuditLog.objects.create(
        organization_id=box.organization_id,
        user=actor,
        action=action,
        object_type="box",
        object_id=box.global_code,
        description=f"Past box movement recorded: {box.global_code}",
        metadata={
            **metadata,
            "event": code,
            "box_id": box.pk,
            "catalogue_action": envelope,
        },
    )
    if (
        ensure_journal_projections(
            organization_id=box.organization_id, actor=actor, audit_ids=[audit.pk]
        )
        != 1
    ):
        raise RuntimeError(
            "The inserted movement could not be projected into the audit journal."
        )
    return audit


def write_box_donation_action(
    code,
    *,
    organization,
    actor,
    action,
    proposal_id,
    description,
    facts,
    metadata,
):
    """Record one catalogue-validated donation proposal step audit row."""
    envelope = prepare_audit_action(
        code,
        action=action,
        object_type="box_donation_proposal",
        facts=facts,
    )
    return AuditLog.objects.create(
        organization=organization,
        user=actor,
        action=action,
        object_type="box_donation_proposal",
        object_id=str(proposal_id),
        description=description,
        metadata={
            **metadata,
            "event": code,
            "catalogue_action": envelope,
        },
    )


def write_institution_created(*, organization, actor):
    """Record the catalogue-validated institution creation audit row.

    Call inside the same transaction that inserts ``organization``. Records
    only non-personal institutional fields (name, city, country, time zone)
    plus the actor foreign key so the journal attributes the creation without
    creating a membership.
    """
    code = "institution_created"
    action = AuditLog.Action.CREATION
    envelope = prepare_audit_action(
        code,
        action=action,
        object_type="organization",
        facts={},
    )
    return AuditLog.objects.create(
        organization=organization,
        user=actor,
        action=action,
        object_type="organization",
        object_id=str(organization.pk),
        description="Institution created",
        metadata={
            "event": code,
            "catalogue_action": envelope,
            "valeurs": {
                "nom": organization.name,
                "ville": organization.city,
                "pays": organization.country,
                "time_zone": organization.time_zone,
            },
        },
    )


def write_reconstructed_movement_import(receipt, *, actor):
    """Record the validated import receipt in the caller's locked transaction."""
    code = "reconstructed_movements_imported"
    action = AuditLog.Action.IMPORT
    object_type = AuditLog.RECONSTRUCTED_MOVEMENT_IMPORT
    envelope = prepare_audit_action(
        code, action=action, object_type=object_type, facts={}
    )
    return AuditLog.objects.create(
        organization_id=receipt.organization_id,
        user=actor,
        action=action,
        object_type=object_type,
        object_id=str(receipt.pk),
        description="Reconstructed box movements imported",
        metadata={
            "catalogue_action": envelope,
            "policy": receipt.policy,
            "fingerprint": receipt.fingerprint,
            "counts": receipt.counts,
        },
    )


def write_account_security_action(code, *, actor):
    """Record an account-only event without request, credential or device details.

    Call inside the same transaction for password changes and session revocations.
    Profile link requests attest to queue acceptance, not email delivery.
    """
    description = ACCOUNT_SECURITY_DESCRIPTIONS[code]
    envelope = prepare_audit_action(
        code, action=AuditLog.Action.UPDATE, object_type="account", facts={}
    )
    return AuditLog.objects.create(
        user=actor,
        action=AuditLog.Action.UPDATE,
        object_type="account",
        description=description,
        metadata={"catalogue_action": envelope},
    )


def write_institution_creator_privilege_action(*, granted, target_user, actor):
    """Record granting or revoking the invisible platform institution-creation privilege.

    Written with ``organization=None`` and excluded from all institution
    journals. Never stores email addresses or secrets.
    """
    code = (
        "institution_creator_privilege_granted"
        if granted
        else "institution_creator_privilege_revoked"
    )
    description = (
        "Institution creation privilege granted"
        if granted
        else "Institution creation privilege revoked"
    )
    action = AuditLog.Action.UPDATE
    envelope = prepare_audit_action(
        code, action=action, object_type="account", facts={}
    )
    return AuditLog.objects.create(
        organization=None,
        user=actor,
        action=action,
        object_type="account",
        object_id=str(target_user.pk),
        description=description,
        metadata={
            "event": code,
            "catalogue_action": envelope,
            "target_user_id": target_user.pk,
            "can_create_institutions": bool(granted),
        },
    )


def write_institution_invitation_action(
    code,
    *,
    organization,
    actor,
    action,
    invitation_id,
    description,
    facts=None,
    metadata=None,
):
    """Record one catalogue-validated institution Responsable invitation event.

    Callers must never pass email addresses, links, tokens, or email languages
    in ``facts`` or ``metadata``.
    """
    envelope = prepare_audit_action(
        code,
        action=action,
        object_type="institution_invitation",
        facts={} if facts is None else facts,
    )
    return AuditLog.objects.create(
        organization=organization,
        user=actor,
        action=action,
        object_type="institution_invitation",
        object_id=str(invitation_id),
        description=description,
        metadata={
            **(metadata or {}),
            "event": code,
            "catalogue_action": envelope,
        },
    )
