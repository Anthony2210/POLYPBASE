"""Ordering rules for the displayed columns of the administration inventory."""

import re
import unicodedata

from django.db.models import (
    BigIntegerField,
    Case,
    CharField,
    F,
    Func,
    IntegerField,
    OuterRef,
    Subquery,
    When,
)
from django.db.models.functions import Collate
from rest_framework.exceptions import ValidationError

from apps.measurements.models import BiologicalMeasurement

from .models import Box, BoxLocation, ThermalZone


ORDERING_FIELDS = frozenset(
    {
        "code",
        "species",
        "location",
        "created_on",
        "latest_measurement_on",
        "latest_polyps",
        "latest_ephyrae",
    }
)
MEASUREMENT_COUNTS = {"latest_polyps": "polyp_count", "latest_ephyrae": "ephyrae_count"}
# Require a separate temperature suffix so identifiers such as "Rack 2B25C"
# and a temperature in the middle of a name stay part of the location name.
TEMPERATURE_SUFFIX = re.compile(r"(?:^|\s+)[+-]?[0-9]+(?:[.,][0-9]+)?\s*°?\s*c\s*\Z")
DIGIT_RUN = re.compile(r"[0-9]+")
# Combining Diacritical Marks only: Japanese (han)dakuten (U+3099, U+309A)
# stay significant, so か and が remain distinct.
LATIN_ACCENT = re.compile("[̀-ͯ]")


def _without_latin_accents(value):
    decomposed = unicodedata.normalize("NFKD", value)
    return unicodedata.normalize("NFC", LATIN_ACCENT.sub("", decomposed))


def parse_inventory_ordering(query_params):
    """Accept zero or one exact ordering token; never silently pick a repeat."""
    values = query_params.getlist("ordering")
    if not values:
        return None
    if len(values) != 1 or values[0].removeprefix("-") not in ORDERING_FIELDS:
        raise ValidationError({"ordering": "invalid_choice"}, code="invalid_choice")
    return values[0]


def inventory_latest_measurements():
    return BiologicalMeasurement.objects.canonical().order_by(
        "-week_start", "-created_at", "-pk"
    )


def inventory_latest_locations(organization):
    return BoxLocation.objects.filter(
        thermal_zone__organization_id=organization,
    ).order_by("-starts_at", "-pk")


def _natural_key(value):
    if value is None:
        return None

    def encode(match):
        digits = match[0].lstrip("0")
        return f"0{len(digits):03d}{digits}"

    return DIGIT_RUN.sub(encode, value)


def register_sqlite_inventory_ordering(sender, connection, **kwargs):
    if connection.vendor != "sqlite":
        return

    def casefold(value):
        return None if value is None else value.casefold()

    for name, function in (
        ("polypbase_inventory_casefold", casefold),
        ("polypbase_inventory_natural", _natural_key),
    ):
        connection.connection.create_function(name, 1, function, deterministic=True)


class _Casefold(Func):
    function = "polypbase_inventory_casefold"
    output_field = CharField()

    def as_postgresql(self, compiler, connection, **extra_context):
        # PostgreSQL 18's builtin Unicode collation folds independently of the
        # database locale (e.g. É/é and ß/ss), like SQLite's Python casefold.
        text, params = compiler.compile(self.source_expressions[0])
        return f'(CASEFOLD({text} COLLATE "pg_unicode_fast") COLLATE "C")', params


class _NaturalKey(Func):
    function = "polypbase_inventory_natural"
    output_field = CharField()

    def as_postgresql(self, compiler, connection, **extra_context):
        # Encode digit runs by significant length, then digits. This handles
        # legacy codes with arbitrary runs/zero padding without numeric casts.
        # A three-digit length covers the 100-character code, including folds.
        text, params = compiler.compile(Collate(self.source_expressions[0], "C"))
        return (
            f'''(SELECT string_agg(
                        CASE WHEN part[1] ~ '^[0-9]'
                            THEN '0' || lpad(length(ltrim(part[1], '0'))::text, 3, '0')
                                || ltrim(part[1], '0')
                            ELSE part[1] END, '' ORDER BY pos)
                    FROM regexp_matches({text}, '[0-9]+|[^0-9]+|^$', 'g')
                    WITH ORDINALITY AS tokens(part, pos)) COLLATE "C"''',
            params,
        )


class _LocationRank(Func):
    output_field = IntegerField()

    def __init__(self, zone_id, rank_by_zone):
        super().__init__(zone_id)
        self.rank_by_zone = rank_by_zone

    def as_sql(self, compiler, connection, **extra_context):
        # A simple CASE evaluates the displayed-zone subquery only once per row,
        # instead of repeating it in a searched WHEN condition for each zone.
        zone, zone_params = compiler.compile(self.source_expressions[0])
        branches = "WHEN %s THEN %s " * len(self.rank_by_zone)
        params = tuple(value for pair in self.rank_by_zone.items() for value in pair)
        return f"CAST(CASE {zone} {branches}END AS integer)", (*zone_params, *params)


def _location_ranks(database, organization_ids, *, descending):
    zones = (
        ThermalZone.objects.using(database)
        .filter(
            organization_id__in=organization_ids,
        )
        .order_by()
        .values_list("pk", "name", "target_temperature_c")
    )
    keys = {}
    for zone_id, name, temperature in zones:
        full_name = name.casefold()
        base_name = TEMPERATURE_SUFFIX.sub("", full_name)
        # Compare base names alphabetically without Latin accents, then break
        # ties with the accented base so "Etuve" and "Étuve" stay distinct.
        # Reverse the null marker as well as the sort so a missing setpoint
        # always follows known setpoints within the same base name.
        keys[zone_id] = (
            _natural_key(_without_latin_accents(base_name)),
            _natural_key(base_name),
            (temperature is None) != descending,
            temperature,
            full_name,
        )
    rank_by_key = {
        key: rank
        for rank, key in enumerate(sorted(set(keys.values()), reverse=descending))
    }
    # Distinct zones with the same displayed key must share a rank; their boxes
    # then compare by box PK rather than by a hidden zone ID tie-breaker.
    return {zone_id: rank_by_key[key] for zone_id, key in keys.items()}


def _displayed_location_id():
    # Match the inventory UI: only inactive/transferred boxes use last-known
    # locations. A masked current zone cannot fall back to a historical one.
    last_location = inventory_latest_locations(OuterRef("organization_id")).filter(
        box_id=OuterRef("pk"),
    )
    return Case(
        When(
            status__in=(Box.Status.INACTIVE, Box.Status.TRANSFERRED),
            then=Subquery(last_location.values("thermal_zone_id")[:1]),
        ),
        When(
            thermal_zone__organization_id=F("organization_id"),
            then=F("thermal_zone_id"),
        ),
        output_field=BigIntegerField(),
    )


def order_box_inventory(queryset, ordering=None, *, organization_ids=()):
    """Sort scoped boxes before pagination; location needs the same authorized organization IDs."""
    if ordering is None:
        return queryset.annotate(
            inventory_status_order=Case(
                When(status=Box.Status.PENDING_REVIEW, then=0),
                When(status=Box.Status.ACTIVE, then=1),
                When(status=Box.Status.INACTIVE, then=2),
                When(status=Box.Status.TRANSFERRED, then=3),
                default=4,
                output_field=IntegerField(),
            )
        ).order_by("inventory_status_order", "global_code")

    descending = ordering.startswith("-")

    def by(expression):
        if descending:
            return expression.desc(nulls_last=True)
        return expression.asc(nulls_last=True)

    field = ordering.removeprefix("-")
    if field == "location":
        ranks = _location_ranks(queryset.db, organization_ids, descending=descending)
        if not ranks:
            return queryset.order_by("pk")
        return queryset.order_by(
            _LocationRank(_displayed_location_id(), ranks).asc(nulls_last=True), "pk"
        )
    elif field == "code":
        keys = (_NaturalKey(_Casefold(F("global_code"))),)
    elif field == "species":
        keys = (
            _Casefold(F("strain__species__scientific_name")),
            _NaturalKey(_Casefold(F("global_code"))),
        )
    elif field == "created_on":
        keys = (F("inventory_created_on_annotation"),)
    elif field == "latest_measurement_on":
        keys = (F("latest_measurement_on_annotation"),)
    else:
        latest = inventory_latest_measurements().filter(box_id=OuterRef("pk"))
        keys = (Subquery(latest.values(MEASUREMENT_COUNTS[field])[:1]),)
    return queryset.order_by(*(by(key) for key in keys), "pk")
