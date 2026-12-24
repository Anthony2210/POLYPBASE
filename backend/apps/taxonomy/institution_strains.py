"""Strain creation from an institutional Species (Administration).

Approved identifier rule: a Strain code is ``AAA-BBB-X`` and prefixes Box Local
IDs (``AAA-BBB-X.YYY``).

- AAA is the active institution's code for the Species (``OrganizationSpeciesCode``).
- BBB is the code of the geographical location where the original polyps were
  collected. It is stored as the institution's ``OrganizationProvenanceCode`` of a
  ``BiologicalProvenance`` (the coded collection location). A location keeps the
  same BBB across Species; BBB never identifies an institution, a supplier or a
  current Box location.
- X is allocated by the server, never entered by an administrator.

The server builds and validates the final code. Nothing here rewrites an existing
Strain or Box code, and no country is inferred from other data.
"""

import re
import unicodedata

from django.core.exceptions import ValidationError
from django.db import IntegrityError, transaction
from django.db.models import Q

from apps.audit.models import AuditLog
from apps.organizations.models import Organization

from .institution_strain_serializers import SEGMENT, InstitutionStrainCreationSerializer
from .institution_species import strain_creation_issue
from .institution_species_services import (
    STRAIN_ASSOCIATION_SOURCE,
    InstitutionSpeciesConflict,
    InstitutionSpeciesInvalid,
    InstitutionSpeciesNotFound,
    associate_existing_species,
    audit_association,
    audit_recorded_code,
    lock_managed_species,
    register_recorded_species_code,
    require_institution_admin,
    species_action_transaction,
)
from .models import (
    BiologicalProvenance,
    InstitutionSpecies,
    InstitutionStrainCreationRequest,
    OrganizationProvenanceCode,
    Origin,
    Species,
    Strain,
    StrainTranslation,
)
from .services import allocate_next_local_strain_number, create_local_strain_identity

# Bounded search above historical identifiers that already use a candidate X.
MAX_ALLOCATION_ATTEMPTS = 1000


def collection_locations(organization):
    """The active institution's coded collection locations, never another's."""
    return (
        OrganizationProvenanceCode.objects.filter(organization=organization)
        .select_related("biological_provenance")
        .order_by("code", "pk")
    )


def location_payload(assignment):
    return {
        "id": assignment.pk,
        "code": assignment.code,
        "name": assignment.biological_provenance.name,
        "country": assignment.country_code,
        "location_label": assignment.location_label,
        "country_unknown": assignment.country_unknown,
        "location_unknown": assignment.location_unknown,
        "is_classified": assignment.is_classified,
    }


def _normalized_intent(*, profile_pk, species_id=None, cleaned):
    """The material request identity compared across replays of one key.

    The profile (or, on the existing-Species route, the shared Species) is part
    of the intent, so reusing a key for another Species is a conflict rather
    than a silent second creation.
    """
    target = {"profile": profile_pk} if species_id is None else {"species": species_id}
    return {
        **target,
        "country": cleaned["country"],
        "location_label": cleaned["location_label"],
        "country_unknown": cleaned["country_unknown"],
        "location_unknown": cleaned["location_unknown"],
        "bbb_code": cleaned["bbb_code"],
        "link_collection_location": cleaned["link_collection_location"],
        "acquisition_type": None
        if cleaned["acquisition_type"] is None
        else str(cleaned["acquisition_type"]),
        "donor_institution": cleaned["donor_institution"],
        "latitude": None if cleaned["latitude"] is None else str(cleaned["latitude"]),
        "longitude": None
        if cleaned["longitude"] is None
        else str(cleaned["longitude"]),
        "name": cleaned["name"],
        "name_language": cleaned["name_language"],
    }


# Location ---------------------------------------------------------------------


def _matching_location(assignments, *, code, metadata):
    taken = assignments.filter(code=code).first()
    if taken is not None:
        if taken.is_classified and all(
            getattr(taken, field) == value for field, value in metadata.items()
        ):
            return taken
        raise InstitutionSpeciesConflict(
            "collection_location_code_taken",
            collection_location=location_payload(taken),
        )
    if metadata["country_code"] is not None and metadata["location_key"] is not None:
        same_place = assignments.filter(
            country_code=metadata["country_code"],
            location_key=metadata["location_key"],
        ).first()
        if same_place is not None:
            raise InstitutionSpeciesConflict(
                "collection_location_name_taken",
                collection_location=location_payload(same_place),
            )
    return None


def _resolve_location(*, user, organization, cleaned):
    """Resolve an explicit choice or register a new BBB under the organization lock."""
    assignments = collection_locations(organization)
    selected = cleaned["link_collection_location"]
    if selected is not None:
        assignment = assignments.filter(pk=selected).first()
        if assignment is None:
            raise InstitutionSpeciesInvalid({"link_collection_location": ["not_found"]})
        return assignment

    code = cleaned["bbb_code"]
    label = cleaned["location_label"]
    metadata = {
        "country_code": cleaned["country"],
        "location_key": unicodedata.normalize("NFKC", label).casefold()
        if label is not None
        else None,
        "country_unknown": cleaned["country_unknown"],
        "location_unknown": cleaned["location_unknown"],
    }
    existing = _matching_location(assignments, code=code, metadata=metadata)
    if existing is not None:
        return existing
    try:
        with transaction.atomic():
            provenance = BiologicalProvenance.objects.create(name=label or "")
            assignment = OrganizationProvenanceCode.objects.create(
                organization=organization,
                biological_provenance=provenance,
                code=code,
                location_label=label,
                **metadata,
            )
    except IntegrityError:
        # Constraints also protect against writers outside the organization lock.
        existing = _matching_location(assignments, code=code, metadata=metadata)
        if existing is not None:
            return existing
        raise
    AuditLog.objects.create(
        organization=organization,
        user=user,
        action=AuditLog.Action.CREATION,
        object_type="biological_provenance",
        object_id=str(provenance.pk),
        description=f"Biological provenance created: {provenance.name}",
    )
    AuditLog.objects.create(
        organization=organization,
        user=user,
        action=AuditLog.Action.CREATION,
        object_type="organization_provenance_code",
        object_id=str(assignment.pk),
        description=f"Provenance code created for provenance {provenance.pk}",
        metadata={
            "code": code,
            "country_code": assignment.country_code,
            "location_label": label,
            "country_unknown": assignment.country_unknown,
            "location_unknown": assignment.location_unknown,
        },
    )
    return assignment


# X allocation -------------------------------------------------------------------


def _used_numbers(organization, prefix):
    """X values already carried by this institution's Strain codes or Box Local IDs.

    Codes are compared numerically (``AAA-BBB-01`` uses X=1) across Species
    within the active institution: a Strain code is also its institutional Box
    Local ID namespace.
    """
    from apps.cultures.models import Box, BoxLocalIdAlias

    strain_pattern = re.compile(rf"^{re.escape(prefix)}-0*(\d+)$")
    box_pattern = re.compile(rf"^{re.escape(prefix)}-0*(\d+)\.")
    used = set()
    institution_strains = Strain.objects.filter(
        Q(organization=organization)
        | Q(organization__isnull=True, boxes__organization=organization)
    ).distinct()
    for code in institution_strains.filter(code__startswith=f"{prefix}-").values_list(
        "code", flat=True
    ):
        match = strain_pattern.match(code)
        if match:
            used.add(int(match.group(1)))
    box_sources = (
        Box.objects.filter(
            organization=organization, global_code__startswith=f"{prefix}-"
        ).values_list("global_code", flat=True),
        Box.objects.filter(
            organization=organization, previous_global_code__startswith=f"{prefix}-"
        ).values_list("previous_global_code", flat=True),
        BoxLocalIdAlias.objects.filter(
            organization=organization, code__startswith=f"{prefix}-"
        ).values_list("code", flat=True),
    )
    for codes in box_sources:
        for code in codes:
            match = box_pattern.match(code)
            if match:
                used.add(int(match.group(1)))
    return used


def _code_in_use(organization, code):
    from apps.cultures.models import Box, BoxLocalIdAlias

    return (
        Strain.objects.filter(
            Q(organization=organization)
            | Q(organization__isnull=True, boxes__organization=organization),
            code=code,
        ).exists()
        or Box.objects.filter(organization=organization)
        .filter(
            Q(global_code__startswith=f"{code}.")
            | Q(previous_global_code__startswith=f"{code}.")
        )
        .exists()
        or BoxLocalIdAlias.objects.filter(
            organization=organization, code__startswith=f"{code}."
        ).exists()
    )


def _allocate_code(*, organization, species, provenance, prefix):
    """Return (code, X): the counter's next free X, serialized on its Box namespace."""
    from apps.cultures.box_codes import locked_namespace

    used = _used_numbers(organization, prefix)
    for _attempt in range(MAX_ALLOCATION_ATTEMPTS):
        number = allocate_next_local_strain_number(
            organization=organization,
            species=species,
            biological_provenance=provenance,
        )
        if number in used:
            continue  # Gaps are allowed; an existing identifier is never reused.
        code = f"{prefix}-{number}"
        # Serialize writers of this code across Species in this institution,
        # then recheck with a fresh READ COMMITTED snapshot.
        locked_namespace(code, organization=organization, reconcile=False)
        if _code_in_use(organization, code):
            continue
        return code, number
    raise InstitutionSpeciesConflict("strain_number_unavailable")


# Creation -----------------------------------------------------------------------


def create_institution_strain(
    *, user, organization, data, profile_pk=None, species_id=None
):
    """Create one owned Strain of an institutional Species; return (strain, created).

    Exactly one target is given: an own profile (``profile_pk``) or a Species
    already managed here (``species_id``, which must carry persisted
    institutional history). A missing profile and a missing AAA registration
    are established only by this explicit submission, in the same transaction;
    a missing AAA is recovered from proven institutional evidence and never
    generated.

    Provenance registration (if new), Strain, acquisition record, optional
    name, local identity, audit and the idempotency receipt share one
    transaction. Replaying the same request key with the same normalized intent
    returns the recorded Strain without allocating another X or writing another
    location, identity, counter or audit. A different intent is a conflict.
    """
    if (profile_pk is None) == (species_id is None):
        raise ValueError("Exactly one of profile_pk or species_id is required.")
    require_institution_admin(user, organization)
    serializer = InstitutionStrainCreationSerializer(data=data)
    if not serializer.is_valid():
        raise InstitutionSpeciesInvalid(serializer.errors)
    cleaned = serializer.validated_data
    request_id = cleaned["request_id"]
    intent = _normalized_intent(
        profile_pk=profile_pk, species_id=species_id, cleaned=cleaned
    )
    with species_action_transaction():
        # Share registry -> allocation gate -> organization -> Species order
        # with every other Species action, before checking current evidence.
        locked = Organization.objects.select_for_update().get(pk=organization.pk)
        require_institution_admin(user, locked)
        previous = InstitutionStrainCreationRequest.objects.filter(
            organization=locked,
            actor=user,
            request_id=request_id,
        ).first()
        if previous is not None:
            if not serializer.receipt_matches(intent, previous.intent):
                raise InstitutionSpeciesConflict("strain_creation_request_conflict")
            return previous.strain, False
        serializer.validate_new_intent()
        if profile_pk is not None:
            profile = (
                InstitutionSpecies.objects.for_organization(locked)
                .filter(pk=profile_pk)
                .first()
            )
            if profile is None:
                raise InstitutionSpeciesNotFound()
            species = Species.objects.select_for_update().get(pk=profile.species_id)
            require_institution_admin(user, locked)
        else:
            locked, species, profile = lock_managed_species(
                user=user, organization=locked, species_id=species_id
            )
        profile_created = profile is None
        if profile_created:
            # The local information starts as the shared reference, exactly.
            profile = associate_existing_species(
                organization=locked,
                species=species,
                scientific_name=species.scientific_name,
                worms_aphia_id=species.worms_aphia_id,
            )
        species_assignment, code_created = register_recorded_species_code(
            organization=locked, species=species
        )
        issue = strain_creation_issue(locked, species.pk)
        if issue is not None:
            raise InstitutionSpeciesConflict(issue)

        location = _resolve_location(user=user, organization=locked, cleaned=cleaned)
        if not SEGMENT.fullmatch(location.code):
            raise InstitutionSpeciesConflict("collection_location_code_unusable")
        provenance = location.biological_provenance

        prefix = f"{species_assignment.code}-{location.code}"
        code, number = _allocate_code(
            organization=locked, species=species, provenance=provenance, prefix=prefix
        )
        origin = None
        if any(
            cleaned[field] is not None
            for field in ("acquisition_type", "donor_institution", "latitude")
        ):
            # This Strain's own acquisition record: its GPS is never a property
            # of the whole country.
            origin = Origin.objects.create(
                source_type=cleaned["acquisition_type"] or Origin.SourceType.UNKNOWN,
                origin_institution_name=cleaned["donor_institution"] or "",
                latitude=cleaned["latitude"],
                longitude=cleaned["longitude"],
            )
        try:
            with transaction.atomic():
                strain = Strain.objects.create(
                    species=species,
                    organization=locked,
                    code=code,
                    number=number,
                    origin_code=location.code,
                    origin=origin,
                )
        except IntegrityError as error:
            raise InstitutionSpeciesConflict("strain_code_conflict") from error
        if cleaned["name"] is not None:
            # A new Strain has no translation to preserve. Only an entered name is
            # stored; a display fallback ("Strain X") is never persisted.
            StrainTranslation.objects.create(
                strain=strain,
                language_code=cleaned["name_language"],
                name=cleaned["name"],
            )
        try:
            create_local_strain_identity(
                strain=strain,
                organization=locked,
                species_code_assignment=species_assignment,
                provenance_code_assignment=location,
                biological_provenance=provenance,
            )
        except ValidationError as error:
            raise InstitutionSpeciesConflict("strain_identity_invalid") from error
        AuditLog.objects.create(
            organization=locked,
            user=user,
            action=AuditLog.Action.CREATION,
            object_type="strain",
            object_id=str(strain.pk),
            description=f"Strain created: {strain.code}",
            metadata={
                "institution_species_id": profile.pk,
                "species_id": species.pk,
                "code": strain.code,
                "species_code": species_assignment.code,
                "collection_location_code": location.code,
                "collection_location_name": provenance.name,
                "strain_number": number,
                "country_code": location.country_code,
                "acquisition_type": intent["acquisition_type"],
                "donor_institution": cleaned["donor_institution"],
                "latitude": intent["latitude"],
                "longitude": intent["longitude"],
                "name": cleaned["name"],
                "name_language": cleaned["name_language"],
            },
        )
        # Required records of the association side effects, after the Strain
        # they serve; hidden from the personal journal, kept in the admin audit.
        side_effect = {"strain_id": strain.pk, "request_id": str(request_id)}
        if profile_created:
            audit_association(
                user=user,
                organization=locked,
                profile=profile,
                source=STRAIN_ASSOCIATION_SOURCE,
                **side_effect,
            )
        if code_created:
            audit_recorded_code(
                user=user,
                organization=locked,
                assignment=species_assignment,
                source=STRAIN_ASSOCIATION_SOURCE,
                institution_species_id=profile.pk,
                **side_effect,
            )
        InstitutionStrainCreationRequest.objects.create(
            organization=locked,
            actor=user,
            request_id=request_id,
            intent=intent,
            strain=strain,
        )
    return strain, True
