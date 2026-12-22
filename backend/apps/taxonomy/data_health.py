"""Read-only taxonomy data health checks for ``check_data_health``.

These are the durable categories of ``taxonomy.diagnostics`` (the
``diagnose_global_strain_identity`` scan): the ones backed by current unique
constraints, by model relations, or by the cross-institution identity rules.
The migration-readiness and informational categories of that scan are one-off
pre-migration evidence and are deliberately not repeated here.
"""

from django.db.models import Exists, F, OuterRef, Q

from apps.cultures.data_health import _boxes, _finish, _ids
from apps.cultures.models import Box

from .models import LocalStrainIdentity, Strain


def _strains(organization_id):
    qs = Strain.objects.all()
    if organization_id is not None:
        qs = qs.filter(organization_id=organization_id)
    return qs


def check_box_global_code_duplicate(*, organization_id, example_limit):
    """Boxes sharing one (organization, global_code) (institutional Local ID).

    Source: taxonomy.diagnostics BOX_GLOBAL_CODE_DUPLICATES and the unique
    constraint unique_box_global_code_per_organization.

    Unit: one affected box, counted identically with and without
    --organization-id.
    """
    qs = (
        _boxes(organization_id)
        .annotate(
            duplicated=Exists(
                Box.objects.filter(
                    organization_id=OuterRef("organization_id"),
                    global_code=OuterRef("global_code"),
                ).exclude(pk=OuterRef("pk"))
            )
        )
        .filter(duplicated=True)
    )
    examples = [
        {"id": row["pk"], "global_code": row["global_code"]}
        for row in qs.order_by("pk").values("pk", "global_code")[:example_limit]
    ]
    return _finish("box_global_code_duplicate", qs.count(), examples)


def check_strain_species_code_duplicate(*, organization_id, example_limit):
    """Strains violating per-institution or unowned (species, code) uniqueness.

    Source: taxonomy.diagnostics CURRENT_SPECIES_CODE_DUPLICATES and the partial
    unique constraints unique_owned_strain_per_organization_species_code and
    unique_unowned_strain_per_species.

    Unit: one affected strain, counted identically with and without
    --organization-id.
    """
    qs = (
        _strains(organization_id)
        .annotate(
            owned_duplicated=Exists(
                Strain.objects.filter(
                    organization_id=OuterRef("organization_id"),
                    species_id=OuterRef("species_id"),
                    code=OuterRef("code"),
                ).exclude(pk=OuterRef("pk"))
            ),
            unowned_duplicated=Exists(
                Strain.objects.filter(
                    organization__isnull=True,
                    species_id=OuterRef("species_id"),
                    code=OuterRef("code"),
                ).exclude(pk=OuterRef("pk"))
            ),
        )
        .filter(
            Q(organization__isnull=False, owned_duplicated=True)
            | Q(organization__isnull=True, unowned_duplicated=True)
        )
    )
    examples = [
        {"id": row["pk"], "species_id": row["species_id"], "code": row["code"]}
        for row in qs.order_by("pk").values("pk", "species_id", "code")[:example_limit]
    ]
    return _finish("strain_species_code_duplicate", qs.count(), examples)


def check_owned_strain_global_duplicate(*, organization_id, example_limit):
    """Owned strains sharing one (organization, global identity).

    Source: taxonomy.diagnostics CANONICAL_OWNED_DUPLICATES and the partial unique
    constraint unique_owned_strain_per_global_identity.

    Unit: one affected strain, counted identically with and without
    --organization-id.
    """
    qs = (
        _strains(organization_id)
        .filter(organization__isnull=False, global_identity__isnull=False)
        .annotate(
            duplicated=Exists(
                Strain.objects.filter(
                    organization_id=OuterRef("organization_id"),
                    global_identity_id=OuterRef("global_identity_id"),
                ).exclude(pk=OuterRef("pk"))
            )
        )
        .filter(duplicated=True)
    )
    examples = [
        {"id": row["pk"], "global_identity_id": row["global_identity_id"]}
        for row in qs.order_by("pk").values("pk", "global_identity_id")[:example_limit]
    ]
    return _finish("owned_strain_global_duplicate", qs.count(), examples)


def check_global_identity_multiple_species(*, organization_id, example_limit):
    """Strains whose global identity spans more than one species.

    Source: taxonomy.diagnostics GLOBAL_ID_MULTIPLE_SPECIES.

    Unit: one affected strain, counted identically with and without
    --organization-id.
    """
    qs = (
        _strains(organization_id)
        .filter(global_identity__isnull=False)
        .annotate(
            other_species=Exists(
                Strain.objects.filter(
                    global_identity_id=OuterRef("global_identity_id")
                ).exclude(species_id=OuterRef("species_id"))
            )
        )
        .filter(other_species=True)
    )
    examples = [
        {"id": row["pk"], "global_identity_id": row["global_identity_id"]}
        for row in qs.order_by("pk").values("pk", "global_identity_id")[:example_limit]
    ]
    return _finish("global_identity_multiple_species", qs.count(), examples)


def check_local_identity_assignment_mismatch(*, organization_id, example_limit):
    """Local strain identity assignments inconsistent with their strain.

    Source: taxonomy.diagnostics LOCAL_AAA_INCONSISTENCY and
    LOCAL_BBB_INCONSISTENCY: the species code assignment must belong to the
    strain's institution and species, and the provenance code assignment to the
    strain's institution; an unowned strain is itself a mismatch.
    """
    qs = LocalStrainIdentity.objects.filter(
        Q(strain__organization__isnull=True)
        | ~Q(species_code_assignment__organization_id=F("strain__organization_id"))
        | ~Q(species_code_assignment__species_id=F("strain__species_id"))
        | (
            Q(provenance_code_assignment__isnull=False)
            & ~Q(
                provenance_code_assignment__organization_id=F("strain__organization_id")
            )
        )
    )
    if organization_id is not None:
        qs = qs.filter(strain__organization_id=organization_id)

    return _ids("local_identity_assignment_mismatch", qs, example_limit)


TAXONOMY_CHECKS = (
    check_box_global_code_duplicate,
    check_strain_species_code_duplicate,
    check_owned_strain_global_duplicate,
    check_global_identity_multiple_species,
    check_local_identity_assignment_mismatch,
)
