"""The single write guard for a transferred Box, and its read-side helpers.

A transferred Box was given or shipped to another institution. From that date
this institution's row is read-only: no record, movement, lifecycle change,
planning change, label confirmation, DNA validation or donation, and no
historical correction either (record and movement corrections, past movement
insertion, movement removal). Species recoding and strain species
reassignment are not laboratory writes on the Box: they treat it like an
inactive Box and do not call this guard.

Writers call ``refuse_transferred_box`` on the row they locked, after the Box
row lock and before any write, so a refusal writes nothing and audits nothing.
Besides the stored status, a row whose latest ownership episode is closed no
longer holds the Box and is refused the same way.
"""

from datetime import datetime, time

from django.utils import timezone
from django.utils.translation import gettext_lazy as _
from rest_framework import status
from rest_framework.exceptions import APIException

from .models import Box, BoxDonationProposal, BoxOwnershipEpisode

BOX_TRANSFERRED = "box_transferred"
TRANSFERRED_MESSAGE = _(
    "This box was transferred to another institution. Its history can no longer be edited."
)


class BoxTransferredError(APIException):
    """Every write on a transferred Box: HTTP 409 with a stable code."""

    status_code = status.HTTP_409_CONFLICT
    default_code = BOX_TRANSFERRED
    default_detail = TRANSFERRED_MESSAGE

    def __init__(self, box_id=None):
        self.box_id = box_id
        super().__init__({"detail": TRANSFERRED_MESSAGE, "code": BOX_TRANSFERRED})


def _closed_episode_box_ids(box_ids):
    """IDs among ``box_ids`` whose latest ownership episode has ended."""
    latest = {}
    rows = (
        BoxOwnershipEpisode.objects.filter(local_box_id__in=box_ids)
        .order_by("local_box_id", "-sequence")
        .values_list("local_box_id", "ended_at")
    )
    for box_id, ended_at in rows:
        latest.setdefault(box_id, ended_at)
    return {box_id for box_id, ended_at in latest.items() if ended_at is not None}


def is_transferred(box):
    """Stored status only: the cheap check used by read paths."""
    return box.status == Box.Status.TRANSFERRED


def refuse_transferred_boxes(boxes):
    """Raise ``BoxTransferredError`` if any locked row has left the institution."""
    boxes = list(boxes)
    for box in boxes:
        if is_transferred(box):
            raise BoxTransferredError(box.pk)
    closed = _closed_episode_box_ids([box.pk for box in boxes])
    if closed:
        raise BoxTransferredError(min(closed))


def refuse_transferred_box(box):
    """Raise ``BoxTransferredError`` if this locked row has left the institution."""
    refuse_transferred_boxes([box])
    return box


def sender_history_end(box):
    """End of this institution's history of a transferred Box, or None.

    Before reception, the sender's history ends on the declared handover date
    of the open ``given`` or ``shipped`` proposal. After reception, the end of
    the row's latest closed ownership episode bounds the history. None means
    no recorded bound, never "no end".
    """
    if not is_transferred(box):
        return None
    handed_over_on = (
        BoxDonationProposal.objects.filter(
            source_box_id=box.pk,
            state__in=BoxDonationProposal.HANDED_OVER_STATES,
            handed_over_on__isnull=False,
        )
        .order_by("-handed_over_at", "-pk")
        .values_list("handed_over_on", flat=True)
        .first()
    )
    if handed_over_on is not None:
        return datetime.combine(
            handed_over_on,
            time(23, 59, 59, 999999),
            tzinfo=timezone.get_default_timezone(),
        )
    episode = (
        BoxOwnershipEpisode.objects.filter(local_box_id=box.pk)
        .order_by("-sequence")
        .values_list("ended_at", flat=True)
        .first()
    )
    return episode
