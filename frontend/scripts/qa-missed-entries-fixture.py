"""Shape the synthetic volume box for qa-missed-entries-browser.mjs.

Run by visual-baseline-server.py after the seed, on its in-memory database.
The box is planned on Mondays since it entered, with no dated weekday change,
so each past week without a record is a missed week. Removing four synthetic
records leaves the gap of 26 Oct. to 22 Nov. 2026 drawn in the approved image.
"""

from datetime import date

from apps.cultures.models import Box
from apps.measurements.models import BiologicalMeasurement

Box.objects.filter(global_code="DEMO-VOL-0002").update(planned_weekday=1)
BiologicalMeasurement.objects.canonical().filter(
    box__global_code="DEMO-VOL-0002",
    week_start__gte=date(2026, 10, 26),
    week_start__lte=date(2026, 11, 16),
).delete()
