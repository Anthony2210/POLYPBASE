"""Disclosure boundary for catalogue DNA proof links."""

from apps.accounts.permissions import get_active_organization_ids
from apps.cultures.models import BoxDnaValidation

from .catalogue import DNA_PROOF_LABEL, is_https_link


def project_dna_proof_link(*, request, box_id, href):
    """Return a labelled link only if the authorized box page exposes this proof.

    The caller must first authorize the audit row and resolve its box reference
    within the active institution. Old, replaced or revoked URLs must not be
    disclosed just because they survive in the audit metadata.
    """
    return next(iter(project_dna_proof_links(request, [(box_id, href)]).values()), None)


def project_dna_proof_links(request, references):
    """Apply the same disclosure rule once for a page of authorized rows."""
    references = {(box_id, href) for box_id, href in references if is_https_link(href)}
    if not references or not request.user.is_authenticated:
        return {}
    organization_ids = get_active_organization_ids(request)
    active = BoxDnaValidation.objects.filter(
        box_id__in={box_id for box_id, _ in references},
        box__organization_id__in=organization_ids,
        revoked_at__isnull=True,
        evidence_url__in={href for _, href in references},
    ).values_list("box_id", "evidence_url")
    return {
        (box_id, href): {"href": href, "label_key": DNA_PROOF_LABEL}
        for box_id, href in active
        if (box_id, href) in references
    }
