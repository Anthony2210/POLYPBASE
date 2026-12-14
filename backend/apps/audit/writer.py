"""Preparation boundary for future catalogue-backed audit writers."""

from django.core.exceptions import ValidationError

from .catalogue import validate_action_facts


def prepare_audit_action(code, *, action, object_type, facts):
    """Copy validated facts into an envelope for the caller's existing transaction.

    The caller must authorize and resolve all references in the active institution
    before preparing facts. This helper makes no queries or writes and does not
    replace descriptions or compatibility metadata.
    """
    try:
        version = validate_action_facts(
            code, action=action, object_type=object_type, facts=facts
        )
    except ValueError as exc:
        raise ValidationError(str(exc)) from exc
    return {"code": code, "fact_schema_version": version, "facts": dict(facts)}
