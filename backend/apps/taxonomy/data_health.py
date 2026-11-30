"""Read-only taxonomy data health checks for ``check_data_health``.

These are the durable categories of ``taxonomy.diagnostics`` (the
``diagnose_global_strain_identity`` scan): the ones backed by current unique
constraints, by model relations, or by the cross-institution identity rules.
The migration-readiness and informational categories of that scan are one-off
pre-migration evidence and are deliberately not repeated here.
"""

from django.db.models import Count, Exists, F, OuterRef, Q

from apps.cultures.data_health import _finish, _ids
from apps.cultures.models import Box

from .models import LocalStrainIdentity, Strain


def _strains(organization_id):
    qs = Strain.objects.all()
    if organization_id is not None:
        qs = qs.filter(organization_id=organization_id)
    return qs


def check_box_global_code_duplicate(*, organization_id, example_limit):
    """Boxes sharing one global_code (the institutional Local ID).

    Source: taxonomy.diagnostics BOX_GLOBAL_CODE_DUPLICATES and the unique
    constraint on Box.global_code.
    """
    if organization_id is not None:
        qs = (
            Box.objects.filter(organization_id=organization_id)
            .annotate(
                duplicated=Exists(
                    Box.objects.filter(global_code=OuterRef("global_code")).exclude(
                        pk=OuterRef("pk")
                    )
                )
            )
            .filter(duplicated=True)
        )
        return _ids("box_global_code_duplicate", qs, example_limit)
    groups = list(
        Box.objects.values("global_code")
        .annotate(rows=Count("pk"))
        .filter(rows__gt=1)
        .order_by("global_code")
    )
    examples = [
        {"global_code": group["global_code"], "box_count": group["rows"]}
        for group in groups[:example_limit]
    ]

    return _finish("box_global_code_duplicate", len(groups), examples)


def check_strain_species_code_duplicate(*, organization_id, example_limit):
    """Strains sharing one (species, code).

    Source: taxonomy.diagnostics CURRENT_SPECIES_CODE_DUPLICATES and the unique
    constraint unique_strain_per_species.
    """
    if organization_id is not None:
        qs = (
            _strains(organization_id)
            .annotate(
                duplicated=Exists(
                    Strain.objects.filter(
                        species_id=OuterRef("species_id"), code=OuterRef("code")
                    ).exclude(pk=OuterRef("pk"))
                )
            )
            .filter(duplicated=True)
        )
        return _ids("strain_species_code_duplicate", qs, example_limit)
    groups = list(
        Strain.objects.values("species_id", "code")
        .annotate(rows=Count("pk"))
        .filter(rows__gt=1)
        .order_by("species_id", "code")
    )

    examples = [
        {
            "species_id": group["species_id"],
            "code": group["code"],
            "strain_count": group["rows"],
        }
        for group in groups[:example_limit]
    ]
    return _finish("strain_species_code_duplicate", len(groups), examples)


def check_owned_strain_global_duplicate(*, organization_id, example_limit):
    """Owned strains sharing one (organization, global identity).

    Source: taxonomy.diagnostics CANONICAL_OWNED_DUPLICATES and the partial unique
    constraint unique_owned_strain_per_global_identity.
    """
    qs = _strains(organization_id).filter(
        organization__isnull=False, global_identity__isnull=False
    )
    groups = list(
        qs.values("organization_id", "global_identity_id")
        .annotate(rows=Count("pk"))
        .filter(rows__gt=1)
        .order_by("organization_id", "global_identity_id")
    )

    examples = [
        {
            "organization_id": group["organization_id"],
            "global_identity_id": group["global_identity_id"],
            "strain_count": group["rows"],
        }
        for group in groups[:example_limit]
    ]
    return _finish("owned_strain_global_duplicate", len(groups), examples)


def check_global_identity_multiple_species(*, organization_id, example_limit):
    """Global strain identities spanning more than one species.

    Source: taxonomy.diagnostics GLOBAL_ID_MULTIPLE_SPECIES.
    """
    if organization_id is not None:
        qs = (
            _strains(organization_id)
            .filter(
                global_identity__isnull=False,
            )
            .annotate(
                other_species=Exists(
                    Strain.objects.filter(
                        global_identity_id=OuterRef("global_identity_id")
                    ).exclude(species_id=OuterRef("species_id"))
                )
            )
            .filter(other_species=True)
        )
        return _ids("global_identity_multiple_species", qs, example_limit)
    groups = list(
        Strain.objects.filter(global_identity__isnull=False)
        .values("global_identity_id")
        .annotate(species_count=Count("species_id", distinct=True))
        .filter(species_count__gt=1)
        .order_by("global_identity_id")
    )

    examples = [
        {
            "global_identity_id": group["global_identity_id"],
            "species_count": group["species_count"],
        }
        for group in groups[:example_limit]
    ]
    return _finish("global_identity_multiple_species", len(groups), examples)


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
