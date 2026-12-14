"""Load and validate the versioned audit contract without Django or a database."""

import json
import re
from functools import cache
from math import isfinite
from pathlib import Path


MANIFEST = Path(__file__).with_name("action_catalogue.json")
COARSE_ACTIONS = frozenset(
    "creation update archive deletion entry subculture transfer import export scan view login".split()
)
LABELS = frozenset(
    "all corrections_only all_except_recorded_measurements legacy_import unknown_author comparison_unavailable".split()
)
HEADLINE_FACT_TYPES = frozenset(
    "box_code species location person probe_code strain_code".split()
)
FACT_TYPES = HEADLINE_FACT_TYPES | {"value", "count", "movement_kind"}
MOVEMENT_VARIANTS = frozenset(
    {"ordinary", "initial_location", "qualification", "reactivation"}
)
MOVEMENT_KINDS = MOVEMENT_VARIANTS | {"unclassified"}
COMPARISONS = frozenset(
    "none measurement movement salinity box_identity historical_reassignment".split()
)
ACTION_FIELDS = frozenset(
    "code group order sentence_key fact_schema_version facts action object_type correction "
    "comparison_kind journals hide_in_all_except_recorded_measurements".split()
)
OPTIONAL_ACTION_FIELDS = frozenset(
    {"sentence_facts", "fallback_sentence_key", "sentence_variants"}
)
CODE = re.compile(r"[a-z][a-z0-9]*(?:_[a-z0-9]+)*")
KEY = re.compile(r"audit[A-Z][A-Za-z0-9]*")
PLACEHOLDER = re.compile(r"[a-z][A-Za-z0-9]*")
DECIMAL = re.compile(r"-?[0-9]+(?:\.[0-9]+)?")


def require(condition, path, message):
    if not condition:
        raise ValueError(f"{path}: {message}")


def fields(value, expected, path, *, optional=frozenset()):
    require(isinstance(value, dict), path, "expected an object")
    require(
        expected <= value.keys() <= expected | optional,
        path,
        f"expected exactly {', '.join(sorted(expected))}",
    )


def matches(pattern, value):
    return isinstance(value, str) and pattern.fullmatch(value) is not None


def member(value, options):
    return isinstance(value, str) and value in options


def positive_int(value):
    return type(value) is int and value > 0


def unique(seen, value, path):
    require(value not in seen, path, f"duplicate {value!r}")
    seen.add(value)


def validate_sentences(entry, label_keys, sentence_contracts, path):
    facts = entry["facts"]
    sentence_facts = entry.get("sentence_facts", list(facts))
    require(isinstance(sentence_facts, list), path, "sentence_facts must be an array")
    seen = set()
    for name in sentence_facts:
        require(member(name, facts), path, "unknown sentence fact")
        unique(seen, name, path)
        require(
            facts[name]["type"] in HEADLINE_FACT_TYPES,
            path,
            "only object labels belong in headlines",
        )
    needs_fallback = any(not facts[name]["required"] for name in sentence_facts)
    require(
        needs_fallback == ("fallback_sentence_key" in entry),
        path,
        "exactly optional headline facts require a fallback sentence key",
    )
    signature = frozenset((name, facts[name]["type"]) for name in sentence_facts)
    sentences = [(entry["sentence_key"], signature)]
    if needs_fallback:
        required_signature = frozenset(
            slot for slot in signature if facts[slot[0]]["required"]
        )
        sentences.append((entry["fallback_sentence_key"], required_signature))
    movement_fact = facts.get("movementKind", {})
    if "sentence_variants" in entry:
        require(
            movement_fact == {"type": "movement_kind", "required": False},
            path,
            "sentence variants require an optional movementKind",
        )
        variants = entry["sentence_variants"]
        fields(variants, MOVEMENT_VARIANTS, f"{path}.sentence_variants")
        sentences.extend((key, signature) for key in variants.values())
    else:
        require(
            movement_fact.get("type") != "movement_kind",
            path,
            "movementKind requires sentence variants",
        )
    local_keys = set()
    for key, slots in sentences:
        require(matches(KEY, key), path, "invalid sentence key")
        require(key not in label_keys, path, "sentence key is already used as a label")
        unique(local_keys, key, path)
        require(
            sentence_contracts.setdefault(key, slots) == slots,
            path,
            f"shared sentence {key} has incompatible placeholders",
        )


def validate_manifest(manifest):
    """Reject unknown fields and incomplete or contradictory catalogue entries."""
    fields(manifest, {"version", "labels", "groups", "actions"}, "manifest")
    require(
        type(manifest["version"]) is int and manifest["version"] == 1,
        "version",
        "expected 1",
    )
    fields(manifest["labels"], LABELS, "labels")
    keys = set()
    for name, key in manifest["labels"].items():
        require(matches(KEY, key), f"labels.{name}", "invalid translation key")
        unique(keys, key, "translation keys")

    groups = manifest["groups"]
    require(isinstance(groups, list) and groups, "groups", "expected a nonempty array")
    group_codes, group_orders = set(), set()
    for index, group in enumerate(groups):
        path = f"groups[{index}]"
        fields(group, {"code", "order", "label_key"}, path)
        require(matches(KEY, group["label_key"]), path, "invalid group label key")
        unique(keys, group["label_key"], "translation keys")
        require(matches(CODE, group["code"]), path, "invalid group code")
        require(positive_int(group["order"]), path, "order must be a positive integer")
        unique(group_codes, group["code"], "group codes")
        unique(group_orders, group["order"], "group orders")

    actions = manifest["actions"]
    require(
        isinstance(actions, list) and actions, "actions", "expected a nonempty array"
    )
    action_codes, action_orders = set(), set()
    sentence_contracts = {}
    for index, entry in enumerate(actions):
        path = f"actions[{index}]"
        fields(entry, ACTION_FIELDS, path, optional=OPTIONAL_ACTION_FIELDS)
        code = entry["code"]
        require(matches(CODE, code), path, "invalid action code")
        path = f"{path} ({code})"
        unique(action_codes, code, "action codes")
        group, order = entry["group"], entry["order"]
        require(member(group, group_codes), path, "unknown filter group")
        require(positive_int(order), path, "order must be a positive integer")
        unique(action_orders, (group, order), "action orders within a group")

        version = entry["fact_schema_version"]
        require(
            positive_int(version) and version == 1,
            path,
            "unsupported fact schema version",
        )
        require(member(entry["action"], COARSE_ACTIONS), path, "unknown coarse action")
        require(
            matches(CODE, entry["object_type"]) and len(entry["object_type"]) <= 80,
            path,
            "invalid object type",
        )
        correction, comparison = entry["correction"], entry["comparison_kind"]
        require(type(correction) is bool, path, "correction must be a boolean")
        require(member(comparison, COMPARISONS), path, "unknown comparison kind")
        require(
            correction == (comparison != "none"),
            path,
            "correction and comparison kind disagree",
        )
        hide = entry["hide_in_all_except_recorded_measurements"]
        require(type(hide) is bool, path, "recording shortcut flag must be a boolean")
        require(
            not (hide and correction),
            path,
            "corrections cannot be hidden by the recording shortcut",
        )
        journals = entry["journals"]
        require(
            journals in (["none"], ["admin"], ["personal"], ["admin", "personal"]),
            path,
            "invalid journals",
        )
        require(
            group != "technical" or journals == ["none"],
            path,
            "technical actions cannot appear in journals",
        )
        facts = entry["facts"]
        require(isinstance(facts, dict), path, "facts must be an object")
        for name, spec in facts.items():
            fact_path = f"{path}.facts.{name}"
            require(matches(PLACEHOLDER, name), fact_path, "invalid placeholder name")
            fields(spec, {"type", "required"}, fact_path)
            require(member(spec["type"], FACT_TYPES), fact_path, "unknown fact type")
            require(
                type(spec["required"]) is bool,
                fact_path,
                "required must be a boolean",
            )
            require(
                spec["type"] != "movement_kind" or name == "movementKind",
                fact_path,
                "movement_kind must use the movementKind fact",
            )
        validate_sentences(entry, keys, sentence_contracts, path)

    require(
        {group for group, _ in action_orders} == group_codes,
        "groups",
        "every group must contain an action",
    )


def reject_duplicate_keys(pairs):
    result = {}
    for key, value in pairs:
        require(key not in result, "manifest JSON", f"duplicate key {key!r}")
        result[key] = value
    return result


def load_manifest(path=MANIFEST):
    manifest = json.loads(
        path.read_text(encoding="utf-8"), object_pairs_hook=reject_duplicate_keys
    )
    validate_manifest(manifest)
    return manifest


@cache
def _actions_by_code():
    return {entry["code"]: entry for entry in load_manifest()["actions"]}


def fact_matches(kind, value):
    if kind == "movement_kind":
        return member(value, MOVEMENT_KINDS)
    if kind == "count":
        return type(value) is int and value >= 0
    if kind == "value":
        return (
            type(value) is int
            or (type(value) is float and isfinite(value))
            or matches(DECIMAL, value)
        )
    return (
        isinstance(value, str)
        and bool(value.strip())
        and not any(marker in value for marker in ("@", "://", "\r", "\n"))
    )


def validate_action_facts(code, *, action, object_type, facts):
    """Return the fact schema version for a validated code, coarse pair and payload."""
    entry = _actions_by_code().get(code) if isinstance(code, str) else None
    require(entry is not None, "audit action", "unknown code")
    require(
        (action, object_type) == (entry["action"], entry["object_type"]),
        code,
        "incompatible action or object type",
    )
    require(isinstance(facts, dict), code, "facts must be an object")
    expected = entry["facts"]
    for name, spec in expected.items():
        if name not in facts:
            require(not spec["required"], code, f"missing required fact {name}")
            continue
        require(
            fact_matches(spec["type"], facts[name]),
            code,
            f"invalid fact {name}: expected {spec['type']}",
        )
    require(facts.keys() <= expected.keys(), code, "unexpected facts")
    return entry["fact_schema_version"]
