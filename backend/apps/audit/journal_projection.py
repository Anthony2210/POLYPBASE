"""Frozen adapter and append-only storage for the new audit journals."""

from dataclasses import dataclass
import re

from django.db import transaction
from django.db.models import Q

from apps.cultures.identity_resolution import canonical_box_ids
from apps.cultures.models import Box, ThermalZone
from apps.accounts.identity import full_user_display_name

from .catalogue import load_manifest
from .models import AuditJournalProjection

GENERIC_ACTION = "legacy_generic"
GENERIC_GROUPS = {
    "measurements": "measurements",
    "boxes": "boxes",
    "subcultures": "subcultures",
    "transfers": "transfers",
    "environment": "environment",
    "accounts": "accounts",
    "references": "references",
    "sharing": "sharing",
    "exports": "exports",
}

ACTIONS = {item["code"]: item for item in load_manifest()["actions"]}
GROUPS = {item["code"] for item in load_manifest()["groups"]}
SAFE_CODE = re.compile(r"[A-Za-z0-9][A-Za-z0-9_.-]{0,99}\Z")
OPAQUE_ID = re.compile(
    r"(?:\d+|[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\Z", re.I
)
MEASUREMENT_DATE = re.compile(r"Biological measurement for (\d{4}-\d{2}-\d{2})\Z")
# Operation markers of the reviewed historical campaigns (git history, removed in
# 1dc43ba7 and e9210280). Each marker names one approved correction plan.
HISTORICAL_REASSIGNMENT_OPERATIONS = frozenset(
    {"cca_eob_v2_20261016_v3", "cca_eob_2026_five_measurement_reassignment_v1"}
)
BOX_IDENTITY_OPERATIONS = frozenset(
    {
        "urgent_species_20261015_v1",
        "cla_sme_identity_20261027_v2",
        "variant_species_boxes_20261103_v1",
        "cla_box_1902_identity_20261103_v1",
        "cla_box_1902_preservation_20261109_v2",
    }
)
BOX_IDENTITY_RECEIPT_TYPES = frozenset(
    {"cla_box_1902_correction", "identity_reconciliation"}
)
HISTORICAL_IMPORT_SOURCE = "historical_import_2026"
HISTORICAL_MOVEMENT_EVENT = "historical_movements_v1"


@dataclass(frozen=True)
class ProjectionInput:
    action_code: str
    group_code: str
    facts: dict
    detail_facts: dict
    comparison: dict
    search_text: str
    author_name: str
    box: Box | None
    location: str | None
    legacy_import: bool = False


def _metadata(log):
    return log.metadata if isinstance(log.metadata, dict) else {}


def _description(log):
    return log.description if isinstance(log.description, str) else ""


def _values(log):
    value = _metadata(log).get("valeurs")
    return value if isinstance(value, dict) else {}


def _changes(log):
    value = _metadata(log).get("modifications")
    return value if isinstance(value, dict) else {}


def _safe_text(value, *, maximum=240):
    if not isinstance(value, str):
        return None
    value = value.strip()
    if not value or len(value) > maximum or any(ord(char) < 32 for char in value):
        return None
    if "@" in value or "://" in value or value.startswith("internal_"):
        return None
    return value


def _safe_box_code(value):
    if not isinstance(value, str):
        return None
    value = value.strip()
    if (
        not SAFE_CODE.fullmatch(value)
        or OPAQUE_ID.fullmatch(value)
        or value.startswith("internal_")
        or "@" in value
        or "://" in value
    ):
        return None
    return value


def _object_pk(log, object_type):
    """Return the numeric object id that early taxonomy writers stored, if any."""
    if log.object_type != object_type or not isinstance(log.object_id, str):
        return None
    if not re.fullmatch(r"[1-9][0-9]{0,18}", log.object_id):
        return None
    return int(log.object_id)


def _zone_id(metadata):
    for key in (
        "thermal_zone_id",
        "to_thermal_zone_id",
        "from_thermal_zone_id",
        "zone_id",
    ):
        value = metadata.get(key)
        if type(value) is int and value > 0:
            return value
    return None


def _classification(log):
    """Classify only from stable writer discriminators, never arbitrary prose."""
    metadata = _metadata(log)
    description = _description(log).strip()
    action = log.action
    kind = log.object_type

    # Technical actions are classified so both journals can explicitly exclude them.
    if action == "login" and kind == "account":
        return "failed_login"
    if action == "scan" and kind == "box":
        return "box_qr_scanned"
    if action == "view" and kind == "box":
        return "box_opened"
    if action == "view" and kind == "box_reader_share":
        return "shared_box_data_served"

    event_codes = {
        "box_dna_validation_added": "box_dna_validation_added",
        "box_dna_validation_updated": "box_dna_validation_updated",
        "box_dna_validation_revoked": "box_dna_validation_revoked",
        "box_planned_weekday_updated": "box_planned_weekday_updated",
        "box_labels_printed": "box_labels_printed",
        "box_movement_correction": "box_movement_corrected",
        "institution_temperature_thresholds_updated": (
            "institution_temperature_thresholds_updated"
        ),
        "institution_species_worms_name_updated": (
            "institution_species_worms_name_updated"
        ),
        "location_block_created": "location_block_created",
        "location_block_updated": "location_block_updated",
        "location_block_deleted": "location_block_deleted",
        "thermal_zone_block_assigned": "thermal_zone_block_assigned",
        "thermal_zone_block_cleared": "thermal_zone_block_cleared",
    }
    event = metadata.get("event")
    if isinstance(event, str) and event in event_codes:
        return event_codes[event]
    declared = _declared_code(log, metadata)
    if declared:
        return declared

    if action == "entry" and kind == "box":
        if description == "Biological measurement accepted from CSV":
            return "csv_biological_measurement_recorded"
        if metadata.get("origin") == "box_creation":
            return "initial_biological_measurement_recorded"
        return "biological_measurement_recorded"

    if action == "update" and kind == "box":
        operation = metadata.get("operation")
        if operation in HISTORICAL_REASSIGNMENT_OPERATIONS:
            return "historical_record_reassigned"
        if operation in BOX_IDENTITY_OPERATIONS:
            return "box_identity_corrected"
        if (
            description.startswith("Box identity corrected: ")
            and metadata.get("source") == HISTORICAL_IMPORT_SOURCE
        ):
            return "box_identity_corrected"
        transition = metadata.get("transition")
        if isinstance(transition, str):
            if transition.startswith("pending_review->"):
                return (
                    "box_qualified_active"
                    if transition == "pending_review->active"
                    else "box_qualified_inactive"
                )
            if transition == "active->inactive":
                return "box_deactivated"
            if transition == "inactive->active":
                return "box_reactivated"
        if description.startswith("Box movement corrected: "):
            return "box_movement_corrected"
        if description.startswith("Box moved to ") or description.startswith(
            "Box moved on "
        ):
            return "box_location_recorded"
        if description.startswith("Biological measurement edited for "):
            return "biological_measurement_corrected"
        if (
            MEASUREMENT_DATE.fullmatch(description)
            or type(metadata.get("measurement_id")) is int
        ):
            return "biological_measurement_corrected"
        if description.startswith("Box planned weekday updated: "):
            return "box_planned_weekday_updated"
        if description.startswith("Historical box qualified as active: "):
            return "box_qualified_active"
        if description.startswith("Historical box qualified as inactive: "):
            return "box_qualified_inactive"
        if description.startswith("Box deactivated:") or description.startswith(
            "Box deactivated on "
        ):
            return "box_deactivated"
        if description.startswith("Box reactivated: "):
            return "box_reactivated"
        if description.startswith("Box activated: "):
            changes = _changes(log).get("statut")
            if isinstance(changes, dict) and changes.get("avant") != changes.get(
                "apres"
            ):
                return "box_reactivated"
        if description.startswith("Box archived: "):
            changes = _changes(log).get("statut")
            if isinstance(changes, dict) and changes.get("avant") != changes.get(
                "apres"
            ):
                return "box_deactivated"
        if description.startswith("Institutional species"):
            return _taxonomy_code(action, kind, description)

    if (
        action == "archive"
        and kind == "box"
        and description.startswith("Box archived: ")
    ):
        # The first lifecycle writer (0909d071 to 00d8c1a5) used the archive action.
        changes = _changes(log).get("statut")
        if isinstance(changes, dict) and changes.get("avant") != changes.get("apres"):
            return "box_deactivated"

    if action == "update" and kind in BOX_IDENTITY_RECEIPT_TYPES:
        return "box_identity_correction_receipt"

    if action == "creation" and kind == "box":
        if description.startswith(
            ("Box created manually: ", "Box created automatically: ")
        ):
            return "box_created"
        if (
            description.startswith("Box created from historical import: ")
            and metadata.get("source") == HISTORICAL_IMPORT_SOURCE
        ):
            return "box_created"
        if metadata.get("event") == HISTORICAL_MOVEMENT_EVENT:
            return "historical_movement_reconstructed"
    if action == "creation" and kind == "global_box_identity":
        return "box_global_identity_enrolled"
    if action == "import" and kind == "historical_correction":
        if (
            log.object_id in HISTORICAL_REASSIGNMENT_OPERATIONS
            or metadata.get("operation") in HISTORICAL_REASSIGNMENT_OPERATIONS
        ):
            return "historical_reassignment_receipt"
    if action == "import" and kind == "box":
        if description.startswith("Transfer imported from "):
            return "box_transfer_imported"
    if action == "import" and kind == "database":
        checksum = metadata.get("source_backup_sha256")
        if (
            isinstance(checksum, str)
            and re.fullmatch(r"[0-9a-f]{64}", checksum)
            and description.startswith("Historical data restored from the verified")
        ):
            return "historical_data_restored"
    if action == "import" and kind == "box_inventory_initialization":
        return "box_inventory_initialized"
    if action == "import" and kind == "measurement_import":
        return "csv_measurement_import_accepted"
    if action == "export" and kind == "measurements":
        return "weekly_measurement_exported"
    if action == "subculture" and kind == "box":
        return "subculture_created"
    if action == "transfer":
        if kind == "box":
            return "box_transfer_prepared"
        if kind == "transfer_envelope":
            return "transfer_source_package_created"
        if kind == "box_donation_proposal":
            return "box_donation_proposed"
    if action == "archive" and kind == "box_donation_proposal":
        return "box_donation_cancelled"

    if kind == "account":
        account_codes = {
            "Member access created": "member_access_created",
            "Member invitation resent": "member_invitation_resent",
            "Member access updated": "member_access_updated",
            "Member access restored": "member_access_restored",
            "Institution Responsable granted by platform": "manager_privilege_granted",
            "Institution Responsable revoked by platform": "manager_privilege_revoked",
            "Institution Responsable relinquished": "manager_privilege_relinquished",
            "Member team visibility updated": "member_team_visibility_updated",
        }
        if description == "Password reset from the login page":
            return "password_reset"

        if description in account_codes:
            return account_codes[description]

    if (action, kind) == ("creation", "institution_species"):
        source = metadata.get("source")
        if source == "institution_species_edit":
            return "institution_species_enabled_on_edit"
        if source == "institution_strain_creation" or (
            type(metadata.get("strain_id")) is int
            and description.startswith("Institution species information enabled:")
        ):
            return "institution_species_enabled_on_strain_creation"
        if source == "institution_species_resolution" or description.startswith(
            "Institution species information enabled:"
        ):
            # The retired resolve endpoint could enable a profile without editing it.
            return "institution_species_enabled_legacy"

    if kind in {"thermal_zone", "salinity_measurement"}:
        if description.startswith("Thermal zone created: "):
            return "location_created"
        if description.startswith("Thermal zone updated: "):
            return "location_updated"
        if description.startswith("Thermal zone deleted: "):
            return "location_deleted"
        if description.startswith("Manual temperature recorded"):
            return "manual_temperature_recorded"
        if description.startswith("Manual salinity recorded"):
            return "manual_salinity_recorded"
        if description.startswith("Manual salinity updated"):
            return "manual_salinity_corrected"
    if kind == "probe":
        if description.startswith("Probe created: "):
            return "probe_created"
        if description == "Probe sampling interval updated":
            return "probe_sampling_interval_updated"
        if description.startswith("iMinilide probe linked: "):
            if metadata.get("replaced_probe_id"):
                return "replacement_probe_linked"
            if metadata.get("replacement_probe_id"):
                return "probe_replaced"
            return (
                "probe_link_created" if action == "creation" else "probe_link_updated"
            )
    if kind == "box_reader_share":
        share_codes = {
            "Box reader share created": "box_reader_share_created",
            "Box reader share invitation delivery recorded": "box_reader_share_invitation_delivery_recorded",
            "Box reader share policy updated": "box_reader_share_policy_updated",
            "Box reader share revoked": "box_reader_share_revoked",
            "Box reader share invitation reissued": "box_reader_share_invitation_reissued",
            "Box reader share invitation accepted": "box_reader_share_invitation_accepted",
        }
        if description == "Shared Box data served":
            return "shared_box_data_served"
        if description in share_codes:
            return share_codes[description]
    if (
        action == "update"
        and kind == "alert"
        and description.startswith("Alert resolved: ")
    ):
        return "alert_resolved"

    taxonomy = _taxonomy_code(action, kind, description)
    if taxonomy:
        return taxonomy
    return GENERIC_ACTION


def _declared_code(log, metadata):
    """Return a catalogue code stored by the writer when it matches the row's pair.

    Current writers keep the code in ``event`` or in a prepared envelope under
    ``catalogue_action`` or ``action``. The coarse action and object type must
    match the catalogue entry, so a stray or foreign value never selects a code.
    """
    candidates = [metadata.get("event")]
    for key in ("catalogue_action", "action"):
        envelope = metadata.get(key)
        if isinstance(envelope, dict):
            candidates.append(envelope.get("code"))
    for code in candidates:
        entry = ACTIONS.get(code) if isinstance(code, str) else None
        if (
            entry is not None
            and entry["action"] == log.action
            and entry["object_type"] == log.object_type
        ):
            return code
    return None


def _taxonomy_code(action, kind, description):
    exact = {
        ("creation", "biological_provenance"): "biological_provenance_created",
        ("creation", "organization_provenance_code"): "provenance_code_created",
        ("creation", "organization_species_code"): "species_code_generated",
        ("creation", "strain"): "strain_created",
        ("update", "strain"): "strain_updated",
        ("creation", "species"): "species_reference_created",
        ("update", "species"): "species_reference_updated",
        ("update", "organization_species_code"): "institution_species_code_changed",
        ("update", "organization_provenance_code"): (
            "provenance_code_country_recorded"
        ),
        ("creation", "institution_species"): "institution_species_registered",
        ("update", "institution_species"): "institution_species_updated",
    }

    if description.startswith("Species code assigned for species "):
        return "species_code_assigned_on_strain_creation"
    if description == "Institutional species code changed":
        return "institution_species_code_changed"
    if (action, kind) in exact:
        return exact[(action, kind)]
    if description.startswith("Institution species registered:"):
        return "institution_species_registered"
    if description.startswith("Institution species information updated:"):
        return "institution_species_updated"
    return None


DETAIL_FIELDS = {
    "measurements": (
        "date",
        "polypes",
        "polypes_estime",
        "ephyrules",
        "ephyrules_estime",
        "salinite_psu",
        "note",
        "notes",
    ),
    "boxes": ("statut", "status", "volume_litres", "planned_weekday", "box_count"),
    "environment": (
        "date",
        "temperature_c",
        "salinite_psu",
        "temperature_consigne",
        "capacite",
        "temperature_watch_threshold_c",
        "temperature_out_threshold_c",
    ),
    "accounts": ("role", "acces_actif", "is_responsable"),
    "exports": ("box_count", "measurement_count", "week_count"),
    "subcultures": (
        "polypes",
        "parent_polyp_count_before",
        "allocated_polyp_count",
        "parent_polyp_count_after",
    ),
    "transfers": ("polypes", "date"),
}


def _display_scalar(value, *, field):
    if value is None:
        return None
    if type(value) in (bool, int, float):
        return value
    if isinstance(value, str):
        return _safe_text(value, maximum=500 if field in {"note", "notes"} else 240)
    return None


def _measurement_snapshot_pair(log, field):
    aliases = {
        "polypes": ("polypes", "polyp_count"),
        "ephyrules": ("ephyrules", "ephyrae_count"),
    }
    metadata = _metadata(log)
    before_source = metadata.get("before")
    after_source = metadata.get("after")
    if not isinstance(before_source, dict) and isinstance(log.original_values, dict):
        before_source = log.original_values
    if not isinstance(before_source, dict) or not isinstance(after_source, dict):
        return None
    keys = aliases.get(field, (field,))
    before_key = next((key for key in keys if key in before_source), None)
    after_key = next((key for key in keys if key in after_source), None)
    if before_key is None or after_key is None:
        return None
    before = before_source[before_key]
    after = after_source[after_key]
    safe_before = _display_scalar(before, field=field)
    safe_after = _display_scalar(after, field=field)
    if (safe_before is None and before is not None) or (
        safe_after is None and after is not None
    ):
        return None
    return {"before": safe_before, "after": safe_after}


def _species_edit_details(metadata):
    changes = metadata.get("changes")
    if not isinstance(changes, dict):
        return {}
    details = {}
    name = changes.get("scientific_name")
    if isinstance(name, dict):
        before = _safe_text(name.get("before"))
        after = _safe_text(name.get("after"))
        if before and after and before != after:
            details["scientific_name"] = {"before": before, "after": after}
    aphia = changes.get("worms_aphia_id")
    if isinstance(aphia, dict) and {"before", "after"} <= aphia.keys():
        before, after = aphia["before"], aphia["after"]
        if before != after and all(
            value is None or (type(value) is int and value >= 1)
            for value in (before, after)
        ):
            details["worms_aphia_id"] = {"before": before, "after": after}
    return details


_BOX_DETAILS_PATTERNS = {
    "date_entree": re.compile(r"\d{4}-\d{2}-\d{2}"),
    "volume_litres": re.compile(r"-?\d{1,3}\.\d{2}"),
}


def _box_details_value(field, value):
    """Return ``(ok, display)``; None is an empty value, never 0."""
    if value is None:
        return True, None
    if not isinstance(value, str):
        return False, None
    if field == "note":
        if value == "":
            return True, None
        safe = _safe_text(value, maximum=500)
        return safe is not None, safe
    return bool(_BOX_DETAILS_PATTERNS[field].fullmatch(value)), value


def _box_details_edit_details(metadata):
    """Project only the recorded before/after pairs of a box details edit.

    An unsafe or malformed side omits that pair rather than guessing a value.
    """
    changes = metadata.get("modifications")
    if not isinstance(changes, dict):
        return {}
    details = {}
    for field in ("date_entree", "volume_litres", "note"):
        raw = changes.get(field)
        if not isinstance(raw, dict) or not {"avant", "apres"} <= raw.keys():
            continue
        before_ok, before = _box_details_value(field, raw["avant"])
        after_ok, after = _box_details_value(field, raw["apres"])
        if before_ok and after_ok and before != after:
            details[field] = {"before": before, "after": after}
    return details


def _detail_facts(log, group_code, action_code):
    metadata = _metadata(log)
    if action_code == "institution_species_updated":
        return _species_edit_details(metadata)
    if action_code == "box_details_updated":
        return _box_details_edit_details(metadata)
    allowed = DETAIL_FIELDS.get(group_code, set())
    values = metadata.get("valeurs")
    values = values if isinstance(values, dict) else {}
    changes = metadata.get("modifications")
    changes = changes if isinstance(changes, dict) else {}
    details = {}
    for field in allowed:
        raw = changes.get(field)
        if isinstance(raw, dict):
            before = raw.get("avant", raw.get("before"))
            after = raw.get("apres", raw.get("after"))
            safe_before = _display_scalar(before, field=field)
            safe_after = _display_scalar(after, field=field)
            has_before = "avant" in raw or "before" in raw
            has_after = "apres" in raw or "after" in raw
            if (
                has_before
                and has_after
                and (safe_before is not None or before is None)
                and (safe_after is not None or after is None)
            ):
                details[field] = {"before": safe_before, "after": safe_after}
                continue
        raw = values.get(field)
        safe = _display_scalar(raw, field=field)
        if safe is not None:
            details[field] = safe
    for estimate_field, count_field in (
        ("polypes_estime", "polypes"),
        ("ephyrules_estime", "ephyrules"),
    ):
        if isinstance(details.get(estimate_field), dict):
            pair = _measurement_snapshot_pair(log, count_field)
            if pair is not None:
                details[count_field] = pair
    return details


def _comparison(log, action_code):
    if action_code not in ACTIONS or not ACTIONS[action_code]["correction"]:
        return {}
    kind = ACTIONS[action_code]["comparison_kind"]
    allowed = {
        "measurement": (
            "date",
            "polypes",
            "polypes_estime",
            "ephyrules",
            "ephyrules_estime",
            "salinite_psu",
            "note",
            "notes",
        ),
        "movement": ("date_deplacement", "ancienne_zone", "nouvelle_zone", "note"),
        "salinity": ("date", "salinite_psu", "note"),
        "box_identity": ("global_code", "code_global", "strain_code", "species_name"),
        "historical_reassignment": (
            "date",
            "measured_on",
            "polypes",
            "polypes_estime",
            "ephyrules",
            "ephyrules_estime",
            "salinite_psu",
            "note",
            "global_code",
        ),
    }.get(kind, ())
    changes = _changes(log)
    before, after = {}, {}
    for field, pair in changes.items():
        if field not in allowed or not isinstance(pair, dict):
            continue
        before_value = pair.get("avant", pair.get("before"))
        after_value = pair.get("apres", pair.get("after"))
        has_before = "avant" in pair or "before" in pair
        has_after = "apres" in pair or "after" in pair
        if (
            has_before
            and has_after
            and _comparison_value(before_value, field=field)
            and _comparison_value(after_value, field=field)
        ):
            before[field], after[field] = before_value, after_value
    for estimate_field, count_field in (
        ("polypes_estime", "polypes"),
        ("ephyrules_estime", "ephyrules"),
    ):
        if estimate_field in before and count_field not in before:
            pair = _measurement_snapshot_pair(log, count_field)
            if pair is not None:
                before[count_field] = pair["before"]
                after[count_field] = pair["after"]
    if not before:
        metadata = _metadata(log)
        before_source = metadata.get("before")
        after_source = metadata.get("after")
        if not isinstance(before_source, dict) and isinstance(
            log.original_values, dict
        ):
            before_source = log.original_values
        if isinstance(before_source, dict) and isinstance(after_source, dict):
            aliases = {
                "date": ("date", "measured_on"),
                "polypes": ("polypes", "polyp_count"),
                "polypes_estime": ("polypes_estime", "polyp_count_estimated"),
                "ephyrules": ("ephyrules", "ephyrae_count"),
                "ephyrules_estime": ("ephyrules_estime", "ephyrae_count_estimated"),
                "salinite_psu": ("salinite_psu", "salinity_psu"),
                "note": ("note", "notes"),
                "notes": ("notes", "note"),
                "date_deplacement": ("date_deplacement", "moved_at"),
                "ancienne_zone": ("ancienne_zone", "from_zone"),
                "nouvelle_zone": ("nouvelle_zone", "to_zone"),
                "global_code": ("global_code", "code_global"),
                "code_global": ("code_global", "global_code"),
            }
            for field in allowed:
                before_key = next(
                    (
                        key
                        for key in aliases.get(field, (field,))
                        if key in before_source
                    ),
                    None,
                )
                after_key = next(
                    (
                        key
                        for key in aliases.get(field, (field,))
                        if key in after_source
                    ),
                    None,
                )
                if before_key and after_key:
                    old, new = before_source[before_key], after_source[after_key]
                    if _comparison_value(old, field=field) and _comparison_value(
                        new, field=field
                    ):
                        before[field], after[field] = old, new
    if not before:
        return {}
    return {"available": True, "before": before, "after": after}


def _comparison_value(value, *, field):
    if value is None or type(value) in (bool, int, float):
        return True
    if isinstance(value, str):
        if field in {"global_code", "code_global"}:
            return _safe_box_code(value) is not None
        safe = _safe_text(value, maximum=500)
        if safe is None:
            return False
        if field in {
            "strain_code",
            "species_name",
            "ancienne_zone",
            "nouvelle_zone",
            "from_zone",
            "to_zone",
        } and OPAQUE_ID.fullmatch(safe):
            return False
        return True
    return False


def _resolve_box(log, boxes_by_code, boxes_by_id):
    metadata = _metadata(log)
    if log.object_type == "box":
        target = _safe_box_code(log.object_id)
        box = boxes_by_code.get(target) if target else None
        if box:
            return box
    for key in ("box_id", "parent_box_id", "source_box_id"):
        value = metadata.get(key)
        if type(value) is int and value > 0 and value in boxes_by_id:
            return boxes_by_id[value]
    for container_name in ("before", "after"):
        container = metadata.get(container_name)
        code = (
            _safe_box_code(container.get("global_code"))
            if isinstance(container, dict)
            else None
        )
        if code and code in boxes_by_code:
            return boxes_by_code[code]
    return None


def _event_location_name(metadata, zone_id):
    values = metadata.get("valeurs")
    values = values if isinstance(values, dict) else {}
    modifications = metadata.get("modifications")
    modifications = modifications if isinstance(modifications, dict) else {}
    candidates = []
    for id_key, name_keys, value_keys in (
        (
            "to_thermal_zone_id",
            ("to_thermal_zone_name",),
            ("nouvelle_zone", "emplacement"),
        ),
        (
            "thermal_zone_id",
            ("thermal_zone_name", "location_name"),
            ("emplacement", "nouvelle_zone", "nom"),
        ),
        (
            "zone_id",
            ("zone_name", "location_name"),
            ("emplacement", "nouvelle_zone", "nom"),
        ),
        (
            "from_thermal_zone_id",
            ("from_thermal_zone_name",),
            ("ancienne_zone",),
        ),
    ):
        if metadata.get(id_key) != zone_id:
            continue
        candidates.extend(metadata.get(key) for key in name_keys)
        candidates.extend(values.get(key) for key in value_keys)
        for key in value_keys:
            change = modifications.get(key)
            if isinstance(change, dict):
                candidates.extend((change.get("apres"), change.get("after")))
    for candidate in candidates:
        name = _safe_text(candidate, maximum=120)
        if name:
            return name
    return None


def _resolve_location(log, zones_by_id, box):
    metadata = _metadata(log)
    zone_id = _zone_id(metadata)
    zone = zones_by_id.get(zone_id)
    if zone is None:
        return None
    return _event_location_name(metadata, zone_id) or _safe_text(zone.name, maximum=120)


def _fact_candidates(
    log, *, box, location, person=None, species_name=None, strain_code=None
):
    metadata = _metadata(log)
    values = _values(log)
    candidates = {}
    code = _safe_box_code(box.global_code) if box is not None else None
    if code:
        candidates["boxCode"] = code
    if box is not None:
        species_name = box.strain.species.scientific_name
        strain_code = box.strain.code
    species = _safe_text(species_name)
    strain_code = _safe_text(strain_code)
    if species:
        candidates["species"] = species
    if strain_code:
        candidates["strain"] = strain_code
    if location is not None:
        name = _safe_text(location, maximum=120)
        if name:
            candidates["location"] = name
    person_name = full_user_display_name(person) if person is not None else None
    if person_name:
        candidates["person"] = person_name
    if log.object_type == "probe":
        probe_code = _safe_text(log.object_id)
        if not probe_code:
            probe_code = _safe_text(values.get("code"))
        if probe_code and not OPAQUE_ID.fullmatch(probe_code):
            candidates["probe"] = probe_code
    for key in ("movement_kind", "movementKind"):
        movement_kind = metadata.get(key)
        if isinstance(movement_kind, str) and movement_kind in {
            "ordinary",
            "initial_location",
            "qualification",
            "reactivation",
            "unclassified",
        }:
            candidates["movementKind"] = movement_kind
            break
    note = _safe_text(
        values.get("note", values.get("notes", metadata.get("note"))), maximum=500
    )
    if note:
        candidates["note"] = note
    if type(metadata.get("box_count")) is int and metadata["box_count"] >= 0:
        candidates["count"] = metadata["box_count"]
    elif type(values.get("box_count")) is int and values["box_count"] >= 0:
        candidates["count"] = values["box_count"]
    if "temperature_c" in values:
        candidates["value"] = values["temperature_c"]
    elif "salinite_psu" in values:
        candidates["value"] = values["salinite_psu"]
    numeric_sources = {
        "count": ("polypes", "ephyrules", "box_count", "measurement_count"),
        "value": (
            "salinite_psu",
            "temperature_c",
            "temperature_consigne",
            "capacite",
            "volume_litres",
        ),
    }
    for fact_type, fields in numeric_sources.items():
        for field in fields:
            raw = values.get(field)
            if type(raw) in (int, float) and (fact_type != "count" or raw >= 0):
                candidates.setdefault(field, raw)
            elif isinstance(raw, str) and re.fullmatch(r"-?\d+(?:\.\d+)?", raw):
                candidates.setdefault(field, raw)
    return candidates


def _project_facts(
    action_code, log, *, box, location, person=None, species_name=None, strain_code=None
):
    if action_code == GENERIC_ACTION:
        return {}
    entry = ACTIONS[action_code]
    candidates = _fact_candidates(
        log,
        box=box,
        location=location,
        person=person,
        species_name=species_name,
        strain_code=strain_code,
    )
    facts = {}
    for key, spec in entry["facts"].items():
        value = candidates.get(key)
        if value is None:
            continue
        if spec["type"] == "note":
            value = _safe_text(value, maximum=spec.get("max_length", 500))
        elif spec["type"] in {
            "box_code",
            "species",
            "location",
            "person",
            "probe_code",
            "strain_code",
        }:
            value = _safe_text(value)
        elif spec["type"] == "count":
            value = value if type(value) is int and value >= 0 else None
        elif spec["type"] == "value":
            value = (
                value
                if type(value) in (int, float)
                or (isinstance(value, str) and re.fullmatch(r"-?\d+(?:\.\d+)?", value))
                else None
            )
        elif spec["type"] == "movement_kind":
            value = (
                value
                if value
                in {
                    "ordinary",
                    "initial_location",
                    "qualification",
                    "reactivation",
                    "unclassified",
                }
                else None
            )
        if value is not None:
            facts[key] = value
    return facts


def _group_for(log, action_code):
    if action_code in ACTIONS:
        return ACTIONS[action_code]["group"]
    from .services import classify_audit_log

    family = classify_audit_log(log)
    if family in GROUPS:
        return family
    if log.object_type == "box_reader_share":
        return "sharing"
    return GENERIC_GROUPS.get(family, "references")


def _is_legacy_import(action_code, log):
    metadata = _metadata(log)
    return action_code == "historical_data_restored" and bool(
        isinstance(metadata.get("source_backup_sha256"), str)
        and re.fullmatch(r"[0-9a-f]{64}", metadata["source_backup_sha256"])
    )


def _is_prelaunch_box_archive(log):
    """Hide only mapped Box archive transitions recorded before launch."""
    if (
        log.action not in {"archive", "update"}
        or log.object_type != "box"
        or not (log.description or "").startswith("Box archived: ")
        or log.created_at.year != 2026
        or log.created_at.month not in {7, 8}
    ):
        return False
    changes = _changes(log).get("statut")
    return isinstance(changes, dict) and changes.get("avant") != changes.get("apres")


def _build_projection(
    log,
    *,
    box,
    location,
    person=None,
    author_name="",
    species_name=None,
    profile_name=None,
    strain_code=None,
):
    action_code = _classification(log)
    if action_code == "institution_species_updated" and profile_name:
        species_name = profile_name
    group_code = _group_for(log, action_code)
    if group_code not in GROUPS:
        group_code = "references"
    facts = _project_facts(
        action_code,
        log,
        box=box,
        location=location,
        person=person,
        species_name=species_name,
        strain_code=strain_code,
    )
    detail_facts = _detail_facts(log, group_code, action_code)
    if name_change := detail_facts.get("scientific_name"):
        facts["species"] = name_change["after"]
    search_parts = [
        str(value) for value in facts.values() if isinstance(value, (str, int, float))
    ]
    for value in detail_facts.values():
        if isinstance(value, dict):
            search_parts.extend(
                str(item) for item in value.values() if item is not None
            )
        elif isinstance(value, (str, int, float)):
            search_parts.append(str(value))
    if box is not None and log.object_type == "box":
        old_code = _safe_box_code(log.object_id)
        if old_code:
            search_parts.append(old_code)
    if box is not None:
        search_parts.extend(
            code
            for code in (
                _safe_box_code(box.global_code),
                _safe_box_code(box.previous_global_code),
            )
            if code
        )
    if location:
        search_parts.append(location)
    note = _safe_text(
        _values(log).get("note", _values(log).get("notes", _metadata(log).get("note"))),
        maximum=500,
    )
    if note:
        search_parts.append(note)
    if author_name:
        search_parts.append(author_name)
    manifest_action = ACTIONS.get(action_code)
    if manifest_action is None:
        admin_visible = personal_visible = True
        correction = False
        hide_recorded = False
    else:
        journals = manifest_action["journals"]
        admin_visible = "admin" in journals
        personal_visible = "personal" in journals
        correction = manifest_action["correction"]
        hide_recorded = manifest_action["hide_in_all_except_recorded_measurements"]
    if _is_prelaunch_box_archive(log):
        admin_visible = personal_visible = False
    return ProjectionInput(
        action_code=action_code,
        group_code=group_code,
        facts=facts,
        detail_facts=detail_facts,
        comparison=_comparison(log, action_code),
        search_text=" ".join(dict.fromkeys(search_parts)),
        author_name=author_name,
        box=box,
        location=location,
        legacy_import=_is_legacy_import(action_code, log),
    ), {
        "admin_visible": admin_visible,
        "personal_visible": personal_visible,
        "is_correction": correction,
        "hides_recorded_measurement": hide_recorded,
    }


def _resolver_maps(logs, organization_id):
    from django.contrib.auth import get_user_model

    from apps.accounts.models import OrganizationMembership
    from apps.taxonomy.models import InstitutionSpecies, Strain

    codes = set()
    box_ids = set()
    zone_ids = set()
    target_user_ids = set()
    author_user_ids = set()
    institution_creator_ids = set()
    institution_species_ids = set()
    species_ids = set()
    strain_ids = set()
    for log in logs:
        if log.user_id:
            author_user_ids.add(log.user_id)
            if _classification(log) in {
                "institution_created",
                "institution_invitation_created",
                "institution_invitation_resent",
            }:
                institution_creator_ids.add(log.user_id)
        if log.object_type == "box":
            code = _safe_box_code(log.object_id)
            if code:
                codes.add(code)
        metadata = _metadata(log)
        for key in ("box_id", "parent_box_id", "source_box_id"):
            value = metadata.get(key)
            if type(value) is int and value > 0:
                box_ids.add(value)
        for name in ("before", "after"):
            value = metadata.get(name)
            if isinstance(value, dict):
                code = _safe_box_code(value.get("global_code"))
                if code:
                    codes.add(code)
        zone_id = _zone_id(metadata)
        if zone_id:
            zone_ids.add(zone_id)
        for key in ("user_id",):
            value = metadata.get(key)
            if type(value) is int and value > 0:
                target_user_ids.add(value)
        for key in ("institution_species_id", "profile_id"):
            value = metadata.get(key)
            if type(value) is int and value > 0:
                institution_species_ids.add(value)
        value = metadata.get("species_id")
        if type(value) is int and value > 0:
            species_ids.add(value)
        value = metadata.get("strain_id")
        if type(value) is int and value > 0:
            strain_ids.add(value)
        # Early taxonomy writers (56cc9979) stored only the row id in object_id.
        if _object_pk(log, "species"):
            species_ids.add(_object_pk(log, "species"))
        if _object_pk(log, "strain"):
            strain_ids.add(_object_pk(log, "strain"))
    box_scope = Box.objects.filter(organization_id=organization_id)
    boxes = list(
        box_scope.filter(
            Q(global_code__in=codes)
            | Q(previous_global_code__in=codes)
            | Q(id__in=box_ids)
        ).select_related("strain__species")
    )
    canonical_by_source = _canonical_boxes_by_id(
        (box.pk for box in boxes), organization_id=organization_id
    )
    by_code = {}
    by_id = {}
    for source in boxes:
        box = canonical_by_source.get(source.pk)
        if box is None:
            continue
        by_id[source.pk] = box
        by_id[box.pk] = box
        for code in (
            source.global_code,
            source.previous_global_code,
            box.global_code,
            box.previous_global_code,
        ):
            if code:
                by_code[code] = box
    zone_ids.update(
        box.thermal_zone_id
        for box in set(canonical_by_source.values())
        if box.thermal_zone_id
    )
    zones = ThermalZone.objects.filter(
        organization_id=organization_id,
        id__in=zone_ids,
    )
    memberships = list(
        OrganizationMembership.objects.filter(
            organization_id=organization_id,
            user_id__in=target_user_ids | author_user_ids,
        ).select_related("user")
    )
    users_by_id = {membership.user_id: membership.user for membership in memberships}
    author_names_by_id = {
        membership.user_id: _safe_text(
            full_user_display_name(membership.user), maximum=300
        )
        for membership in memberships
    }
    nonmember_author_ids = author_user_ids - users_by_id.keys()
    if nonmember_author_ids:
        superusers = get_user_model().objects.filter(
            pk__in=nonmember_author_ids, is_superuser=True
        )
        for superuser in superusers:
            name = _safe_text(full_user_display_name(superuser), maximum=300)
            if name:
                author_names_by_id[superuser.pk] = name
    # An institution creator never receives a membership, so institution_created
    # rows resolve their author's full name separately without exposing that
    # non-member name on any other row in the batch.
    creator_author_names_by_id = {}
    unresolved_creator_ids = institution_creator_ids - author_names_by_id.keys()
    if unresolved_creator_ids:
        creators = get_user_model().objects.filter(pk__in=unresolved_creator_ids)
        for creator in creators:
            name = _safe_text(full_user_display_name(creator), maximum=300)
            if name:
                creator_author_names_by_id[creator.pk] = name
    species_rows = (
        InstitutionSpecies.objects.filter(
            organization_id=organization_id,
        )
        .filter(Q(id__in=institution_species_ids) | Q(species_id__in=species_ids))
        .select_related("species")
    )
    species_by_id = {}
    reference_species_by_id = {}
    profiles_by_id = {}
    for row in species_rows:
        profiles_by_id[row.pk] = row.scientific_name
        species_by_id[row.id] = row.species.scientific_name
        species_by_id[row.species_id] = row.species.scientific_name
        reference_species_by_id[row.species_id] = row.species.scientific_name
    strains = Strain.objects.filter(
        organization_id=organization_id,
        id__in=strain_ids,
    )
    strain_codes_by_id = {strain.id: strain.code for strain in strains}
    return (
        by_code,
        by_id,
        {zone.id: zone for zone in zones},
        users_by_id,
        author_names_by_id,
        creator_author_names_by_id,
        species_by_id,
        strain_codes_by_id,
        reference_species_by_id,
        profiles_by_id,
    )


def _canonical_boxes_by_id(box_ids, *, organization_id):
    box_ids = {box_id for box_id in box_ids if type(box_id) is int and box_id > 0}
    if not box_ids:
        return {}
    scope = Box.objects.filter(organization_id=organization_id)
    canonical_ids = canonical_box_ids(scope, box_ids)
    boxes = {
        box.pk: box
        for box in scope.filter(pk__in=set(canonical_ids.values())).select_related(
            "strain__species"
        )
    }
    return {
        source_id: boxes[target_id]
        for source_id, target_id in canonical_ids.items()
        if target_id in boxes
    }


def _canonical_boxes_by_code(box_codes, *, organization_id):
    box_codes = {
        code for code in box_codes if isinstance(code, str) and _safe_box_code(code)
    }
    if not box_codes:
        return {}

    scope = Box.objects.filter(organization_id=organization_id)
    sources = list(
        scope.filter(
            Q(global_code__in=box_codes) | Q(previous_global_code__in=box_codes)
        ).values("id", "global_code", "previous_global_code")
    )
    canonical_by_source = _canonical_boxes_by_id(
        (source["id"] for source in sources),
        organization_id=organization_id,
    )
    source_ids_by_code = {}
    for source in sources:
        for code in (source["global_code"], source["previous_global_code"]):
            if code in box_codes:
                source_ids_by_code.setdefault(code, set()).add(source["id"])

    boxes_by_pk = {box.pk: box for box in canonical_by_source.values()}
    result = {}
    for code, source_ids in source_ids_by_code.items():
        canonical_ids = {
            canonical_by_source[source_id].pk
            for source_id in source_ids
            if source_id in canonical_by_source
        }
        if len(canonical_ids) == 1:
            canonical_id = canonical_ids.pop()
            result[code] = boxes_by_pk[canonical_id]
    return result


def build_batch_projections(batch, organization_id, *, snapshots=None):
    """Yield (log, projection input, flags) for one batch without writing anything.

    ``snapshots`` maps an audit id to the stored (author name, location name) of
    an existing projection; a rebuild keeps those non-empty snapshots.
    """
    snapshots = snapshots or {}
    (
        by_code,
        by_id,
        zones_by_id,
        users_by_id,
        author_names_by_id,
        creator_author_names_by_id,
        species_by_id,
        strain_codes_by_id,
        reference_species_by_id,
        profiles_by_id,
    ) = _resolver_maps(batch, organization_id)
    for log in batch:
        stored_author, stored_location = snapshots.get(log.pk, ("", ""))
        box = _resolve_box(log, by_code, by_id)
        location = stored_location or _resolve_location(log, zones_by_id, box)
        metadata = _metadata(log)
        target_user = users_by_id.get(metadata.get("user_id"))
        species_id = metadata.get("institution_species_id", metadata.get("profile_id"))
        species_name = species_by_id.get(species_id)
        if species_name is None:
            species_name = species_by_id.get(metadata.get("species_id"))
        if species_name is None:
            species_name = reference_species_by_id.get(_object_pk(log, "species"))
        strain_code = strain_codes_by_id.get(metadata.get("strain_id"))
        if strain_code is None:
            strain_code = strain_codes_by_id.get(_object_pk(log, "strain"))
        resolved_author = author_names_by_id.get(log.user_id)
        if resolved_author is None and _classification(log) == "institution_created":
            resolved_author = creator_author_names_by_id.get(log.user_id)
        projected, flags = _build_projection(
            log,
            box=box,
            location=location,
            person=target_user,
            author_name=stored_author or resolved_author or "",
            species_name=species_name,
            profile_name=profiles_by_id.get(_object_pk(log, "institution_species")),
            strain_code=strain_code,
        )
        yield log, projected, flags


def iter_log_batches(logs, size=500):
    """Yield lists of at most ``size`` rows from a queryset iterator."""
    iterator = iter(logs.iterator(chunk_size=size))
    while True:
        batch = []
        try:
            for _ in range(size):
                batch.append(next(iterator))
        except StopIteration:
            pass
        if batch:
            yield batch
        if len(batch) < size:
            return


def missing_sentence_facts(action_code, facts):
    """Return the catalogue sentence facts an action needs but does not have."""
    action = ACTIONS.get(action_code)
    if action is None:
        return []
    required = action.get("sentence_facts", list(action["facts"]))
    return [name for name in required if name not in facts]


def _projection_fields(projected, flags):
    return {
        "action_code": projected.action_code,
        "group_code": projected.group_code,
        "author_name": projected.author_name,
        "facts": projected.facts,
        "detail_facts": projected.detail_facts,
        "comparison": projected.comparison,
        "search_text": projected.search_text,
        "box_id": projected.box.pk if projected.box is not None else None,
        "location_name": projected.location or "",
        "legacy_import": projected.legacy_import,
        **flags,
    }


def rebuild_journal_projections(*, organization_id, batch_size=500):
    """Recompute stored projections for one institution after a catalogue change.

    Reads audit rows in primary-key batches, never writes them, and rewrites only
    derived projection fields that changed. Author and location snapshots are
    kept. Missing projections are created. Safe to re-run: an unchanged
    classification updates nothing.
    """
    from .models import AuditLog, PROJECTION_REBUILD_FIELDS

    counts = {"checked": 0, "updated": 0, "created": 0}
    last_pk = 0
    while True:
        batch = list(
            AuditLog.objects.filter(organization_id=organization_id, pk__gt=last_pk)
            .select_related("user")
            .order_by("pk")[:batch_size]
        )
        if not batch:
            return counts
        last_pk = batch[-1].pk
        with transaction.atomic():
            existing = {
                projection.audit_id: projection
                for projection in AuditJournalProjection.objects.select_for_update()
                .filter(audit_id__in=[log.pk for log in batch])
                .order_by("audit_id")
            }
            snapshots = {
                audit_id: (projection.author_name, projection.location_name)
                for audit_id, projection in existing.items()
            }
            pending = []
            for log, projected, flags in build_batch_projections(
                batch, organization_id, snapshots=snapshots
            ):
                counts["checked"] += 1
                fields = _projection_fields(projected, flags)
                current = existing.get(log.pk)
                if current is None:
                    pending.append(AuditJournalProjection(audit=log, **fields))
                    continue
                changed = {
                    name: value
                    for name, value in fields.items()
                    if name in PROJECTION_REBUILD_FIELDS
                    and getattr(current, name) != value
                }
                author_name = fields["author_name"]
                author_name_missing = not current.author_name and bool(author_name)
                projection = AuditJournalProjection.objects.filter(pk=current.pk)
                if changed:
                    projection.replace_derived_fields(**changed)
                if author_name_missing:
                    projection.fill_missing_author_name(author_name)
                if changed or author_name_missing:
                    counts["updated"] += 1
            if pending:
                created = AuditJournalProjection.objects.bulk_create(
                    pending, ignore_conflicts=True, batch_size=batch_size
                )
                counts["created"] += len(created)
        if len(batch) < batch_size:
            return counts


def ensure_journal_projections(*, organization_id, actor=None, audit_ids=None):
    """Fill missing projections in the caller's authorized audit scope.

    ``audit_ids`` restricts projection to a known batch of newly written rows,
    so a domain transaction never projects unrelated legacy audit history.
    """
    pending = []
    projected_count = 0
    from .models import AuditLog

    logs = (
        AuditLog.objects.filter(organization_id=organization_id)
        .exclude(journal_projection__isnull=False)
        .select_related("user")
        .order_by("pk")
    )
    if actor is not None:
        logs = logs.filter(user=actor)
    if audit_ids is not None:
        logs = logs.filter(pk__in=audit_ids)
    for batch in iter_log_batches(logs):
        for log, projected, flags in build_batch_projections(batch, organization_id):
            pending.append(
                AuditJournalProjection(
                    audit=log, **_projection_fields(projected, flags)
                )
            )
        if pending:
            batch_count = len(pending)
            AuditJournalProjection.objects.bulk_create(
                pending, ignore_conflicts=True, batch_size=500
            )
            projected_count += batch_count
            pending.clear()
    return projected_count
