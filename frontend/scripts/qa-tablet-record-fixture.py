"""Shape the synthetic volume box for qa-tablet-record-browser.mjs.

Run by visual-baseline-server.py after the seed, on its in-memory database.
At the fixed instant of 6 Jan. 2027 the box has no record for the current
week, so its page offers the new record form. Its latest synthetic record gets
a long synthetic comment, so the last record card cuts it with "Voir plus".
"""

from apps.measurements.models import BiologicalMeasurement

latest = (
    BiologicalMeasurement.objects.canonical()
    .filter(box__global_code="DEMO-VOL-0002")
    .order_by("-measured_on", "-id")
    .first()
)
BiologicalMeasurement.objects.filter(pk=latest.pk).update(
    notes=" ".join(["Observation synthétique de contrôle du bac."] * 12)
)
