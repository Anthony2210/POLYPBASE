"""Track the text users confirm they printed on box labels."""

import hashlib

from django.conf import settings
from django.db import IntegrityError, transaction
from django.http import Http404
from django.utils import timezone
from django.utils.translation import get_language
from rest_framework.exceptions import PermissionDenied, ValidationError

from apps.audit.models import AuditLog
from apps.audit.writer import prepare_audit_action
from apps.cultures.box_identity import box_strain_display_names

from .models import Box, BoxLabelPrintJob, BoxLabelPrintState
from .transferred_boxes import refuse_transferred_boxes


_REASON_ORDER = (
    ("local_code", "code_changed"),
    ("species_name", "species_changed"),
    ("strain_name", "strain_name_changed"),
)


def box_label_fingerprint(box, strain_name):
    """Hash the three displayed text values; QR URLs are deliberately excluded."""
    values = {
        # Box.global_code is the institution's Local ID printed by QrLabel.
        "local_code": box.global_code,
        "species_name": box.strain.species.scientific_name,
        "strain_name": (strain_name or "").strip(),
    }
    return {
        key: hashlib.sha256(value.encode("utf-8")).hexdigest()
        for key, value in values.items()
    }


def current_box_label_language():
    return (get_language() or settings.LANGUAGE_CODE).split("-")[0]


def box_label_strain_names(boxes):
    """Resolve each box name in its recorded print language, or current language."""
    groups = {}
    for box in boxes:
        state = next(
            (
                item
                for item in getattr(box, "_label_print_states", ())
                if item.organization_id == box.organization_id
            ),
            None,
        )
        language = (
            state.label_language if state else None
        ) or current_box_label_language()
        groups.setdefault(language, []).append(box)

    names_by_box = {}
    for language, language_boxes in groups.items():
        names_by_strain = box_strain_display_names(language_boxes, language=language)
        names_by_box.update(
            {box.pk: names_by_strain.get(box.strain_id) for box in language_boxes}
        )
    return names_by_box


def box_label_to_print_reason(box, strain_name, state=None):
    if state is None:
        return "new_box"
    previous = state.fingerprint
    current = box_label_fingerprint(box, strain_name)
    for field, reason in _REASON_ORDER:
        if previous.get(field) != current[field]:
            return reason
    return None


def _existing_job(*, organization, actor, request_id, box_ids):
    job = BoxLabelPrintJob.objects.filter(
        organization=organization, request_id=request_id
    ).first()
    if job is None:
        return None
    if job.created_by_id != actor.pk:
        raise PermissionDenied("This confirmation identifier is already in use.")
    if job.box_ids != box_ids:
        raise ValidationError("This confirmation identifier has a different payload.")
    return {"count": job.box_count, "idempotent": True}


def confirm_box_labels_printed(*, organization, actor, request_id, box_ids):
    """Record a scoped user confirmation, its per-box text fingerprints, and audit.

    Callers must provide the active institution and an actor authorized to write
    its laboratory data. The request ID makes retries idempotent; the transaction
    keeps the receipt, last-print states, and single audit row consistent.
    """
    ordered_ids = sorted(box_ids)
    with transaction.atomic():
        existing = _existing_job(
            organization=organization,
            actor=actor,
            request_id=request_id,
            box_ids=ordered_ids,
        )
        if existing is not None:
            return existing

        try:
            with transaction.atomic():
                BoxLabelPrintJob.objects.create(
                    organization=organization,
                    request_id=request_id,
                    box_ids=ordered_ids,
                    created_by=actor,
                    box_count=len(ordered_ids),
                )
        except IntegrityError:
            existing = _existing_job(
                organization=organization,
                actor=actor,
                request_id=request_id,
                box_ids=ordered_ids,
            )
            if existing is None:
                raise
            return existing

        boxes = list(
            Box.objects.filter(
                organization=organization,
                merged_into__isnull=True,
                pk__in=ordered_ids,
            )
            .select_for_update(of=("self",))
            .select_related("strain__species")
            .order_by("pk")
        )
        if len(boxes) != len(ordered_ids):
            raise Http404("One or more boxes are not available in this institution.")
        # Rolls back the receipt above too: a refusal leaves no trace.
        refuse_transferred_boxes(boxes)

        label_language = current_box_label_language()
        names_by_strain = box_strain_display_names(boxes, language=label_language)
        printed_at = timezone.now()
        for box in boxes:
            BoxLabelPrintState.objects.update_or_create(
                box=box,
                organization=organization,
                defaults={
                    "printed_at": printed_at,
                    "printed_by": actor,
                    "label_language": label_language,
                    "fingerprint": box_label_fingerprint(
                        box, names_by_strain.get(box.strain_id)
                    ),
                },
            )

        action = prepare_audit_action(
            "box_labels_printed",
            action=AuditLog.Action.UPDATE,
            object_type="box_label_print_job",
            facts={"count": len(boxes)},
        )
        AuditLog.objects.create(
            organization=organization,
            user=actor,
            action=AuditLog.Action.UPDATE,
            object_type="box_label_print_job",
            object_id=str(request_id),
            description=f"Confirmed printing of {len(boxes)} box labels",
            metadata={
                "event": action["code"],
                "fact_schema_version": action["fact_schema_version"],
                "facts": action["facts"],
                "box_count": len(boxes),
                "valeurs": {"box_count": len(boxes)},
                "request_id": str(request_id),
            },
        )
        return {"count": len(boxes), "idempotent": False}
