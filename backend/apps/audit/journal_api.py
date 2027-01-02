"""Authorized catalogue projections for the administration and personal journals."""

import re
import unicodedata
from datetime import date, datetime, time, timedelta
from urllib.parse import quote
from zoneinfo import ZoneInfo, ZoneInfoNotFoundError

from django.core import signing
from django.db.models import Count, Exists, OuterRef, Q
from django.utils import timezone
from django.utils.crypto import constant_time_compare, salted_hmac
from rest_framework.exceptions import PermissionDenied, ValidationError
from rest_framework.permissions import IsAuthenticated
from rest_framework.response import Response
from rest_framework.views import APIView


from apps.accounts.models import OrganizationMembership
from apps.accounts.permissions import (
    get_required_active_organization_from_request,
    user_can_administer_organization,
    user_is_org_admin,
)
from apps.accounts.profile_photo_api import photo_urls_for_members

from apps.measurements.services import get_measurement_editability
from apps.cultures.models import BoxLocalIdAlias
from apps.cultures.movement_removal_history import MAX_MOVEMENT_REMOVAL_REASON_LENGTH

from .catalogue import load_manifest
from .models import AuditJournalProjection
from .proof_links import project_dna_proof_links
from .services import parse_audit_pagination, resolve_audit_measurements
from .journal_projection import (
    ACTIONS,
    GENERIC_ACTION,
    _comparison,
    _safe_box_code,
    _safe_text,
    _canonical_boxes_by_code,
    _canonical_boxes_by_id,
    ensure_journal_projections,
    missing_sentence_facts,
)
from .zone_projection import project_audit_zone_visibility

MANIFEST = load_manifest()
CURSOR_SALT = "audit.journal.cursor.v1"
CURSOR_ID_SALT = "audit.journal.cursor.id.v1"
AUTHOR_KEY_SALT = "audit.journal.author.v1"
AUTHOR_KEY_LENGTH = 32
GROUPS = MANIFEST["groups"]
VISIBLE_CODES = {
    code: action
    for code, action in ACTIONS.items()
    if "admin" in action["journals"] or "personal" in action["journals"]
}

RECORDED_TEXT_MAX_LENGTH = 300
RECORDED_TEXT_EMAIL_MASK = "***"
# Any token holding "@" is masked, so a recorded line never carries an address.
EMAIL_LIKE_TOKEN = re.compile(r"\S*@\S*")
# Fact types that can be shown as detail lines when a sentence cannot be built.
FACT_DETAIL_FIELDS = {
    "box_code": "global_code",
    "species": "species_name",
    "strain_code": "strain_code",
    "location": "location",
    "probe_code": "probe",
    "person": "person",
    "note": "note",
}


def _recorded_text(value):
    """Return the stored description as one safe display line, or None."""
    if not isinstance(value, str):
        return None
    text = " ".join(value.split())
    text = "".join(
        char for char in text if unicodedata.category(char) not in {"Cc", "Cf"}
    )
    truncated = len(text) > RECORDED_TEXT_MAX_LENGTH
    text = text[:RECORDED_TEXT_MAX_LENGTH]
    text = EMAIL_LIKE_TOKEN.sub(RECORDED_TEXT_EMAIL_MASK, text).strip()
    if truncated or len(text) > RECORDED_TEXT_MAX_LENGTH:
        text = text[: RECORDED_TEXT_MAX_LENGTH - 1].rstrip() + "\u2026"
    return text or None


def _facts_as_details(action, facts, *, has_box, location):
    """Keep the facts of an incomplete sentence as labelled detail values."""
    details = {}
    for name, spec in action.get("facts", {}).items():
        field = FACT_DETAIL_FIELDS.get(spec.get("type"))
        value = facts.get(name)
        if field is None or value is None:
            continue
        if field == "global_code" and has_box:
            continue
        if field == "location" and value == location:
            continue
        details[field] = value
    return details


def _movement_removal_details(log):
    """Return only allowlisted, bounded facts for a removed movement event."""
    metadata = log.metadata if isinstance(log.metadata, dict) else {}
    values = metadata.get("valeurs")
    values = values if isinstance(values, dict) else metadata

    def location(*keys):
        for key in keys:
            value = _safe_text(values.get(key), maximum=120)
            if value:
                return value
        return None

    moved_date = values.get("date_deplacement", values.get("moved_date"))
    parsed_date = None
    if isinstance(moved_date, str):
        try:
            parsed_date = date.fromisoformat(moved_date)
        except ValueError:
            pass
        if parsed_date is not None and parsed_date.isoformat() != moved_date:
            parsed_date = None

    raw_reason = values.get("note", values.get("reason"))
    reason = (
        _safe_text(
            raw_reason[:MAX_MOVEMENT_REMOVAL_REASON_LENGTH],
            maximum=MAX_MOVEMENT_REMOVAL_REASON_LENGTH,
        )
        if isinstance(raw_reason, str)
        else None
    )
    result = {
        "origin": location("ancienne_zone", "from_zone", "origin"),
        "destination": location("nouvelle_zone", "to_zone", "destination"),
        "moved_date": parsed_date.isoformat() if parsed_date else None,
        "reason": reason or "",
    }
    return (
        result
        if result["origin"] and result["destination"] and result["moved_date"]
        else None
    )


def _required_date(value, name):
    try:
        parsed = date.fromisoformat(value)
    except (TypeError, ValueError):
        raise ValidationError({name: "Use an ISO date (YYYY-MM-DD)."}) from None
    if parsed.isoformat() != value:
        raise ValidationError({name: "Use an ISO date (YYYY-MM-DD)."})
    return parsed


def _period_bounds(params, display_zone):
    period = params.get("period", "7d")
    if period not in {"7d", "30d", "this_month", "all", "custom"}:
        raise ValidationError({"period": "Unsupported period."})
    if period == "all":
        if params.get("from") or params.get("to"):
            raise ValidationError({"period": "Do not combine all with from/to."})
        return None, None, period

    today = timezone.now().astimezone(display_zone).date()
    if period == "7d":
        first_day = today - timedelta(days=6)
        last_day = today
    elif period == "30d":
        first_day = today - timedelta(days=29)
        last_day = today
    elif period == "this_month":
        first_day = today.replace(day=1)
        last_day = today
    else:
        first_day = _required_date(params.get("from"), "from")
        last_day = _required_date(params.get("to"), "to")
        if last_day < first_day:
            raise ValidationError({"to": "Must be on or after from."})

    start = datetime.combine(first_day, time.min, tzinfo=display_zone)
    end = datetime.combine(last_day + timedelta(days=1), time.min, tzinfo=display_zone)
    return start, end, period


def _parse_types(raw):
    if not raw:
        return None
    selected = [part.strip() for part in raw.split(",") if part.strip()]
    allowed = set(VISIBLE_CODES) | {GENERIC_ACTION}
    invalid = sorted(set(selected) - allowed)
    if invalid:
        raise ValidationError({"type": "Unknown action type."})
    return set(selected)


def _base_projection_queryset(*, organization_id, actor, journal):
    queryset = AuditJournalProjection.objects.filter(
        audit__organization_id=organization_id,
    )
    if actor is not None:
        queryset = queryset.filter(audit__user_id=actor.pk, personal_visible=True)
    elif journal == "admin":
        queryset = queryset.filter(admin_visible=True)
    else:
        queryset = queryset.filter(personal_visible=True)
    queryset = queryset.filter(
        Q(box__isnull=True) | Q(box__organization_id=organization_id),
    )
    return queryset


def _apply_period(queryset, start, end):
    if start is not None:
        queryset = queryset.filter(audit__created_at__gte=start)
    if end is not None:
        queryset = queryset.filter(audit__created_at__lt=end)
    return queryset


def _apply_search(queryset, search, *, organization_id):
    for term in search.split():
        alias_match = BoxLocalIdAlias.objects.filter(
            Q(box_id=OuterRef("box_id")) | Q(box__merged_into_id=OuterRef("box_id")),
            box__organization_id=organization_id,
            code__icontains=term,
        )
        condition = (
            Q(search_text__icontains=term)
            | Q(box__global_code__icontains=term)
            | Q(box__previous_global_code__icontains=term)
            | Exists(alias_match)
            | Q(box__strain__species__scientific_name__icontains=term)
            | Q(location_name__icontains=term)
            | Q(author_name__icontains=term)
        )
        # Unknown entries show their recorded description, so it is searchable
        # too. A term with "@" never matches it: addresses are masked on screen.
        if "@" not in term:
            condition |= Q(
                action_code=GENERIC_ACTION,
                audit__description__icontains=term,
            )
        queryset = queryset.filter(condition)
    return queryset


def _apply_shortcut(queryset, shortcut):
    if shortcut == "all":
        return queryset
    if shortcut == "corrections_only":
        return queryset.filter(is_correction=True)
    if shortcut == "all_except_recorded_measurements":
        return queryset.filter(hides_recorded_measurement=False)
    raise ValidationError({"shortcut": "Unsupported shortcut."})


def _people_options(queryset):
    people = (
        queryset.exclude(author_name="")
        .values_list("author_name", flat=True)
        .distinct()
        .order_by("author_name")
    )
    result = []
    for value in people:
        name = " ".join(value.split()) if isinstance(value, str) else ""
        if name and name not in result:
            result.append(name)
    return [{"name": name} for name in result]


def _catalogue_types(journal, counts):
    result = []
    for group in GROUPS:
        group_actions = sorted(
            (
                action
                for action in ACTIONS.values()
                if action["group"] == group["code"] and journal in action["journals"]
            ),
            key=lambda action: action["order"],
        )
        for action in group_actions:
            result.append(
                {
                    "code": action["code"],
                    "group": action["group"],
                    "sentence_key": action["sentence_key"],
                    "count": counts.get(action["code"], 0),
                }
            )
    result.append(
        {
            "code": GENERIC_ACTION,
            "group": "references",
            "sentence_key": "auditActionLegacyGenericText",
            "count": counts.get(GENERIC_ACTION, 0),
        }
    )
    return result


def _cursor_identifier(audit_id):
    return salted_hmac(CURSOR_ID_SALT, str(audit_id), algorithm="sha256").hexdigest()


def _author_key(organization_id, user_id):
    """Return an opaque author key, stable inside one institution's journal.

    The key is keyed by the server secret and the institution, so it reveals
    neither the user ID nor an address, and two institutions never share it.
    """
    value = f"{organization_id}:{user_id}"
    digest = salted_hmac(AUTHOR_KEY_SALT, value, algorithm="sha256").hexdigest()
    return digest[:AUTHOR_KEY_LENGTH]


def _encode_cursor(audit):
    return signing.dumps(
        {
            "created_at": audit.created_at.isoformat(),
            "audit_key": _cursor_identifier(audit.pk),
        },
        salt=CURSOR_SALT,
    )


def _decode_cursor(value):
    if not value:
        return None
    if len(value) > 512:
        raise ValidationError({"cursor": "Invalid journal cursor."})
    try:
        payload = signing.loads(value, salt=CURSOR_SALT)
        created_at = datetime.fromisoformat(payload["created_at"])
        audit_key = payload["audit_key"]
    except (signing.BadSignature, KeyError, TypeError, ValueError):
        raise ValidationError({"cursor": "Invalid journal cursor."}) from None
    if (
        not timezone.is_aware(created_at)
        or not isinstance(audit_key, str)
        or re.fullmatch(r"[0-9a-f]{64}", audit_key) is None
    ):
        raise ValidationError({"cursor": "Invalid journal cursor."})
    return created_at, audit_key


def _cursor_audit_id(queryset, created_at, audit_key):
    candidates = queryset.filter(audit__created_at=created_at).values_list(
        "audit_id", flat=True
    )
    for audit_id in candidates.iterator(chunk_size=500):
        if constant_time_compare(_cursor_identifier(audit_id), audit_key):
            return audit_id
    raise ValidationError({"cursor": "Invalid journal cursor."})


def _box_code_fact_values(projections):
    codes = set()
    for projection in projections:
        action = ACTIONS.get(projection.action_code)
        facts = projection.facts if isinstance(projection.facts, dict) else {}
        if action is None:
            continue
        for name, spec in action.get("facts", {}).items():
            if spec.get("type") != "box_code":
                continue
            value = facts.get(name)
            code = _safe_box_code(value) if isinstance(value, str) else None
            if code:
                codes.add(code)
    return codes


def _refresh_box_code_facts(action_code, facts, canonical_boxes_by_code):
    action = ACTIONS.get(action_code)
    if action is None:
        return
    for name, spec in action.get("facts", {}).items():
        if spec.get("type") != "box_code" or name not in facts:
            continue
        value = facts[name]
        code = _safe_box_code(value) if isinstance(value, str) else None
        box = canonical_boxes_by_code.get(code) if code else None
        current_code = _safe_box_code(box.global_code) if box is not None else None
        if current_code is None:
            facts.pop(name, None)
        else:
            facts[name] = current_code


def _safe_comparison(value):
    if not isinstance(value, dict) or value.get("available") is not True:
        return {"available": False, "label_key": "auditComparisonUnavailable"}
    return {
        "available": True,
        "before": value.get("before", {}),
        "after": value.get("after", {}),
    }


def _editable_measurement(log, measurements_by_id, *, user):
    if log.action not in {"entry", "update"}:
        return None
    metadata = log.metadata if isinstance(log.metadata, dict) else {}
    measurement_id = metadata.get("measurement_id")
    if type(measurement_id) is not int or measurement_id <= 0:
        return None
    measurement = measurements_by_id.get(measurement_id)
    if measurement is None:
        return None
    editability = get_measurement_editability(
        user=user,
        measurement=measurement,
        # The caller has already authorized this user as an active institution admin.
        role=OrganizationMembership.Role.ADMIN,
    )
    if not editability["can_edit"]:
        return None
    return {
        "id": measurement.id,
        "box_id": measurement.box_id,
        "box_code": measurement.box.global_code,
    }


def _resolve_admin_journal_members(page, *, viewer, organization_id):
    """Batch active visible memberships and shown photo URLs for admin rows."""
    author_user_ids = {
        projection.audit.user_id
        for projection in page
        if not projection.legacy_import
        and projection.author_name
        and projection.audit.user_id is not None
    }
    if not author_user_ids:
        return {}, {}
    memberships = list(
        OrganizationMembership.objects.filter(
            organization_id=organization_id,
            organization__is_active=True,
            user_id__in=author_user_ids | {viewer.pk},
            is_active=True,
            user__is_active=True,
        ).select_related("organization")
    )
    viewer_is_active_member = any(
        membership.user_id == viewer.pk for membership in memberships
    )
    visible_members = {
        membership.user_id: membership
        for membership in memberships
        if membership.user_id in author_user_ids and not membership.is_hidden_from_team
    }
    photo_urls = photo_urls_for_members(
        viewer_is_active_member=viewer_is_active_member,
        user_ids=visible_members.keys(),
    )
    return visible_members, photo_urls


def _row_projection(
    projection,
    *,
    log,
    organization_id,
    canonical_boxes,
    canonical_boxes_by_code,
    proof_link,
    editable_measurement=None,
    include_member_cards=False,
    active_member=None,
    photo_url=None,
):
    action = ACTIONS.get(projection.action_code)
    facts = dict(projection.facts or {})
    _refresh_box_code_facts(projection.action_code, facts, canonical_boxes_by_code)
    code = projection.action_code
    sentence_key = action["sentence_key"] if action else "auditActionLegacyGenericText"
    details = dict(projection.detail_facts or {})
    location = _safe_text(projection.location_name, maximum=120) or None
    movement_details = (
        _movement_removal_details(log) if code == "box_movement_removed" else None
    )
    sentence_facts_missing = False
    if action:
        if missing_sentence_facts(code, facts):
            fallback = action.get("fallback_sentence_key")
            if fallback:
                sentence_key = fallback
            else:
                # Older rows can lack a fact the sentence needs. The client then
                # shows the action's own label and the facts that are available.
                sentence_facts_missing = True
        movement = facts.get("movementKind")
        variants = action.get("sentence_variants", {})
        if movement in variants and not sentence_facts_missing:
            sentence_key = variants[movement]
        if code == "institution_species_updated":
            sentence_key = (
                _species_edit_sentence(variants, facts, details) or sentence_key
            )

    person_name = projection.author_name or None
    if projection.legacy_import:
        person = {"label_key": "auditPersonLegacyImport"}
    elif person_name:
        person = {"name": person_name}
        # Two people can share a name: the key tells them apart without an ID.
        if projection.audit.user_id is not None:
            person["key"] = _author_key(organization_id, projection.audit.user_id)
    else:
        person = {"label_key": "auditPersonUnknownAuthor"}
    if include_member_cards:
        person["photo_url"] = photo_url if active_member is not None else None
        if active_member is not None and person_name and not projection.legacy_import:
            person["member"] = {
                "role": active_member.role,
                "role_label": active_member.get_role_display(),
                "is_responsable": active_member.is_responsable,
                "organization_name": active_member.organization.name,
            }

    box_payload = None
    box = canonical_boxes.get(projection.box_id)
    if box is not None and box.organization_id == organization_id:
        current_code = _safe_box_code(box.global_code)
        if current_code:
            former = _safe_box_code(box.previous_global_code)
            if log.object_type == "box" and log.object_id != box.global_code:
                former = _safe_box_code(log.object_id) or former
            box_payload = {
                "code": current_code,
                "href": f"/boxes/{quote(current_code, safe='')}",
                "formerly": former if former and former != current_code else None,
                "species": _safe_text(box.strain.species.scientific_name),
            }

    if sentence_facts_missing:
        details = {
            **_facts_as_details(
                action, facts, has_box=box_payload is not None, location=location
            ),
            **details,
        }

    comparison = None
    if action and action["correction"]:
        stored = projection.comparison
        if log.metadata != projection.audit.metadata:
            # Rows written before write-time masking still store foreign zone
            # names; rebuild the comparison from the masked metadata instead.
            stored = _comparison(log, code)
        comparison = _safe_comparison(stored)

    result = {
        "created_at": log.created_at.isoformat(),
        "person": person,
        "action_code": code,
        "group": action["group"] if action else projection.group_code,
        "sentence_key": sentence_key,
        "sentence_facts_missing": sentence_facts_missing,
        "facts": facts,
        "details": details,
        "movement_removed": movement_details,
        "box": box_payload,
        "location": location,
        "comparison": comparison,
        "proof_link": proof_link,
        "recorded_text": (
            _recorded_text(log.description) if code == GENERIC_ACTION else None
        ),
    }
    if editable_measurement is not None:
        result["editable_measurement"] = editable_measurement
    return result


def _species_edit_sentence(variants, facts, details):
    name = details.get("scientific_name")
    aphia = details.get("worms_aphia_id")
    if name is not None and aphia is not None:
        return None
    if aphia is not None:
        before, after = aphia["before"], aphia["after"]
        if before is None:
            details["worms_aphia_id"] = after
            variant = "worms_linked"
        elif after is None:
            details["worms_aphia_id"] = before
            variant = "worms_removed"
        else:
            variant = "worms_changed"
        if "species" in facts:
            return variants[variant]
    elif name is not None:
        # The name pair is already part of this headline.
        facts.update(details.pop("scientific_name"))
        return variants["name_changed"]["sentence_key"]
    return None


def journal_page_params(params):
    if "offset" in params:
        raise ValidationError({"offset": "Use cursor pagination instead of offset."})
    limit, _ = parse_audit_pagination(params)
    return limit, _decode_cursor(params.get("cursor"))


def journal_page(base, *, limit, cursor):
    """Paginate a caller-scoped projection queryset without exposing audit IDs."""
    page_queryset = base
    if cursor is not None:
        cursor_created_at, cursor_audit_key = cursor
        cursor_audit_id = _cursor_audit_id(base, cursor_created_at, cursor_audit_key)
        page_queryset = page_queryset.filter(
            Q(audit__created_at__lt=cursor_created_at)
            | Q(audit__created_at=cursor_created_at, audit_id__lt=cursor_audit_id)
        )
    page = list(
        page_queryset.select_related("audit__user", "box__strain__species").order_by(
            "-audit__created_at", "-audit_id"
        )[: limit + 1]
    )
    has_more = len(page) > limit
    page = page[:limit]
    next_cursor = _encode_cursor(page[-1].audit) if has_more else None
    return page, has_more, next_cursor


def _proof_reference(projection, log, canonical_boxes, organization_id):
    if projection.action_code not in {
        "box_dna_validation_added",
        "box_dna_validation_updated",
        "box_dna_validation_revoked",
    }:
        return None
    box = canonical_boxes.get(projection.box_id)
    if (
        box is None
        or box.organization_id != organization_id
        or not _safe_box_code(box.global_code)
    ):
        return None
    metadata = log.metadata if isinstance(log.metadata, dict) else {}
    after = metadata.get("after") if isinstance(metadata.get("after"), dict) else {}
    before = metadata.get("before") if isinstance(metadata.get("before"), dict) else {}
    href = after.get("evidence_url") or before.get("evidence_url")
    return (box.pk, href) if isinstance(href, str) else None


def render_journal_rows(
    page,
    *,
    request,
    organization_id,
    editable_measurements_by_audit_id=None,
    include_member_cards=False,
):
    """Render authorized projections with the journal's batched disclosure rules."""
    canonical_boxes = _canonical_boxes_by_id(
        (projection.box_id for projection in page), organization_id=organization_id
    )
    canonical_boxes_by_code = _canonical_boxes_by_code(
        _box_code_fact_values(page), organization_id=organization_id
    )
    # Stored rows are masked on read: foreign zone references become null.
    visible_logs = project_audit_zone_visibility(
        [projection.audit for projection in page], organization_id=organization_id
    )
    proof_references = [
        _proof_reference(projection, log, canonical_boxes, organization_id)
        for projection, log in zip(page, visible_logs, strict=True)
    ]
    proof_links = project_dna_proof_links(
        request, (reference for reference in proof_references if reference is not None)
    )
    visible_members = {}
    photo_urls = {}
    if include_member_cards:
        visible_members, photo_urls = _resolve_admin_journal_members(
            page, viewer=request.user, organization_id=organization_id
        )
    editable_measurements_by_audit_id = editable_measurements_by_audit_id or {}
    return [
        _row_projection(
            projection,
            log=log,
            organization_id=organization_id,
            canonical_boxes=canonical_boxes,
            canonical_boxes_by_code=canonical_boxes_by_code,
            proof_link=proof_links.get(reference),
            editable_measurement=editable_measurements_by_audit_id.get(
                projection.audit_id
            ),
            include_member_cards=include_member_cards,
            active_member=visible_members.get(projection.audit.user_id),
            photo_url=photo_urls.get(projection.audit.user_id),
        )
        for projection, log, reference in zip(
            page, visible_logs, proof_references, strict=True
        )
    ]


def _journal_response(request, *, organization_id, journal, actor=None):
    # This is deliberately after caller authorization and scoped by institution
    # and (for the personal journal) the authenticated actor.
    ensure_journal_projections(organization_id=organization_id, actor=actor)

    params = request.query_params
    if journal == "personal" and params.get("person"):
        raise ValidationError(
            {"person": "Person filtering is available only in administration history."}
        )
    try:
        display_zone = ZoneInfo(params.get("timezone", "UTC"))
    except (ZoneInfoNotFoundError, ValueError):
        raise ValidationError({"timezone": "Use a valid IANA time zone."}) from None
    start, end, period = _period_bounds(params, display_zone)

    search = params.get("search", "").strip()
    if len(search) > 200:
        raise ValidationError({"search": "Search is limited to 200 characters."})
    shortcut = params.get("shortcut", "all")
    types = _parse_types(params.get("type", ""))
    limit, cursor = journal_page_params(params)

    base = _base_projection_queryset(
        organization_id=organization_id,
        actor=actor,
        journal=journal,
    )
    base = _apply_period(base, start, end)
    base = _apply_shortcut(base, shortcut)
    if search:
        base = _apply_search(base, search, organization_id=organization_id)

    people_queryset = base
    selected_person = params.get("person", "").strip()
    if selected_person:
        if len(selected_person) > 200:
            raise ValidationError({"person": "Person is limited to 200 characters."})
        base = base.filter(author_name__iexact=selected_person)

    type_counts = {
        row["action_code"]: row["count"]
        for row in base.values("action_code").annotate(count=Count("pk"))
    }
    type_options = _catalogue_types(journal, type_counts)
    if types is not None:
        base = base.filter(action_code__in=types)

    total_count = base.count()
    page, has_more, next_cursor = journal_page(base, limit=limit, cursor=cursor)
    editable_measurements_by_audit_id = {}
    if journal == "admin":
        page_logs = [
            projection.audit
            for projection in page
            if projection.audit.action in {"entry", "update"}
        ]
        measurements_by_id = resolve_audit_measurements(
            page_logs,
            organization_id=organization_id,
        )
        for projection in page:
            editable = _editable_measurement(
                projection.audit,
                measurements_by_id,
                user=request.user,
            )
            if editable is not None:
                editable_measurements_by_audit_id[projection.audit_id] = editable
    results = render_journal_rows(
        page,
        request=request,
        organization_id=organization_id,
        editable_measurements_by_audit_id=editable_measurements_by_audit_id,
        include_member_cards=(journal == "admin"),
    )
    response = {
        "results": results,
        "limit": limit,
        "total_count": total_count,
        "has_more": has_more,
        "next_cursor": next_cursor,
        "period": period,
        "timezone": display_zone.key,
        "types": type_options,
        "shortcuts": [
            "all",
            "all_except_recorded_measurements",
            "corrections_only",
        ],
    }
    if journal == "admin":
        response["people"] = _people_options(people_queryset)
    return Response(response)


class AdminAuditJournalAPIView(APIView):
    permission_classes = [IsAuthenticated]

    def get(self, request):
        if not user_is_org_admin(request.user):
            raise PermissionDenied("This account cannot view the audit journal.")
        organization = get_required_active_organization_from_request(request)
        if not user_can_administer_organization(request.user, organization):
            raise PermissionDenied(
                "This account cannot view the selected institution's journal."
            )
        return _journal_response(
            request,
            organization_id=organization.pk,
            journal="admin",
        )


class PersonalAuditJournalAPIView(APIView):
    permission_classes = [IsAuthenticated]

    def get(self, request):
        organization = get_required_active_organization_from_request(request)
        return _journal_response(
            request,
            organization_id=organization.id,
            journal="personal",
            actor=request.user,
        )
