"""Disclosure boundary for catalogue DNA proof links; not used by current journals."""

from apps.accounts.permissions import get_active_organization_ids
from apps.cultures.models import BoxDnaValidation

from .catalogue import DNA_PROOF_LABEL, is_https_link


def project_dna_proof_link(*, request, box_id, href):
    """Return a labelled link only if the authorized box page exposes this proof.

    The caller must first authorize the audit row and resolve its box reference
    within the active institution. Old, replaced or revoked URLs must not be
    disclosed just because they survive in the audit metadata.
    """
    if not request.user.is_authenticated or not is_https_link(href):
        return None
    organization_ids = get_active_organization_ids(request)
    if (
        not organization_ids
        or not BoxDnaValidation.objects.filter(
            box_id=box_id,
            box__organization_id__in=organization_ids,
            revoked_at__isnull=True,
            evidence_url=href,
        ).exists()
    ):
        return None
    return {"href": href, "label_key": DNA_PROOF_LABEL}
