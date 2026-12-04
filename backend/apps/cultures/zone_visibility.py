"""Read-side visibility for zone references on organization-owned records."""


def visible_zone(zone, organization_id):
    """Keep the referencing record, revealing the zone only to its own institution."""
    return (
        zone if zone is not None and zone.organization_id == organization_id else None
    )
