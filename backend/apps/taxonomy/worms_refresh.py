"""Check an institution Species against WoRMS and apply a confirmed accepted name.

One profile at a time, Admin only, in the active institution. ``check`` reads
WoRMS for the stored AphiaID and never writes. ``apply`` takes the name and
AphiaID the Admin confirmed, re-reads WoRMS on the server, and only then swaps
the profile's name and AphiaID under its revision, records the replaced name and
audits old and new values in one transaction.

Never modified here: the shared ``Species`` reference, the AAA code assignment,
Strains, Boxes, records and every identifier. A code change is only suggested,
through the advisory, read-only code-change preview.

Network calls to WoRMS happen before any transaction or row lock is opened.
"""

import logging

from django.db import IntegrityError, transaction
from django.utils import timezone

from apps.audit.models import AuditLog
from apps.audit.writer import prepare_audit_action, resolve_species_fact
from apps.organizations.models import Organization

from . import worms
from .institution_species_services import (
    InstitutionSpeciesConflict,
    InstitutionSpeciesInvalid,
    InstitutionSpeciesNotFound,
    WormsReferenceUnavailable,
    _audit,
    _check_fields,
    _clean_aphia_id,
    _clean_name,
    _stale,
    check_profile_identity_free,
    require_institution_admin,
)
from .models import (
    InstitutionSpecies,
    InstitutionSpeciesPreviousName,
    OrganizationSpeciesCode,
)
from .species_code_change import plan_species_code_change
from .species_codes import SpeciesCodeError, _is_safe, candidate_codes
from .species_names import normalize_scientific_name

AUDIT_ACTION_CODE = "institution_species_worms_name_updated"
AUDIT_DESCRIPTION_PREFIX = "Institution species name updated from WoRMS: "
APPLY_FIELDS = frozenset({"expected_revision", "scientific_name", "worms_aphia_id"})

UNCHANGED = "unchanged"
NEW_ACCEPTED_NAME = "new_accepted_name"
NOT_FOUND = "not_found"
NO_ACCEPTED_NAME = "no_accepted_name"

logger = logging.getLogger(__name__)


def _scoped_profile(organization, pk):
    profile = (
        InstitutionSpecies.objects.for_organization(organization).filter(pk=pk).first()
    )
    if profile is None:
        raise InstitutionSpeciesNotFound()
    return profile


def _fetch(aphia_id):
    """The stored record, or None when WoRMS has no such record."""
    try:
        record = worms.get_record(aphia_id)
    except worms.WormsError as error:
        raise WormsReferenceUnavailable() from error
    if record is not None and record["aphia_id"] != aphia_id:
        raise WormsReferenceUnavailable() from worms.WormsInvalidResponse()
    return record


def _accepted(record):
    """(AphiaID, name, authority) WoRMS accepts for this record, or None."""
    if not record["valid_aphia_id"] or not record["valid_name"]:
        return None
    return (
        record["valid_aphia_id"],
        normalize_scientific_name(record["valid_name"]),
        record["valid_authority"],
    )


def check_worms_name(*, user, organization, pk):
    """Compare the stored name with WoRMS's accepted name; write nothing."""
    require_institution_admin(user, organization)
    profile = _scoped_profile(organization, pk)
    if profile.worms_aphia_id is None:
        raise InstitutionSpeciesConflict("worms_reference_missing")
    current = {
        "scientific_name": profile.scientific_name,
        "worms_aphia_id": profile.worms_aphia_id,
    }
    result = {
        "institution_species_id": profile.pk,
        "revision": profile.revision,
        "current": current,
    }
    record = _fetch(profile.worms_aphia_id)
    if record is None:
        return {**result, "status": NOT_FOUND}
    accepted = _accepted(record)
    if accepted is None:
        return {**result, "status": NO_ACCEPTED_NAME, "worms_status": record["status"]}
    aphia_id, name, authority = accepted
    if aphia_id == profile.worms_aphia_id and name == profile.scientific_name:
        return {**result, "status": UNCHANGED}
    return {
        **result,
        "status": NEW_ACCEPTED_NAME,
        "worms_status": record["status"],
        "unaccept_reason": record["unaccept_reason"],
        "accepted": {
            "scientific_name": name,
            "worms_aphia_id": aphia_id,
            "authority": authority,
            "worms_url": worms.record_url(aphia_id),
        },
    }


def _clean_apply(data):
    _check_fields(data, APPLY_FIELDS, APPLY_FIELDS)
    errors = {}
    revision = data["expected_revision"]
    if isinstance(revision, bool) or not isinstance(revision, int) or revision < 1:
        errors["expected_revision"] = ["invalid_revision"]
    name = _clean_name(data["scientific_name"], errors)
    aphia_id = _clean_aphia_id(data["worms_aphia_id"], errors)
    if aphia_id is None and "worms_aphia_id" not in errors:
        errors["worms_aphia_id"] = ["required"]
    if errors:
        raise InstitutionSpeciesInvalid(errors)
    return revision, name, aphia_id


def _confirm_with_worms(stored_aphia_id, name, aphia_id):
    """Re-read WoRMS: the confirmed name must still be its accepted name.

    Also checks the accepted record itself (species level, own name), as for
    any reference an Admin selects.
    """
    record = _fetch(stored_aphia_id)
    if record is None:
        raise InstitutionSpeciesConflict("worms_reference_not_found")
    accepted = _accepted(record)
    if accepted is None or accepted[:2] != (aphia_id, name):
        raise InstitutionSpeciesConflict("worms_proposal_outdated")
    try:
        worms.verify_species_reference(aphia_id, name)
    except worms.WormsReferenceRejected as rejection:
        raise InstitutionSpeciesConflict(rejection.code) from None
    except worms.WormsError as error:
        raise WormsReferenceUnavailable() from error


def apply_worms_name(*, user, organization, pk, data):
    """Apply the confirmed WoRMS accepted name; return (profile, previous name row)."""
    require_institution_admin(user, organization)
    expected_revision, name, aphia_id = _clean_apply(data)
    current = _scoped_profile(organization, pk)
    if current.revision != expected_revision:
        raise _stale(current.revision)
    stored_aphia_id = current.worms_aphia_id
    if stored_aphia_id is None:
        raise InstitutionSpeciesConflict("worms_reference_missing")
    if name == current.scientific_name and aphia_id == stored_aphia_id:
        raise InstitutionSpeciesConflict("worms_name_unchanged")
    _confirm_with_worms(stored_aphia_id, name, aphia_id)

    with transaction.atomic():
        locked = Organization.objects.select_for_update().get(pk=organization.pk)
        require_institution_admin(user, locked)
        profiles = InstitutionSpecies.objects.for_organization(locked)
        before = profiles.select_for_update().filter(pk=pk).first()
        if before is None:
            raise InstitutionSpeciesNotFound()
        # The WoRMS answer was for this exact state; anything else is stale.
        if (
            before.revision != expected_revision
            or before.worms_aphia_id != stored_aphia_id
        ):
            raise _stale(before.revision)
        check_profile_identity_free(locked, before, name, aphia_id)
        try:
            with transaction.atomic():
                updated = InstitutionSpecies.objects.compare_and_swap(
                    organization=locked,
                    pk=pk,
                    expected_revision=expected_revision,
                    scientific_name=name,
                    worms_aphia_id=aphia_id,
                )
        except IntegrityError:
            raise InstitutionSpeciesConflict(
                "institution_species_name_exists"
            ) from None
        if updated != 1:
            raise _stale(
                profiles.filter(pk=pk).values_list("revision", flat=True).first()
            )
        after = profiles.get(pk=pk)
        previous = InstitutionSpeciesPreviousName.objects.create(
            institution_species=after,
            scientific_name=before.scientific_name,
            worms_aphia_id=before.worms_aphia_id,
            revision=before.revision,
            replaced_at=timezone.now(),
        )
        species_fact = resolve_species_fact(after)
        envelope = prepare_audit_action(
            AUDIT_ACTION_CODE,
            action=AuditLog.Action.UPDATE,
            object_type="institution_species",
            facts={"species": species_fact} if species_fact else {},
        )
        _audit(
            organization=locked,
            user=user,
            action=AuditLog.Action.UPDATE,
            object_type="institution_species",
            object_id=after.pk,
            description=f"{AUDIT_DESCRIPTION_PREFIX}{after.scientific_name}",
            metadata={
                "event": envelope["code"],
                "source": "worms_accepted_name",
                "species_id": after.species_id,
                "institution_species_id": after.pk,
                "previous_name_id": previous.pk,
                "revision": {"before": before.revision, "after": after.revision},
                "changes": {
                    field: {
                        "before": getattr(before, field),
                        "after": getattr(after, field),
                    }
                    for field in ("scientific_name", "worms_aphia_id")
                    if getattr(before, field) != getattr(after, field)
                },
            },
        )
    return after, previous


def code_change_suggestion(*, user, organization, profile):
    """Advisory AAA suggestion after a name change; reads only, never applies.

    Called after the name change has committed, so it must never turn that
    success into an error: any failure is logged and yields no suggestion.
    """
    try:
        return _code_change_suggestion(
            user=user, organization=organization, profile=profile
        )
    except Exception:
        logger.exception(
            "Species code-change suggestion failed for institution species %s "
            "in organization %s",
            profile.pk,
            organization.pk,
        )
        return None


def _code_change_suggestion(*, user, organization, profile):
    """The suggestion itself; see ``code_change_suggestion``.

    None when there is no current code, when it already derives from the new
    name, or when the new name yields no safe candidate. Otherwise the first
    candidate a new registration could use, with the read-only preview's
    feasibility. The Admin decides; nothing is reserved.
    """
    assignment = OrganizationSpeciesCode.objects.filter(
        organization=organization,
        species_id=profile.species_id,
    ).first()
    if assignment is None:
        return None
    try:
        candidates = candidate_codes(profile.scientific_name)
    except SpeciesCodeError:
        return None
    if assignment.code in candidates:
        return None
    species = profile.species
    proposed = next(
        (code for code in candidates if _is_safe(code, organization, species)), None
    )
    if proposed is None:
        return None
    try:
        plan = plan_species_code_change(
            user=user,
            organization=organization,
            profile_pk=profile.pk,
            proposed_code=proposed,
        )
    except (InstitutionSpeciesInvalid, InstitutionSpeciesNotFound):
        return None
    return {
        "current_code": assignment.code,
        "proposed_code": proposed,
        "feasible": plan["feasible"],
        "strains_to_rename": plan["summary"].get("strains_to_rename"),
        "boxes_to_rename": plan["summary"].get("boxes_to_rename"),
        "advisory_only": True,
    }
