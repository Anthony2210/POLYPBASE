"""Project historical box audit rows without exposing foreign zone references."""

from copy import copy, deepcopy

from apps.cultures.models import ThermalZone
from apps.cultures.zone_visibility import visible_zone

from .models import AuditLog


_MOVE_DESCRIPTION_PREFIX = "Box moved to "
_MOVE_DESCRIPTION = "Box moved"
_ENDPOINTS = {
    "from_thermal_zone": ("ancienne_zone",),
    "to_thermal_zone": ("nouvelle_zone", "emplacement"),
}


def _mapping(value):
    return value if isinstance(value, dict) else {}


def _looks_like_move_receipt(metadata, description):
    if description == _MOVE_DESCRIPTION or description.startswith(
        _MOVE_DESCRIPTION_PREFIX
    ):
        return True
    if any(
        f"{endpoint}_{part}" in metadata
        for endpoint in _ENDPOINTS
        for part in ("id", "name")
    ):
        return True
    return "date_deplacement" in _mapping(metadata.get("valeurs"))


def _shape(log):
    if log.object_type != "box" or log.action != AuditLog.Action.UPDATE:
        return None
    metadata = _mapping(log.metadata)
    if metadata.get("event") == "box_movement_correction":
        return "correction"
    if _looks_like_move_receipt(metadata, log.description):
        return "move"
    if isinstance(metadata.get("transition"), str):
        return "lifecycle"
    return None


def is_box_move_receipt(log):
    return _shape(log) == "move"


def _zone_slots(metadata, shape):
    """Yield the structured ID or reference fields owned by each audit writer."""
    if shape == "move":
        for endpoint in _ENDPOINTS:
            yield metadata, f"{endpoint}_id", False
    elif shape == "correction":
        current = _mapping(metadata.get("current_thermal_zone_change"))
        periods = metadata.get("period_changes")
        for side in ("before", "after"):
            movement = _mapping(metadata.get(f"movement_{side}"))
            for endpoint in _ENDPOINTS:
                yield movement, endpoint, True
            yield current, side, True
            if isinstance(periods, list):
                for period in periods:
                    yield _mapping(_mapping(period).get(side)), "thermal_zone_id", False
    elif shape == "lifecycle":
        for side in ("before", "after"):
            yield _mapping(metadata.get(side)), "thermal_zone_id", False


def _zone_id(container, key, is_reference):
    value = container.get(key)
    zone_id = _mapping(value).get("id") if is_reference else value
    return zone_id if type(zone_id) is int and zone_id > 0 else None


def _mask_aliases(metadata, endpoint, *, before_visible, after_visible):
    values = _mapping(metadata.get("valeurs"))
    changes = _mapping(metadata.get("modifications"))
    for key in _ENDPOINTS[endpoint]:
        if key in values and not after_visible:
            values[key] = None
        change = _mapping(changes.get(key))
        if "avant" in change and not before_visible:
            change["avant"] = None
        if "apres" in change and not after_visible:
            change["apres"] = None


def _project_log(log, shape, zones):
    projected = copy(log)
    metadata = deepcopy(_mapping(log.metadata))
    projected.metadata = metadata
    for container, key, is_reference in _zone_slots(metadata, shape):
        if (
            key in container
            and visible_zone(
                zones.get(_zone_id(container, key, is_reference)),
                log.organization_id,
            )
            is None
        ):
            container[key] = None

    if shape == "correction":
        before = _mapping(metadata.get("movement_before"))
        after = _mapping(metadata.get("movement_after"))
        for endpoint in _ENDPOINTS:
            _mask_aliases(
                metadata,
                endpoint,
                before_visible=bool(before.get(endpoint)),
                after_visible=bool(after.get(endpoint)),
            )
    elif shape == "move":
        for endpoint in _ENDPOINTS:
            endpoint_visible = metadata.get(f"{endpoint}_id") is not None
            name_field = f"{endpoint}_name"
            if name_field in metadata and not endpoint_visible:
                metadata[name_field] = None
            _mask_aliases(
                metadata, endpoint, before_visible=False, after_visible=endpoint_visible
            )
        if log.description.startswith(_MOVE_DESCRIPTION_PREFIX):
            name = metadata.get("to_thermal_zone_name") or _mapping(
                metadata.get("valeurs")
            ).get("nouvelle_zone")
            projected.description = (
                f"{_MOVE_DESCRIPTION_PREFIX}{name}"
                if isinstance(name, str) and name
                else _MOVE_DESCRIPTION
            )
    return projected


def project_audit_zone_visibility(logs, *, organization_id):
    """Mask a scoped audit page in memory, using stored IDs rather than current movement FKs."""
    rows = [(log, _shape(log)) for log in logs]
    ids = {
        zone_id
        for log, shape in rows
        for slot in _zone_slots(_mapping(log.metadata), shape)
        if (zone_id := _zone_id(*slot)) is not None
    }
    zones = {
        zone.pk: zone
        for zone in ThermalZone.objects.filter(
            organization_id=organization_id, pk__in=ids
        ).only("id", "organization_id")
    }
    return [_project_log(log, shape, zones) if shape else log for log, shape in rows]
