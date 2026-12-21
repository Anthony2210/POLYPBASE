from .models import BoxLocation, BoxMovement


def lock_movement_history(box):
    """Lock movement rows then periods after the registry and Box are locked."""
    movements = list(
        BoxMovement.objects.select_for_update(of=("self",))
        .filter(box=box)
        .select_related("from_thermal_zone", "to_thermal_zone")
        .order_by("moved_at", "pk")
    )
    periods = list(
        BoxLocation.objects.select_for_update(of=("self",))
        .filter(box=box)
        .select_related("thermal_zone")
        .order_by("pk")
    )
    return movements, periods
