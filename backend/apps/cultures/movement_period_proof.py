"""Exact period-link proof for movement history writes."""


def _prove_endpoint(movement, periods_by_id, *, period_id, zone_id, boundary):
    def matches(period):
        return (
            period.box_id == movement.box_id
            and period.thermal_zone_id == zone_id
            and getattr(period, boundary) == movement.moved_at
        )

    if period_id is not None:
        period = periods_by_id.get(period_id)
        if period is None or not matches(period):
            return None
    else:
        matches_at_boundary = [
            period for period in periods_by_id.values() if matches(period)
        ]
        if len(matches_at_boundary) != 1:
            return None
        period = matches_at_boundary[0]

    if period.end_date_unknown or (
        period.ends_at is not None and period.starts_at >= period.ends_at
    ):
        return None
    return period


def prove_movement_period_links(movement, periods_by_id):
    """Return the proven (origin, destination), or None, without writing anything.

    The caller supplies the box's complete period snapshot, keyed by ID and
    locked for writes. A recorded link must match; only an absent link may
    use a unique exact boundary. This proves period identity, not movement
    provenance, and does not authorize or mutate the movement.
    """
    origin = _prove_endpoint(
        movement,
        periods_by_id,
        period_id=movement.origin_location_id,
        zone_id=movement.from_thermal_zone_id,
        boundary="ends_at",
    )
    destination = _prove_endpoint(
        movement,
        periods_by_id,
        period_id=movement.destination_location_id,
        zone_id=movement.to_thermal_zone_id,
        boundary="starts_at",
    )
    if origin is None or destination is None:
        return None
    return origin, destination
