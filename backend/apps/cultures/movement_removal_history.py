"""Filter immutable audits whose movement or period evidence was removed safely."""

REMOVAL_EVENT = "box_movement_removed"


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
        movement_id = metadata.get("movement_id")
        if type(movement_id) is int and movement_id in movement_ids:
            continue
        period_references = set()
        for key in ("closed_location_ids", "legacy_closed_location_ids"):
            values = metadata.get(key)
            if isinstance(values, list):
                period_references.update(
                    value for value in values if type(value) is int
                )
        if period_references & period_ids:
            continue
        kept.append(audit)
    return kept
