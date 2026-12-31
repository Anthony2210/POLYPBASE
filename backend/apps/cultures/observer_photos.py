"""Profile photo URLs of record observers for the box page."""

from apps.accounts.models import OrganizationMembership
from apps.accounts.profile_photo_api import photo_urls_for_members
from apps.measurements.models import BiologicalMeasurement


def observer_photo_urls(*, viewer, organization, measurements):
    """Return ``{user_id: url}`` for the known observers of ``measurements``.

    SECURITY: ``organization`` is the active institution that owns the box. A
    URL is returned only when the viewer is an active member of that active
    institution and the observer is an active, visible member of it with an
    active account. There is no superuser bypass. Former, hidden, inactive and
    other-institution observers get no URL, so the page shows their initials.
    The lookup costs at most two queries, whatever the number of records.
    """
    observer_ids = {
        measurement.original_observer_id
        for measurement in measurements
        if measurement is not None
        and measurement.observer_status == BiologicalMeasurement.ObserverStatus.KNOWN
        and measurement.original_observer_id is not None
    }
    if (
        not observer_ids
        or viewer is None
        or not viewer.is_authenticated
        or not viewer.is_active
        or not organization.is_active
    ):
        return {}
    memberships = OrganizationMembership.objects.filter(
        organization_id=organization.pk,
        organization__is_active=True,
        user_id__in=observer_ids | {viewer.pk},
        is_active=True,
        user__is_active=True,
    ).values_list("user_id", "is_hidden_from_team")
    viewer_is_active_member = False
    visible_observer_ids = set()
    for user_id, is_hidden in memberships:
        if user_id == viewer.pk:
            viewer_is_active_member = True
        if user_id in observer_ids and not is_hidden:
            visible_observer_ids.add(user_id)
    return photo_urls_for_members(
        viewer_is_active_member=viewer_is_active_member,
        user_ids=visible_observer_ids,
    )
