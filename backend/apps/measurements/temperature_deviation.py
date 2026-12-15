"""Temperature deviation level of a location against its institution thresholds."""

from dataclasses import dataclass
from decimal import ROUND_HALF_UP, Decimal, localcontext

NORMAL = "normal"
WATCH = "watch"
OUT = "out"
DEVIATION_LEVELS = (NORMAL, WATCH, OUT)
DEVIATION_STEP_C = Decimal("0.1")


@dataclass(frozen=True)
class TemperatureThresholds:
    """The two institution thresholds, in °C of absolute deviation."""

    watch_c: Decimal
    out_c: Decimal

    @classmethod
    def for_organization(cls, organization):
        """Read the thresholds of an institution the caller already authorized."""
        return cls(
            watch_c=organization.temperature_watch_threshold_c,
            out_c=organization.temperature_out_threshold_c,
        )


def _exact(value, name):
    # Binary floats would move boundaries (20.6 - 20.1 > 0.5), so only exact
    # numbers are accepted; bool is rejected although it subclasses int.
    if isinstance(value, bool) or not isinstance(value, (Decimal, int)):
        raise TypeError(
            f"{name} must be a Decimal or an int, not {type(value).__name__}"
        )
    if isinstance(value, Decimal) and not value.is_finite():
        raise ValueError(f"{name} must be finite")
    return value


def rounded_deviation(mean, setpoint):
    """Return ``abs(mean - setpoint)`` rounded half up to one decimal, or ``None``.

    This is the deviation shown on screen. The difference is taken at the same
    60-digit precision as the 4-hour mean, then rounded once, so ``0.54``
    becomes ``0.5`` and ``0.55`` becomes ``0.6`` for either sign.

    INVARIANT: Only ``None`` means missing; a 0 °C mean or target is a value.
    """
    if mean is None or setpoint is None:
        return None
    mean = _exact(mean, "mean")
    setpoint = _exact(setpoint, "setpoint")
    with localcontext() as context:
        context.prec = 60
        deviation = abs(Decimal(mean) - Decimal(setpoint))
        return deviation.quantize(DEVIATION_STEP_C, rounding=ROUND_HALF_UP)


def deviation_level(mean, setpoint, thresholds):
    """Return ``normal``, ``watch``, ``out`` or ``None`` for a location.

    ``mean`` is the location's 4-hour mean and ``setpoint`` its target, in °C.
    The level compares the displayed deviation, ``rounded_deviation()``, with
    the thresholds: normal up to ``thresholds.watch_c`` included, watch up to
    ``thresholds.out_c`` included, out beyond. The value shown on screen and
    its level therefore always agree. Without a mean or a setpoint there is no
    level.

    INVARIANT: Only ``None`` means missing; a 0 °C mean or target is a value.
    """
    deviation = rounded_deviation(mean, setpoint)
    if deviation is None:
        return None
    watch = _exact(thresholds.watch_c, "watch threshold")
    out = _exact(thresholds.out_c, "out threshold")
    if deviation <= watch:
        return NORMAL
    if deviation <= out:
        return WATCH
    return OUT
