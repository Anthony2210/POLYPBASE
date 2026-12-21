"""Shared predicates for audits that reference intentionally removed history."""

from django.db import NotSupportedError
from django.db.models import BooleanField, F, Func
from django.db.models.fields.json import KeyTransform

REMOVAL_EVENT = "box_movement_removed"
MAX_MOVEMENT_REMOVAL_REASON_LENGTH = 240


class JsonArrayContainsAny(Func):
    """Boolean SQL expression for an integer JSON array containing any value."""

    output_field = BooleanField()
    conditional = True

    def __init__(self, field_name, values):
        self.field_name = field_name
        self.values = tuple(value for value in values if type(value) is int)
        super().__init__(
            KeyTransform(field_name, F("metadata")), output_field=self.output_field
        )

    def as_sql(self, compiler, connection):
        if not self.values:
            return "0 = 1", []
        if connection.vendor == "sqlite":
            column, params = compiler.compile(self.source_expressions[0])
            placeholders = ", ".join("%s" for _ in self.values)
            return (
                f"EXISTS (SELECT 1 FROM json_each({column}) AS removed_ref "
                f"WHERE removed_ref.type = 'integer' "
                f"AND removed_ref.value IN ({placeholders}))",
                [*params, *self.values],
            )
        if connection.vendor == "postgresql":
            column, params = compiler.compile(self.source_expressions[0])
            clauses = [f"{column} @> %s::jsonb" for _ in self.values]
            query_params = []
            for value in self.values:
                query_params.extend(params)
                query_params.append(f"[{value}]")
            return "(" + " OR ".join(clauses) + ")", query_params
        raise NotSupportedError(
            f"JSON array history-reference lookup is unsupported on {connection.vendor}."
        )


def audit_references_removed_history(audit_or_queryset, movement_ids, period_ids):
    """Match an audit or queryset against selected movement and period IDs."""
    if hasattr(audit_or_queryset, "filter"):
        return audit_or_queryset.filter(
            audit_removed_history_reference_filter(
                movement_ids=movement_ids, period_ids=period_ids
            )
        )
    metadata = getattr(audit_or_queryset, "metadata", audit_or_queryset)
    if not isinstance(metadata, dict):
        return False
    movement_id = metadata.get("movement_id")
    if type(movement_id) is int and movement_id in movement_ids:
        return True
    period_references = set()
    for key in ("closed_location_ids", "legacy_closed_location_ids"):
        values = metadata.get(key)
        if isinstance(values, list):
            period_references.update(value for value in values if type(value) is int)
    for key in ("origin_location_id", "destination_location_id"):
        value = metadata.get(key)
        if type(value) is int:
            period_references.add(value)
    return bool(period_references & period_ids)


def audit_removed_history_reference_filter(*, movement_ids, period_ids):
    """Build the queryset predicate matching ``audit_references_removed_history``."""
    from django.db.models import Q

    predicate = Q(pk__in=[])
    if movement_ids:
        predicate |= Q(metadata__movement_id__in=movement_ids)
    if period_ids:
        predicate |= Q(metadata__origin_location_id__in=period_ids)
        predicate |= Q(metadata__destination_location_id__in=period_ids)
        for field in ("closed_location_ids", "legacy_closed_location_ids"):
            predicate |= Q(JsonArrayContainsAny(field, period_ids))
    return predicate


def intentional_removal_ids(audits):
    movement_ids = set()
    period_ids = set()
    for audit in audits:
        metadata = audit.metadata
        if not isinstance(metadata, dict) or metadata.get("event") != REMOVAL_EVENT:
            continue
        movement_id = metadata.get("movement_id")
        if type(movement_id) is int and movement_id > 0:
            movement_ids.add(movement_id)
        values = metadata.get("removed_period_ids")
        if isinstance(values, list):
            period_ids.update(
                value for value in values if type(value) is int and value > 0
            )
    return movement_ids, period_ids


def without_intentionally_removed_references(audits):
    """Hide receipts and lifecycle evidence that point at removed history rows."""
    movement_ids, period_ids = intentional_removal_ids(audits)
    if not movement_ids and not period_ids:
        return audits

    kept = []
    for audit in audits:
        metadata = audit.metadata
        if not isinstance(metadata, dict):
            kept.append(audit)
            continue
        if metadata.get("event") == REMOVAL_EVENT:
            continue
        if audit_references_removed_history(audit, movement_ids, period_ids):
            continue
        kept.append(audit)
    return kept
