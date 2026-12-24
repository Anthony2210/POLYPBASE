"""Step transitions for whole-Box institutional donation proposals.

Handles all transitions after issue and before reception (PR 7):
- ``reverify``: source Admin rechecks box history/stock while pending.
- ``accept``: destination Admin accepts a pending proposal (box stays active).
- ``refuse``: destination Admin refuses a pending or accepted proposal (final).
- ``handover``: source Admin declares ``given`` or ``shipped`` with date
  (box becomes ``transferred``, no location, sender history ends on that date).
- ``cancel``: source Admin cancels any open proposal; if already handed over,
  returns the box to ``active`` in a sender-chosen active location.
- ``not_received``: source Admin marks a handed-over donation not received and
  returns the box to ``active`` in a sender-chosen active location.

Lock order matches ``box_donation.py`` and laboratory writers:
Organization -> OrganizationMembership -> User -> [local_id_registry] -> Box
-> BoxDonationProposal (-> BoxLocation / ThermalZone).
"""

from datetime import date, datetime, time
import hashlib
import json
import re

from django.core.exceptions import ValidationError as ModelValidationError
from django.core.validators import RegexValidator
from django.db import IntegrityError, transaction
from django.db.models import Max
from django.utils import timezone
from rest_framework import serializers

from apps.audit.models import AuditLog
from apps.audit.writer import write_box_donation_action
from apps.measurements.models import BiologicalMeasurement

from .box_codes import lock_local_id_registry
from .box_ownership import latest_episode_of_box
from .models import (
    Box,
    BoxDonationProposal,
    BoxDonationTransitionReceipt,
    BoxLocation,
    BoxMovement,
    SubcultureEvent,
    ThermalZone,
)
from .services import return_transferred_box_to_active, transfer_box_for_donation
from .transfer_v2_protocol import (
    StrictIntegerField,
    StrictSerializer,
    StrictStringField,
    StrictUUIDField,
)


class StrictDateField(serializers.DateField):
    def to_internal_value(self, value):
        if type(value) is not str or not re.fullmatch(r"\d{4}-\d{2}-\d{2}", value):
            raise serializers.ValidationError("Expected an ISO date (YYYY-MM-DD).")
        try:
            return date.fromisoformat(value)
        except ValueError as exc:
            raise serializers.ValidationError("Expected a valid ISO date.") from exc


class StrictChoiceField(serializers.ChoiceField):
    def to_internal_value(self, data):
        if type(data) is not str:
            raise serializers.ValidationError("Expected a string choice.")
        return super().to_internal_value(data)


class _StrictBooleanField(serializers.BooleanField):
    def to_internal_value(self, data):
        if type(data) is not bool:
            raise serializers.ValidationError("Expected a boolean.")
        return data


class TransitionBaseSerializer(StrictSerializer):
    expected_revision = StrictIntegerField(min_value=1)
    request_id = StrictUUIDField(required=False)


class ReverifySerializer(TransitionBaseSerializer):
    history_verified = _StrictBooleanField()
    history_sha256 = StrictStringField(validators=[RegexValidator(r"^[0-9a-f]{64}\Z")])


class AcceptSerializer(TransitionBaseSerializer):
    pass


class RefuseSerializer(TransitionBaseSerializer):
    pass


class HandoverSerializer(TransitionBaseSerializer):
    handover_date = StrictDateField()
    handover_mode = StrictChoiceField(
        choices=BoxDonationProposal.HandoverMode.choices,
        required=False,
    )


class CancelSerializer(TransitionBaseSerializer):
    thermal_zone_id = StrictIntegerField(min_value=1, required=False)


class NotReceivedSerializer(TransitionBaseSerializer):
    thermal_zone_id = StrictIntegerField(min_value=1)


def _transition_fingerprint(proposal_id, action, values):
    normalized = {"proposal_id": str(proposal_id), "action": action}
    for key, value in values.items():
        if key == "request_id":
            continue
        if isinstance(value, date):
            normalized[key] = value.isoformat()
        else:
            normalized[key] = value
    return hashlib.sha256(
        json.dumps(normalized, sort_keys=True).encode("ascii")
    ).hexdigest()


def _check_replay(organization, actor, proposal_id, action, values):
    from .box_donation import DonationError

    request_id = values.get("request_id")
    if request_id is None:
        return None, None
    fingerprint = _transition_fingerprint(proposal_id, action, values)
    previous = (
        BoxDonationTransitionReceipt.objects.select_related("proposal")
        .filter(
            organization_id=organization.pk,
            actor_id=actor.pk,
            request_id=request_id,
        )
        .first()
    )
    if previous is None:
        return None, fingerprint
    if previous.request_fingerprint != fingerprint:
        raise DonationError(
            "proposal_request_conflict",
            409,
            "This request ID was already used for a different donation action.",
        )
    return previous.proposal, fingerprint


def _record_receipt(*, proposal, organization, actor, action, request_id, fingerprint):
    from .box_donation import DonationError

    if request_id is None:
        return
    try:
        with transaction.atomic():
            BoxDonationTransitionReceipt.objects.create(
                proposal=proposal,
                organization=organization,
                actor=actor,
                action=action,
                request_id=request_id,
                request_fingerprint=fingerprint,
                resulting_state=proposal.state,
                resulting_revision=proposal.revision,
            )
    except IntegrityError as error:
        raise DonationError(
            "proposal_request_conflict",
            409,
            "This request ID was already used for a different donation action.",
        ) from error


def _lock_proposal_and_box(*, organization, proposal_id, side, lock_registry=False):
    """Lock Box then Proposal in documented order, scoped to ``side``."""
    from .box_donation import _proposal_not_found

    scope = (
        {"source_organization_id": organization.pk}
        if side == "source"
        else {"destination_organization_id": organization.pk}
    )
    located = (
        BoxDonationProposal.objects.filter(proposal_id=proposal_id, **scope)
        .values_list("pk", "source_box_id")
        .first()
    )
    if located is None:
        raise _proposal_not_found()
    proposal_pk, source_box_id = located
    if lock_registry:
        lock_local_id_registry()
    box = (
        Box.objects.select_for_update(of=("self",))
        .select_related(
            "organization",
            "thermal_zone",
            "strain__species",
            "strain__global_identity",
        )
        .get(pk=source_box_id)
    )
    proposal = (
        BoxDonationProposal.objects.select_for_update(of=("self",))
        .select_related(
            "identity",
            "source_organization",
            "destination_organization",
        )
        .filter(pk=proposal_pk, **scope)
        .first()
    )
    if proposal is None or proposal.source_box_id != box.pk:
        raise _proposal_not_found()
    return box, proposal


def _require_revision(proposal, expected_revision):
    from .box_donation import DonationError

    if proposal.revision != expected_revision:
        raise DonationError(
            "stale_proposal_revision",
            409,
            "The donation proposal changed. Reload it.",
            revision=proposal.revision,
        )


def _require_source_box_active_and_owned(box, proposal):
    from .box_donation import DonationError

    if box.merged_into_id is not None or box.status != Box.Status.ACTIVE:
        raise DonationError(
            "box_status_not_eligible",
            409,
            "This Box is no longer active and eligible for this donation step.",
        )
    episode = latest_episode_of_box(box)
    if (
        episode is None
        or episode.pk != proposal.source_episode_id
        or episode.organization_id != proposal.source_organization_id
        or episode.ended_at is not None
    ):
        raise DonationError(
            "box_not_current_owner",
            409,
            "The source institution no longer holds the current ownership episode for this Box.",
        )


def _require_history_still_verified(box, proposal):
    """Fail closed if the box history or stock changed since last verification."""
    from .box_donation import DonationError, source_history_reference

    if box.polyp_state_revision != proposal.source_polyp_state_revision:
        raise DonationError(
            "source_history_changed",
            409,
            "The sender must recheck the Box history before this donation can be accepted.",
        )
    if (
        proposal.source_movement_history_revision is not None
        and box.movement_history_revision != proposal.source_movement_history_revision
    ):
        raise DonationError(
            "source_history_changed",
            409,
            "The sender must recheck the Box history before this donation can be accepted.",
        )
    try:
        reference = source_history_reference(proposal.source_organization, box)
    except DonationError as error:
        raise DonationError(
            "source_history_changed",
            409,
            "The sender must recheck the Box history before this donation can be accepted.",
        ) from error
    if (
        reference["snapshot_version"] != proposal.history_snapshot_version
        or reference["sha256"] != proposal.history_sha256
    ):
        raise DonationError(
            "source_history_changed",
            409,
            "The sender must recheck the Box history before this donation can be accepted.",
        )


def _handover_closed_at(*, box, handover_date, now):
    """Validate ``handover_date`` and compute the closing instant for open stays."""
    from .box_donation import DonationError

    tz = timezone.get_default_timezone()
    today = timezone.localdate(now, tz)
    if handover_date > today:
        raise DonationError(
            "handover_date_in_future",
            400,
            "The handover date cannot be in the future.",
        )
    last_record = (
        BiologicalMeasurement.objects.canonical()
        .filter(box_id=box.pk)
        .aggregate(latest=Max("measured_on"))["latest"]
    )
    latest_transplant = SubcultureEvent.objects.filter(parent_box_id=box.pk).aggregate(
        latest=Max("event_date")
    )["latest"]
    date_bounds = [
        value
        for value in (last_record, box.entered_on, latest_transplant)
        if value is not None
    ]
    if date_bounds and handover_date < max(date_bounds):
        raise DonationError(
            "handover_date_before_last_event",
            400,
            "The handover date cannot be earlier than the box entry, a transplant, or the last record or movement.",
        )
    last_movement = BoxMovement.objects.filter(box_id=box.pk).aggregate(
        latest=Max("moved_at")
    )["latest"]
    if last_movement is not None and handover_date < timezone.localdate(
        last_movement, tz
    ):
        raise DonationError(
            "handover_date_before_last_event",
            400,
            "The handover date cannot be earlier than the last record or movement.",
        )
    open_starts = list(
        BoxLocation.objects.select_for_update()
        .filter(box_id=box.pk, ends_at__isnull=True, end_date_unknown=False)
        .values_list("starts_at", flat=True)
    )
    if handover_date == today:
        closed_at = now
    else:
        closed_at = datetime.combine(handover_date, time(23, 59, 59), tzinfo=tz)
        if any(start >= closed_at for start in open_starts) and all(
            timezone.localdate(start, tz) <= handover_date for start in open_starts
        ):
            closed_at = datetime.combine(
                handover_date, time(23, 59, 59, 999999), tzinfo=tz
            )
    if any(start >= closed_at for start in open_starts):
        raise DonationError(
            "handover_date_before_last_event",
            400,
            "The handover date must be after the current location start.",
        )
    return closed_at


def _lock_return_zone(source, thermal_zone_id):
    from .box_donation import DonationError

    zone = (
        ThermalZone.objects.select_for_update()
        .filter(pk=thermal_zone_id, organization_id=source.pk, is_active=True)
        .first()
    )
    if zone is None:
        raise DonationError(
            "return_location_invalid",
            400,
            "Choose an active location in this institution.",
        )
    return zone


def _require_transferred_owned(box, proposal):
    from .box_donation import DonationError

    if box.merged_into_id is not None or box.status != Box.Status.TRANSFERRED:
        raise DonationError(
            "box_status_not_eligible",
            409,
            "This Box is not currently transferred.",
        )
    episode = latest_episode_of_box(box)
    if (
        episode is None
        or episode.pk != proposal.source_episode_id
        or episode.organization_id != proposal.source_organization_id
        or episode.ended_at is not None
    ):
        raise DonationError(
            "box_not_current_owner",
            409,
            "This Box is no longer held by the source institution.",
        )


def reverify_proposal(*, actor, organization, proposal_id, data):
    """Source-only re-check of a pending proposal after history or stock changed."""
    from .box_donation import (
        DonationError,
        _locked_admin,
        _validated,
        source_history_reference,
    )

    values = _validated(ReverifySerializer, data)
    if values["history_verified"] is not True:
        raise DonationError(
            "history_verification_required",
            400,
            "Confirm that the Box history was reviewed before re-verifying.",
        )
    with transaction.atomic():
        source, actor = _locked_admin(actor, organization)
        replayed, fingerprint = _check_replay(
            source, actor, proposal_id, "reverify", values
        )
        if replayed is not None:
            return replayed
        box, proposal = _lock_proposal_and_box(
            organization=source, proposal_id=proposal_id, side="source"
        )
        if proposal.state != BoxDonationProposal.State.PENDING:
            raise DonationError(
                "proposal_not_pending",
                409,
                "Only a pending donation proposal can be re-verified.",
                state=proposal.state,
                revision=proposal.revision,
            )
        _require_revision(proposal, values["expected_revision"])
        _require_source_box_active_and_owned(box, proposal)
        history = source_history_reference(source, box)
        if history["sha256"] != values["history_sha256"]:
            raise DonationError(
                "source_history_changed",
                409,
                "The Box history changed since it was reviewed. Review it again.",
            )
        now = timezone.now()
        proposal.revision += 1
        proposal.history_verified_by = actor
        proposal.history_verified_at = now
        proposal.history_snapshot_version = history["snapshot_version"]
        proposal.history_sha256 = history["sha256"]
        proposal.source_polyp_state_revision = box.polyp_state_revision
        proposal.source_movement_history_revision = box.movement_history_revision
        proposal.save(
            update_fields=[
                "revision",
                "history_verified_by",
                "history_verified_at",
                "history_snapshot_version",
                "history_sha256",
                "source_polyp_state_revision",
                "source_movement_history_revision",
            ]
        )
        _record_receipt(
            proposal=proposal,
            organization=source,
            actor=actor,
            action="reverify",
            request_id=values.get("request_id"),
            fingerprint=fingerprint,
        )
        write_box_donation_action(
            "box_donation_history_reverified",
            organization=source,
            actor=actor,
            action=AuditLog.Action.UPDATE,
            proposal_id=proposal.proposal_id,
            description="Box donation history rechecked",
            facts={"boxCode": box.global_code},
            metadata={
                "box_id": box.pk,
                "box_code": box.global_code,
                "revision": proposal.revision,
                "history_snapshot_version": history["snapshot_version"],
                "history_sha256": history["sha256"],
            },
        )
    return proposal


def accept_proposal(*, actor, organization, proposal_id, data):
    """Destination-only acceptance of a pending proposal; box stays active at sender."""
    from .box_donation import DonationError, _locked_admin, _validated

    values = _validated(AcceptSerializer, data)
    with transaction.atomic():
        destination, actor = _locked_admin(actor, organization)
        replayed, fingerprint = _check_replay(
            destination, actor, proposal_id, "accept", values
        )
        if replayed is not None:
            return replayed
        box, proposal = _lock_proposal_and_box(
            organization=destination, proposal_id=proposal_id, side="destination"
        )
        if proposal.state != BoxDonationProposal.State.PENDING:
            raise DonationError(
                "proposal_not_pending",
                409,
                "Only a pending donation proposal can be accepted.",
                state=proposal.state,
                revision=proposal.revision,
            )
        _require_revision(proposal, values["expected_revision"])
        _require_source_box_active_and_owned(box, proposal)
        _require_history_still_verified(box, proposal)
        now = timezone.now()
        proposal.state = BoxDonationProposal.State.ACCEPTED
        proposal.revision += 1
        proposal.accepted_by = actor
        proposal.accepted_at = now
        proposal.save(update_fields=["state", "revision", "accepted_by", "accepted_at"])
        _record_receipt(
            proposal=proposal,
            organization=destination,
            actor=actor,
            action="accept",
            request_id=values.get("request_id"),
            fingerprint=fingerprint,
        )
        write_box_donation_action(
            "box_donation_accepted",
            organization=destination,
            actor=actor,
            action=AuditLog.Action.UPDATE,
            proposal_id=proposal.proposal_id,
            description="Box donation proposal accepted",
            facts={},
            metadata={
                "revision": proposal.revision,
                "global_box_id": str(proposal.identity.global_box_id),
                "source_institution_name": proposal.source_institution_name,
            },
        )
    return proposal


def refuse_proposal(*, actor, organization, proposal_id, data):
    """Destination-only final refusal of a pending or accepted proposal."""
    from .box_donation import DonationError, _locked_admin, _validated

    values = _validated(RefuseSerializer, data)
    with transaction.atomic():
        destination, actor = _locked_admin(actor, organization)
        replayed, fingerprint = _check_replay(
            destination, actor, proposal_id, "refuse", values
        )
        if replayed is not None:
            return replayed
        _box, proposal = _lock_proposal_and_box(
            organization=destination, proposal_id=proposal_id, side="destination"
        )
        if proposal.state in BoxDonationProposal.HANDED_OVER_STATES:
            raise DonationError(
                "proposal_already_handed_over",
                409,
                "This donation has already been handed over and cannot be refused.",
                state=proposal.state,
                revision=proposal.revision,
            )
        if proposal.state not in BoxDonationProposal.PRE_HANDOVER_STATES:
            raise DonationError(
                "proposal_not_open",
                409,
                "This donation proposal is already closed.",
                state=proposal.state,
                revision=proposal.revision,
            )
        _require_revision(proposal, values["expected_revision"])
        now = timezone.now()
        proposal.state = BoxDonationProposal.State.REFUSED
        proposal.revision += 1
        proposal.refused_by = actor
        proposal.refused_at = now
        proposal.save(update_fields=["state", "revision", "refused_by", "refused_at"])
        _record_receipt(
            proposal=proposal,
            organization=destination,
            actor=actor,
            action="refuse",
            request_id=values.get("request_id"),
            fingerprint=fingerprint,
        )
        write_box_donation_action(
            "box_donation_refused",
            organization=destination,
            actor=actor,
            action=AuditLog.Action.ARCHIVE,
            proposal_id=proposal.proposal_id,
            description="Box donation proposal refused",
            facts={},
            metadata={
                "revision": proposal.revision,
                "global_box_id": str(proposal.identity.global_box_id),
                "source_institution_name": proposal.source_institution_name,
            },
        )
    return proposal


def handover_proposal(*, actor, organization, proposal_id, data):
    """Source-only declaration of ``given`` or ``shipped``; box becomes transferred."""
    from .box_donation import DonationError, _locked_admin, _validated

    values = _validated(HandoverSerializer, data)
    with transaction.atomic():
        source, actor = _locked_admin(actor, organization)
        replayed, fingerprint = _check_replay(
            source, actor, proposal_id, "handover", values
        )
        if replayed is not None:
            return replayed
        box, proposal = _lock_proposal_and_box(
            organization=source,
            proposal_id=proposal_id,
            side="source",
            lock_registry=True,
        )
        if proposal.state != BoxDonationProposal.State.ACCEPTED:
            raise DonationError(
                "proposal_not_accepted",
                409,
                "Only an accepted donation proposal can be handed over.",
                state=proposal.state,
                revision=proposal.revision,
            )
        _require_revision(proposal, values["expected_revision"])
        requested_mode = values.get("handover_mode")
        if proposal.handover_mode is not None:
            if requested_mode is not None and requested_mode != proposal.handover_mode:
                raise DonationError(
                    "handover_mode_mismatch",
                    409,
                    "The handover mode does not match the donation proposal.",
                )
            mode = proposal.handover_mode
        else:
            if requested_mode is None:
                raise DonationError(
                    "handover_mode_required",
                    400,
                    "Specify whether the Box was given in person or shipped.",
                )
            mode = requested_mode

        _require_source_box_active_and_owned(box, proposal)
        now = timezone.now()
        handover_date = values["handover_date"]
        closed_at = _handover_closed_at(box=box, handover_date=handover_date, now=now)
        try:
            box_meta = transfer_box_for_donation(box=box, closed_at=closed_at)
        except ModelValidationError as error:
            raise DonationError(
                "handover_date_before_last_event",
                400,
                " ".join(error.messages),
            ) from error

        if mode == BoxDonationProposal.HandoverMode.IN_PERSON:
            target_state = BoxDonationProposal.State.GIVEN
            audit_code = "box_donation_given"
            description = "Box donation given in person"
        else:
            target_state = BoxDonationProposal.State.SHIPPED
            audit_code = "box_donation_shipped"
            description = "Box donation shipped"

        proposal.state = target_state
        proposal.handover_mode = mode
        proposal.revision += 1
        proposal.handed_over_by = actor
        proposal.handed_over_at = now
        proposal.handed_over_on = handover_date
        proposal.save(
            update_fields=[
                "state",
                "revision",
                "handover_mode",
                "handed_over_by",
                "handed_over_at",
                "handed_over_on",
            ]
        )
        _record_receipt(
            proposal=proposal,
            organization=source,
            actor=actor,
            action="handover",
            request_id=values.get("request_id"),
            fingerprint=fingerprint,
        )
        write_box_donation_action(
            audit_code,
            organization=source,
            actor=actor,
            action=AuditLog.Action.TRANSFER,
            proposal_id=proposal.proposal_id,
            description=description,
            facts={"boxCode": box.global_code},
            metadata={
                "box_id": box.pk,
                "box_code": box.global_code,
                "revision": proposal.revision,
                "handover_mode": mode,
                "handed_over_on": handover_date.isoformat(),
                **box_meta,
            },
        )
    return proposal


def cancel_proposal(*, actor, organization, proposal_id, data):
    """Source-only cancellation of any open proposal; returns box if handed over."""
    from .box_donation import DonationError, _locked_admin, _validated

    values = _validated(CancelSerializer, data)
    with transaction.atomic():
        source, actor = _locked_admin(actor, organization)
        replayed, fingerprint = _check_replay(
            source, actor, proposal_id, "cancel", values
        )
        if replayed is not None:
            return replayed
        box, proposal = _lock_proposal_and_box(
            organization=source,
            proposal_id=proposal_id,
            side="source",
            lock_registry=True,
        )
        if proposal.state not in BoxDonationProposal.OPEN_STATES:
            raise DonationError(
                "proposal_not_open",
                409,
                "Only an open donation proposal can be cancelled.",
                state=proposal.state,
                revision=proposal.revision,
            )
        _require_revision(proposal, values["expected_revision"])
        now = timezone.now()
        thermal_zone_id = values.get("thermal_zone_id")
        if proposal.state in BoxDonationProposal.HANDED_OVER_STATES:
            if thermal_zone_id is None:
                raise DonationError(
                    "return_location_required",
                    400,
                    "Choose an active location to return this Box to active.",
                )
            zone = _lock_return_zone(source, thermal_zone_id)
            _require_transferred_owned(box, proposal)
            box_meta = return_transferred_box_to_active(
                box=box, thermal_zone=zone, user=actor, returned_at=now
            )
        else:
            if thermal_zone_id is not None:
                raise DonationError(
                    "return_location_not_applicable",
                    400,
                    "A return location is only required after handover.",
                )
            box_meta = {}

        proposal.state = BoxDonationProposal.State.CANCELLED
        proposal.revision += 1
        proposal.cancelled_by = actor
        proposal.cancelled_at = now
        proposal.save(
            update_fields=["state", "revision", "cancelled_by", "cancelled_at"]
        )
        _record_receipt(
            proposal=proposal,
            organization=source,
            actor=actor,
            action="cancel",
            request_id=values.get("request_id"),
            fingerprint=fingerprint,
        )
        write_box_donation_action(
            "box_donation_cancelled",
            organization=source,
            actor=actor,
            action=AuditLog.Action.ARCHIVE,
            proposal_id=proposal.proposal_id,
            description="Box donation proposal cancelled",
            facts={"boxCode": box.global_code},
            metadata={
                "box_id": box.pk,
                "box_code": box.global_code,
                "revision": proposal.revision,
                **box_meta,
            },
        )
    return proposal


def mark_not_received_proposal(*, actor, organization, proposal_id, data):
    """Source-only not-received closure after handover; returns box to active."""
    from .box_donation import DonationError, _locked_admin, _validated

    values = _validated(NotReceivedSerializer, data)
    with transaction.atomic():
        source, actor = _locked_admin(actor, organization)
        replayed, fingerprint = _check_replay(
            source, actor, proposal_id, "not_received", values
        )
        if replayed is not None:
            return replayed
        box, proposal = _lock_proposal_and_box(
            organization=source,
            proposal_id=proposal_id,
            side="source",
            lock_registry=True,
        )
        if proposal.state not in BoxDonationProposal.HANDED_OVER_STATES:
            raise DonationError(
                "proposal_not_handed_over",
                409,
                "Only a given or shipped donation can be marked not received.",
                state=proposal.state,
                revision=proposal.revision,
            )
        _require_revision(proposal, values["expected_revision"])
        zone = _lock_return_zone(source, values["thermal_zone_id"])
        _require_transferred_owned(box, proposal)
        now = timezone.now()
        box_meta = return_transferred_box_to_active(
            box=box, thermal_zone=zone, user=actor, returned_at=now
        )
        proposal.state = BoxDonationProposal.State.NOT_RECEIVED
        proposal.revision += 1
        proposal.not_received_by = actor
        proposal.not_received_at = now
        proposal.save(
            update_fields=[
                "state",
                "revision",
                "not_received_by",
                "not_received_at",
            ]
        )
        _record_receipt(
            proposal=proposal,
            organization=source,
            actor=actor,
            action="not_received",
            request_id=values.get("request_id"),
            fingerprint=fingerprint,
        )
        write_box_donation_action(
            "box_donation_not_received",
            organization=source,
            actor=actor,
            action=AuditLog.Action.ARCHIVE,
            proposal_id=proposal.proposal_id,
            description="Box donation marked not received",
            facts={"boxCode": box.global_code},
            metadata={
                "box_id": box.pk,
                "box_code": box.global_code,
                "revision": proposal.revision,
                **box_meta,
            },
        )
    return proposal
