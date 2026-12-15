"""Authorized editing of an existing institutional Strain (Administration).

An institution administrator may update descriptive and acquisition metadata on
an owned Strain of the active institution without changing its Species,
biological provenance (country, location, BBB), Strain code, Strain number,
local/global identity, or any Box or biological record.

Concurrency is guarded with row locking and compare-and-swap on
``Strain.revision``. A shared ``Origin`` row (referenced by another Strain or
any Box) is copied on write so no other record is ever mutated silently.
"""

from datetime import date, datetime

from django.conf import settings
from django.db import models, transaction

from apps.audit.models import AuditLog
from apps.audit.writer import prepare_audit_action, resolve_strain_fact
from apps.cultures.models import Box
from apps.organizations.models import Organization

from .institution_species_services import (
    InstitutionSpeciesConflict,
    InstitutionSpeciesInvalid,
    InstitutionSpeciesNotFound,
    require_institution_admin,
)
from .institution_strain_serializers import (
    ACQUISITION_TYPES,
    TEXT_MAX_LENGTH,
    _clean_coordinate,
    _clean_text,
)
from .models import Origin, Strain, StrainTranslation
from .scoping import eligible_strains

EDIT_FIELDS = frozenset(
    {
        "expected_revision",
        "language",
        "name",
        "description",
        "acquisition_type",
        "donor_institution",
        "acquisition_date",
        "latitude",
        "longitude",
        "notes",
    }
)
# Allow the four current creation acquisition types plus legacy recorded types
# so editing unrelated fields on an older Strain never loses its recorded type.
EDITABLE_ACQUISITION_TYPES = (
    *ACQUISITION_TYPES,
    Origin.SourceType.REPRODUCTION,
    Origin.SourceType.EXCHANGE,
)
MULTILINE_MAX_LENGTH = 2000


def _clean_multiline(value, errors, field, *, max_length=MULTILINE_MAX_LENGTH):
    if value is None:
        return ""
    if not isinstance(value, str) or "\x00" in value:
        errors[field] = ["invalid"]
        return ""
    cleaned = value.strip()
    if len(cleaned) > max_length:
        errors[field] = ["too_long"]
    return cleaned


def _clean_date(value, errors, field):
    if value is None or value == "":
        return None
    if isinstance(value, date) and not isinstance(value, datetime):
        return value
    if not isinstance(value, str):
        errors[field] = ["invalid"]
        return None
    text = value.strip()
    if not text:
        return None
    if len(text) != 10:
        errors[field] = ["invalid"]
        return None
    try:
        return date.fromisoformat(text)
    except ValueError:
        errors[field] = ["invalid"]
        return None


def clean_strain_edit(data):
    """Validate and normalize a Strain edit PATCH payload."""
    if not isinstance(data, dict):
        raise InstitutionSpeciesInvalid({"non_field_errors": ["invalid"]})

    errors = {field: ["not_allowed"] for field in sorted(set(data) - EDIT_FIELDS)}
    provided = set(data) & EDIT_FIELDS

    if "expected_revision" not in data:
        errors["expected_revision"] = ["required"]
        expected_revision = None
    else:
        raw_revision = data["expected_revision"]
        if type(raw_revision) is not int or raw_revision < 1:
            errors["expected_revision"] = ["invalid"]
            expected_revision = None
        else:
            expected_revision = raw_revision

    cleaned = {"expected_revision": expected_revision}
    allowed_languages = {code for code, _label in settings.LANGUAGES}

    has_translation_field = "name" in provided or "description" in provided
    if "language" in provided and data["language"] is not None:
        language = data["language"]
        if not isinstance(language, str) or language not in allowed_languages:
            errors["language"] = ["invalid"]
            language = None
        cleaned["language"] = language
    elif has_translation_field:
        errors["language"] = ["required"]
        cleaned["language"] = None
    else:
        cleaned["language"] = None

    if "name" in provided:
        cleaned["name"] = _clean_text(
            data["name"], errors, "name", max_length=TEXT_MAX_LENGTH
        )
    if "description" in provided:
        cleaned["description"] = _clean_multiline(
            data["description"], errors, "description"
        )
    if "notes" in provided:
        cleaned["notes"] = _clean_multiline(data["notes"], errors, "notes")

    if "acquisition_type" in provided:
        acquisition = data["acquisition_type"]
        if acquisition in (None, ""):
            cleaned["acquisition_type"] = None
        elif acquisition not in EDITABLE_ACQUISITION_TYPES:
            errors["acquisition_type"] = ["invalid"]
            cleaned["acquisition_type"] = None
        else:
            cleaned["acquisition_type"] = str(acquisition)

    if "donor_institution" in provided:
        cleaned["donor_institution"] = _clean_text(
            data["donor_institution"],
            errors,
            "donor_institution",
            max_length=TEXT_MAX_LENGTH,
        )

    if "acquisition_date" in provided:
        cleaned["acquisition_date"] = _clean_date(
            data["acquisition_date"], errors, "acquisition_date"
        )

    if "latitude" in provided:
        cleaned["latitude"] = _clean_coordinate(
            data["latitude"], errors, "latitude", 90
        )
    if "longitude" in provided:
        cleaned["longitude"] = _clean_coordinate(
            data["longitude"], errors, "longitude", 180
        )

    if errors:
        raise InstitutionSpeciesInvalid(errors)

    return cleaned, provided


def _format_decimal(value):
    return str(value) if value is not None else None


def _format_date(value):
    return value.isoformat() if value is not None else None


def update_institution_strain(*, user, organization, strain_id, data):
    """Update editable metadata of an owned Strain; return ``(strain, changed)``."""
    require_institution_admin(user, organization)
    cleaned, provided = clean_strain_edit(data)
    expected_revision = cleaned["expected_revision"]
    language = cleaned["language"]

    with transaction.atomic():
        locked = Organization.objects.select_for_update().get(pk=organization.pk)
        require_institution_admin(user, locked)

        # Resolve through eligible_strains and require ownership by this institution.
        if (
            not eligible_strains(locked)
            .filter(pk=strain_id, organization_id=locked.pk)
            .exists()
        ):
            raise InstitutionSpeciesNotFound()

        strain = (
            Strain.objects.select_for_update()
            .filter(pk=strain_id, organization_id=locked.pk)
            .first()
        )
        if strain is None:
            raise InstitutionSpeciesNotFound()

        if strain.revision != expected_revision:
            raise InstitutionSpeciesConflict("stale_revision", revision=strain.revision)

        origin = (
            Origin.objects.select_for_update().get(pk=strain.origin_id)
            if strain.origin_id is not None
            else None
        )

        # Effective current vs. proposed values.
        current_notes = strain.notes or ""
        new_notes = cleaned["notes"] if "notes" in provided else current_notes

        has_translation_input = "name" in provided or "description" in provided
        existing_tr = (
            StrainTranslation.objects.select_for_update()
            .filter(strain=strain, language_code=language)
            .first()
            if has_translation_input
            else None
        )
        current_name = existing_tr.name if existing_tr else ""
        current_description = existing_tr.description if existing_tr else ""
        new_name = (cleaned["name"] or "") if "name" in provided else current_name
        new_description = (
            cleaned["description"] if "description" in provided else current_description
        )

        current_acq = (
            None
            if origin is None or origin.source_type == Origin.SourceType.UNKNOWN
            else origin.source_type
        )
        current_donor = (origin.origin_institution_name or None) if origin else None
        current_date = origin.event_date if origin else None
        current_lat = origin.latitude if origin else None
        current_lon = origin.longitude if origin else None

        new_acq = (
            cleaned["acquisition_type"]
            if "acquisition_type" in provided
            else current_acq
        )
        new_donor = (
            cleaned["donor_institution"]
            if "donor_institution" in provided
            else current_donor
        )
        new_date = (
            cleaned["acquisition_date"]
            if "acquisition_date" in provided
            else current_date
        )
        new_lat = cleaned["latitude"] if "latitude" in provided else current_lat
        new_lon = cleaned["longitude"] if "longitude" in provided else current_lon

        # Cross-field validation on effective state.
        cross_errors = {}
        if ("latitude" in provided or "longitude" in provided) and (
            (new_lat is None) != (new_lon is None)
        ):
            cross_errors["latitude" if new_lat is None else "longitude"] = [
                "required_pair"
            ]
        if (
            ("donor_institution" in provided or "acquisition_type" in provided)
            and new_donor is not None
            and new_acq != Origin.SourceType.DONATION
        ):
            cross_errors["donor_institution"] = ["donation_only"]
        if cross_errors:
            raise InstitutionSpeciesInvalid(cross_errors)

        # Compute actual changes.
        changes = {}
        if has_translation_input:
            if current_name != new_name:
                changes["name"] = {
                    "old": current_name or None,
                    "new": new_name or None,
                }
            if current_description != new_description:
                changes["description"] = {
                    "old": current_description or None,
                    "new": new_description or None,
                }
        if current_acq != new_acq:
            changes["acquisition_type"] = {"old": current_acq, "new": new_acq}
        if current_donor != new_donor:
            changes["donor_institution"] = {"old": current_donor, "new": new_donor}
        if current_date != new_date:
            changes["acquisition_date"] = {
                "old": _format_date(current_date),
                "new": _format_date(new_date),
            }
        if current_lat != new_lat:
            changes["latitude"] = {
                "old": _format_decimal(current_lat),
                "new": _format_decimal(new_lat),
            }
        if current_lon != new_lon:
            changes["longitude"] = {
                "old": _format_decimal(current_lon),
                "new": _format_decimal(new_lon),
            }
        if current_notes != new_notes:
            changes["notes"] = {
                "old": current_notes or None,
                "new": new_notes or None,
            }

        if not changes:
            return strain, False

        origin_changed = any(
            field in changes
            for field in (
                "acquisition_type",
                "donor_institution",
                "acquisition_date",
                "latitude",
                "longitude",
            )
        )
        translation_changed = "name" in changes or "description" in changes

        new_origin = origin
        should_delete_old_origin = False
        if origin_changed:
            is_shared = origin is not None and (
                Strain.objects.filter(origin_id=origin.pk)
                .exclude(pk=strain.pk)
                .exists()
                or Box.objects.filter(origin_id=origin.pk).exists()
            )
            has_other_origin_data = origin is not None and bool(
                origin.description
                or origin.partner_institution_id
                or origin.technicians
                or origin.technique
            )
            has_edited_origin_data = any(
                value is not None
                for value in (new_acq, new_donor, new_date, new_lat, new_lon)
            )
            if not has_edited_origin_data and not has_other_origin_data:
                new_origin = None
                should_delete_old_origin = origin is not None and not is_shared
            elif origin is None or is_shared:
                # Copy-on-write when shared so no other Strain or Box is altered.
                new_origin = Origin.objects.create(
                    source_type=new_acq or Origin.SourceType.UNKNOWN,
                    event_date=new_date,
                    description=origin.description if origin else "",
                    origin_institution_name=new_donor or "",
                    partner_institution_id=(
                        origin.partner_institution_id if origin else None
                    ),
                    latitude=new_lat,
                    longitude=new_lon,
                    technicians=origin.technicians if origin else "",
                    technique=origin.technique if origin else "",
                )
            else:
                origin.source_type = new_acq or Origin.SourceType.UNKNOWN
                origin.event_date = new_date
                origin.origin_institution_name = new_donor or ""
                origin.latitude = new_lat
                origin.longitude = new_lon
                origin.save(
                    update_fields=[
                        "source_type",
                        "event_date",
                        "origin_institution_name",
                        "latitude",
                        "longitude",
                    ]
                )
                new_origin = origin

        updated = Strain.objects.filter(
            pk=strain.pk,
            organization_id=locked.pk,
            revision=expected_revision,
        ).update(
            notes=new_notes,
            origin=new_origin,
            revision=models.F("revision") + 1,
        )
        if updated != 1:
            current_revision = (
                Strain.objects.filter(pk=strain.pk)
                .values_list("revision", flat=True)
                .first()
            )
            raise InstitutionSpeciesConflict(
                "stale_revision", revision=current_revision
            )

        if should_delete_old_origin and origin is not None:
            origin.delete()

        if translation_changed:
            if not new_name and not new_description:
                if existing_tr is not None:
                    existing_tr.delete()
            elif existing_tr is not None:
                existing_tr.name = new_name
                existing_tr.description = new_description
                existing_tr.save(update_fields=["name", "description"])
            else:
                StrainTranslation.objects.create(
                    strain=strain,
                    language_code=language,
                    name=new_name,
                    description=new_description,
                )

        strain.refresh_from_db()

        prepare_audit_action(
            "strain_updated",
            action=AuditLog.Action.UPDATE,
            object_type="strain",
            facts={"strain": resolve_strain_fact(strain)},
        )
        metadata = {
            "event": "strain_updated",
            "strain_id": strain.pk,
            "species_id": strain.species_id,
            "code": strain.code,
            "revision": strain.revision,
            "changes": changes,
        }
        if translation_changed:
            metadata["language"] = language
        AuditLog.objects.create(
            organization=locked,
            user=user,
            action=AuditLog.Action.UPDATE,
            object_type="strain",
            object_id=str(strain.pk),
            description=f"Strain updated: {strain.code}",
            metadata=metadata,
        )

    return strain, True
