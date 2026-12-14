"""Preparation boundary for future catalogue-backed audit writers."""

from django.contrib.auth import get_user_model
from django.core.exceptions import ValidationError

from apps.accounts.identity import full_user_display_name
from apps.cultures.models import ThermalZone
from apps.measurements.models import Probe
from apps.taxonomy.models import InstitutionSpecies, Species, Strain

from .catalogue import _ResolvedLabel, _safe_text, validate_action_facts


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
