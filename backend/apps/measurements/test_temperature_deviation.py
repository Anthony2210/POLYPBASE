"""Boundaries of the shared temperature deviation level."""

from decimal import Decimal

from django.test import SimpleTestCase

from apps.organizations.models import Organization

from .temperature_deviation import (
    NORMAL,
    OUT,
    WATCH,
    TemperatureThresholds,
    deviation_level,
    rounded_deviation,
)

D = Decimal
DEFAULTS = TemperatureThresholds(watch_c=D("0.5"), out_c=D("1.5"))


class DeviationLevelTests(SimpleTestCase):
    def assertLevel(self, mean, setpoint, expected, thresholds=DEFAULTS):
        self.assertEqual(deviation_level(mean, setpoint, thresholds), expected)

    def test_thresholds_are_inclusive_upper_bounds(self):
        cases = [
            (D("20.0"), NORMAL),
            (D("20.5"), NORMAL),
            (D("20.6"), WATCH),
            (D("21.5"), WATCH),
            (D("21.6"), OUT),
            (D("30"), OUT),
        ]
        for mean, expected in cases:
            with self.subTest(mean=mean):
                self.assertLevel(mean, D("20.0"), expected)

    def test_level_uses_the_deviation_rounded_half_up_to_one_decimal(self):
        cases = [
            (D("20.54"), D("0.5"), NORMAL),
            (D("20.549999"), D("0.5"), NORMAL),
            (D("20.55"), D("0.6"), WATCH),
            (D("21.54"), D("1.5"), WATCH),
            (D("21.55"), D("1.6"), OUT),
            (D("20.04"), D("0.0"), NORMAL),
            (D("20.05"), D("0.1"), NORMAL),
        ]
        for mean, shown, expected in cases:
            with self.subTest(mean=mean):
                self.assertEqual(rounded_deviation(mean, D("20.0")), shown)
                self.assertLevel(mean, D("20.0"), expected)

    def test_every_half_step_rounds_up(self):
        for tenths in range(0, 30):
            half = D(tenths) / 10 + D("0.05")
            expected = D(tenths + 1) / 10
            for mean in (D("20") + half, D("20") - half):
                with self.subTest(mean=mean):
                    self.assertEqual(rounded_deviation(mean, D("20")), expected)

    def test_negative_deviations_use_the_rounded_absolute_difference(self):
        cases = [
            (D("19.5"), NORMAL),
            (D("19.46"), NORMAL),
            (D("19.45"), WATCH),
            (D("19.4"), WATCH),
            (D("18.5"), WATCH),
            (D("18.46"), WATCH),
            (D("18.45"), OUT),
            (D("18.4"), OUT),
        ]
        for mean, expected in cases:
            with self.subTest(mean=mean):
                self.assertLevel(mean, D("20.0"), expected)

    def test_missing_mean_or_setpoint_has_no_level(self):
        self.assertIsNone(deviation_level(None, D("20.0"), DEFAULTS))
        self.assertIsNone(deviation_level(D("20.0"), None, DEFAULTS))
        self.assertIsNone(deviation_level(None, None, DEFAULTS))

    def test_zero_is_a_real_temperature(self):
        self.assertLevel(D("0"), D("0.0"), NORMAL)
        self.assertLevel(D("0.0"), D("0.5"), NORMAL)
        self.assertLevel(D("0"), D("1.0"), WATCH)
        self.assertLevel(D("0"), D("2.0"), OUT)
        self.assertLevel(D("2.0"), D("0"), OUT)
        self.assertLevel(0, 0, NORMAL)
        self.assertLevel(D("-1.6"), D("0"), OUT)

    def test_monitoring_mean_is_rounded_once(self):
        # A 60-digit mean such as the 4-hour monitoring produces: just under a
        # half step stays below it, the exact half step rounds up.
        self.assertLevel(D("20.54" + "9" * 50), D("20"), NORMAL)
        self.assertLevel(D("20.55" + "0" * 50), D("20"), WATCH)
        self.assertLevel(D(61) / D(3), D("20"), NORMAL)
        self.assertEqual(rounded_deviation(D(61) / D(3), D("20")), D("0.3"))

    def test_rounded_deviation_keeps_zero_and_missing_apart(self):
        self.assertEqual(rounded_deviation(D("0"), D("0")), D("0.0"))
        self.assertEqual(rounded_deviation(D("-0.05"), D("0")), D("0.1"))
        self.assertIsNone(rounded_deviation(None, D("0")))
        self.assertIsNone(rounded_deviation(D("0"), None))

    def test_custom_thresholds(self):
        thresholds = TemperatureThresholds(watch_c=D("0.1"), out_c=D("0.2"))
        self.assertLevel(D("20.1"), D("20"), NORMAL, thresholds)
        self.assertLevel(D("20.2"), D("20"), WATCH, thresholds)
        self.assertLevel(D("20.3"), D("20"), OUT, thresholds)

    def test_binary_floats_and_booleans_are_rejected(self):
        for mean, setpoint in ((20.6, D("20.1")), (D("20.6"), 20.1), (True, 0)):
            with self.subTest(mean=mean, setpoint=setpoint):
                with self.assertRaises(TypeError):
                    deviation_level(mean, setpoint, DEFAULTS)
        with self.assertRaises(ValueError):
            deviation_level(D("NaN"), D("20"), DEFAULTS)

    def test_thresholds_come_from_the_institution(self):
        organization = Organization(
            name="Institution",
            temperature_watch_threshold_c=D("0.8"),
            temperature_out_threshold_c=D("2.0"),
        )
        thresholds = TemperatureThresholds.for_organization(organization)
        self.assertEqual(thresholds, TemperatureThresholds(D("0.8"), D("2.0")))
        self.assertLevel(D("20.8"), D("20"), NORMAL, thresholds)
        self.assertLevel(D("22.0"), D("20"), WATCH, thresholds)
