"""Organization-scoped typed identities; codes remain ambiguous evidence."""

from django.db.models import BooleanField, Case, Value, When

from .expressions import AuditBoxId
from .models import AuditLog


def box_audits(*, organization_id, box_ids, codes=(), include_donation_lifecycle=False):
    scoped = AuditLog.objects.filter(organization_id=organization_id, object_type="box")
    numeric = scoped.alias(box_identity=AuditBoxId("metadata")).filter(
        box_identity__in=box_ids
    )
    if not codes and not include_donation_lifecycle:
        return numeric.annotate(
            is_numeric_box_audit=Value(True, output_field=BooleanField())
        )
    # Separate PK branches let each identity use its own composite index. UNION
    # deduplicates audits matching multiple identities before loading instances.
    numeric_ids = numeric.order_by().values("pk")
    identity_ids = [numeric_ids]
    if codes:
        identity_ids.append(scoped.filter(object_id__in=codes).order_by().values("pk"))
    if include_donation_lifecycle:
        identity_ids.append(
            AuditLog.objects.filter(
                organization_id=organization_id,
                object_type="box_donation_proposal",
                action__in=(AuditLog.Action.TRANSFER, AuditLog.Action.ARCHIVE),
                metadata__transition__in=(
                    "active->transferred",
                    "transferred->active",
                ),
            )
            .alias(box_identity=AuditBoxId("metadata"))
            .filter(box_identity__in=box_ids)
            .order_by()
            .values("pk")
        )
    # Every branch enforces organization scope; fetch selected rows by PK rather
    # than encouraging an outer organization/date scan instead of PK lookups.
    return (
        AuditLog.objects.filter(pk__in=identity_ids[0].union(*identity_ids[1:]))
        .alias(box_identity=AuditBoxId("metadata"))
        .annotate(
            is_numeric_box_audit=Case(
                When(box_identity__in=box_ids, then=Value(True)),
                default=Value(False),
                output_field=BooleanField(),
            )
        )
    )


def box_donation_lifecycle_audits(*, organization_id, box_ids):
    """Donation handover/return audits carrying box lifecycle transitions."""
    return (
        AuditLog.objects.filter(
            organization_id=organization_id,
            object_type="box_donation_proposal",
            action__in=(AuditLog.Action.TRANSFER, AuditLog.Action.ARCHIVE),
            metadata__transition__in=("active->transferred", "transferred->active"),
        )
        .alias(box_identity=AuditBoxId("metadata"))
        .filter(box_identity__in=box_ids)
        .annotate(is_numeric_box_audit=Value(True, output_field=BooleanField()))
    )


def numeric_box_audit_values(audits):
    """Keep database membership; decoded JSON floats can lose numeric precision."""
    fields = AuditLog._meta.concrete_fields
    return [
        {field.attname: getattr(audit, field.attname) for field in fields}
        for audit in sorted(audits, key=lambda audit: audit.pk)
        if audit.is_numeric_box_audit
    ]
