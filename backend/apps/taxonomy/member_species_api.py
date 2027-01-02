"""Member-facing, institution-scoped Species page API.

Every route requires an authenticated active member of the active institution
(any role: viewer, technician, admin) and an explicit ``X-Organization-Id``.
Reads never return another institution's data: a shared Species is visible
only when the active institution already uses it (own ``InstitutionSpecies``
profile or recorded history), exactly like the Administration detail. The
``capabilities`` object in the read payload is computed from the membership
role; the UI shows actions only from it, but no rule relies on the client.

The only write is box creation from one of the species' strains. It is a
member-level route (never ``/api/admin/``): the view performs an explicit role
check (technician or admin) and delegates to the existing
``create_automatic_box`` service, which revalidates authority under lock and
applies its validations, audit, institution checks and idempotency. Species,
strains, renames and WoRMS stay Admin-only through the Administration routes.
"""

from django.db.models import Count, Q
from django.shortcuts import get_object_or_404
from rest_framework import serializers, status
from rest_framework.exceptions import PermissionDenied
from rest_framework.permissions import IsAuthenticated
from rest_framework.response import Response
from rest_framework.views import APIView

from apps.accounts.models import OrganizationMembership
from apps.accounts.permissions import (
    get_required_active_organization_from_request,
    user_can_administer_organization,
)
from apps.cultures.api_views import (
    BoxListAPIView,
    box_list_queryset_for_user,
    box_queryset_for_user,
)
from apps.cultures.automatic_box_creation import create_automatic_box
from apps.cultures.box_identity import box_strain_display_names
from apps.cultures.models import Box
from apps.cultures.serializers import BoxDetailSerializer, ScopedBoxListSerializer
from apps.measurements.services import get_active_measurement_role

from . import worms
from .institution_species import (
    resolve_institution_species_codes,
    strain_creation_issue,
)
from .institution_species_api import _strains, previous_name_payload
from .institution_species_services import _has_history
from .models import InstitutionSpecies, Species
from .scoping import eligible_strains
from .species_box_table import species_box_table


def _require_member_organization(request):
    """Active institution of an active member; PermissionDenied otherwise.

    ``get_required_active_organization_from_request`` already refuses a missing
    header and an institution the account cannot access (no active membership,
    or inactive institution).
    """
    organization = get_required_active_organization_from_request(request)
    if organization is None:
        raise PermissionDenied("Organization context is required.")
    return organization


def _member_can_add_box(user, organization):
    """Match the active-role check used when creating the initial measurement."""
    return get_active_measurement_role(user=user, organization=organization) in {
        OrganizationMembership.Role.ADMIN,
        OrganizationMembership.Role.LAB_TECHNICIAN,
    }


def member_capabilities(user, organization):
    """Server capabilities of the member-facing species page, by role."""
    can_add_box = _member_can_add_box(user, organization)
    can_administer = user_can_administer_organization(user, organization)
    return {
        # Technician and admin: "Nouvelle boîte" from a strain.
        "can_add_box": can_add_box,
        # Admin only: species, strains, rename and WoRMS stay in Administration.
        "can_add_strain": can_administer,
        "can_edit_strain": can_administer,
        "can_edit_species": can_administer,
        "can_use_worms": can_administer,
    }


def _species_for_member(organization, species_id):
    """Return (species, profile) when this institution uses the shared reference.

    A shared Species ID is never permission to read another institution's
    information: without an own profile or recorded use here, the species is
    simply not found.
    """
    profile = (
        InstitutionSpecies.objects.for_organization(organization)
        .filter(species_id=species_id)
        .select_related("species")
        .first()
    )
    if profile is not None:
        return profile.species, profile
    species = Species.objects.filter(pk=species_id).first()
    if species is None or not _has_history(organization, species):
        return None, None
    return species, None


def _box_counts(organization, species_id):
    counts = Box.objects.filter(
        organization=organization,
        strain__species_id=species_id,
        merged_into__isnull=True,
    ).aggregate(
        total=Count("pk"),
        active=Count("pk", filter=Q(status=Box.Status.ACTIVE)),
    )
    return counts["total"], counts["active"]


def _detail_payload(request, organization, species_id):
    species, profile = _species_for_member(organization, species_id)
    if species is None:
        return None
    code_resolution = resolve_institution_species_codes(organization, [species_id])
    codes, _ = code_resolution
    strains = _strains(organization, species_id)
    box_count, active_box_count = _box_counts(organization, species_id)
    aphia_id = profile.worms_aphia_id if profile else species.worms_aphia_id
    # Same read-only readiness the Administration detail reports, so both
    # entries show the same "Ajouter une souche" state for the same species.
    creation_issue = strain_creation_issue(
        organization,
        species_id,
        include_recoverable=True,
        code_resolution=code_resolution,
    )
    return {
        "species_id": species.pk,
        "shared_scientific_name": species.scientific_name,
        "institution_species_id": profile.pk if profile else None,
        "scientific_name": profile.scientific_name
        if profile
        else species.scientific_name,
        "worms_aphia_id": aphia_id,
        "worms_url": worms.record_url(aphia_id) if aphia_id else None,
        "species_code": codes.get(species_id),
        "requires_historical_adoption": profile is None,
        "previous_names": [
            previous_name_payload(previous) for previous in profile.previous_names.all()
        ]
        if profile
        else [],
        "strain_count": len(strains),
        "box_count": box_count,
        "active_box_count": active_box_count,
        "can_create_strain": creation_issue is None,
        "strain_creation_issue": creation_issue,
        "capabilities": member_capabilities(request.user, organization),
        "strains": strains,
    }


class MemberSpeciesDetailAPIView(APIView):
    """GET species detail for every active member: names, code, counts, capabilities, strains."""

    permission_classes = [IsAuthenticated]

    def get(self, request, species_id):
        organization = _require_member_organization(request)
        payload = _detail_payload(request, organization, species_id)
        if payload is None:
            return Response({"code": "not_found"}, status=status.HTTP_404_NOT_FOUND)
        return Response(payload)


class MemberSpeciesStrainsAPIView(APIView):
    """GET the species' eligible strains, scoped to the active institution."""

    permission_classes = [IsAuthenticated]

    def get(self, request, species_id):
        organization = _require_member_organization(request)
        species, profile = _species_for_member(organization, species_id)
        if species is None:
            return Response({"code": "not_found"}, status=status.HTTP_404_NOT_FOUND)
        return Response(
            {
                "species_id": species.pk,
                "institution_species_id": profile.pk if profile else None,
                "capabilities": member_capabilities(request.user, organization),
                "strains": _strains(organization, species_id),
            }
        )


class MemberSpeciesBoxesAPIView(APIView):
    """GET the institution's boxes of this species, in the ordinary list shape."""

    permission_classes = [IsAuthenticated]

    def get(self, request, species_id):
        organization = _require_member_organization(request)
        species, _profile = _species_for_member(organization, species_id)
        if species is None:
            return Response({"code": "not_found"}, status=status.HTTP_404_NOT_FOUND)
        if request.query_params.get("view") == "table":
            return Response(
                {
                    "species_id": species.pk,
                    "boxes": species_box_table(organization, species_id),
                }
            )
        boxes = list(
            box_list_queryset_for_user(request.user, organization_ids=[organization.pk])
            .filter(strain__species_id=species_id)
            .order_by("global_code")
        )
        context = {"request": request}
        context["environment_locations_by_source"] = (
            BoxListAPIView._environment_locations(boxes)
        )
        context["box_strain_names"] = box_strain_display_names(boxes)
        return Response(
            {
                "species_id": species.pk,
                "boxes": ScopedBoxListSerializer(
                    boxes, many=True, context=context
                ).data,
            }
        )


class MemberSpeciesStrainBoxesAPIView(APIView):
    """POST one box from a strain of this species (technician or admin).

    Member-level write path, never ``/api/admin/``: the explicit role check
    below refuses readers, then the existing ``create_automatic_box`` service
    revalidates authority under lock and applies its validations, audit,
    institution checks and ``request_id`` idempotency. The strain comes from
    the URL and must belong to the species and be eligible in the active
    institution; a client-supplied ``strain`` that disagrees is rejected.
    """

    permission_classes = [IsAuthenticated]

    def post(self, request, species_id, strain_id):
        organization = _require_member_organization(request)
        if not _member_can_add_box(request.user, organization):
            raise PermissionDenied("This account cannot create boxes.")
        species, _profile = _species_for_member(organization, species_id)
        if species is None:
            return Response({"code": "not_found"}, status=status.HTTP_404_NOT_FOUND)
        strain = (
            eligible_strains(organization)
            .filter(pk=strain_id, species_id=species_id)
            .first()
        )
        if strain is None:
            return Response({"code": "not_found"}, status=status.HTTP_404_NOT_FOUND)

        data = dict(request.data) if isinstance(request.data, dict) else request.data
        if isinstance(data, dict):
            supplied = data.get("strain")
            if supplied is not None and str(supplied) != str(strain_id):
                raise serializers.ValidationError(
                    {"strain": "The strain of this page does not match the request."}
                )
            data["strain"] = strain_id

        box, created = create_automatic_box(
            organization=organization, actor=request.user, data=data
        )
        # Serialize only after the service's transaction has committed.
        box = get_object_or_404(
            box_queryset_for_user(request.user, organization_ids=[organization.pk]),
            pk=box.pk,
        )
        return Response(
            BoxDetailSerializer(box, context={"request": request}).data,
            status=status.HTTP_201_CREATED if created else status.HTTP_200_OK,
        )
