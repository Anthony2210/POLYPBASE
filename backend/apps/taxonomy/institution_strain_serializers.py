"""Validate institutional strain creation and preserve historical receipt replay."""

import re
import uuid
from decimal import Decimal, InvalidOperation

from django.conf import settings
from rest_framework import serializers

from .countries import normalize_country_code
from .institution_species_services import InstitutionSpeciesInvalid
from .models import Origin

# Same three-letter grammar as box_identity.py.
SEGMENT = re.compile(r"^[A-Z]{3}$")
CLASSIFICATION_FIELDS = frozenset(
    {"location_label", "country_unknown", "location_unknown"}
)
PROVENANCE_FIELDS = CLASSIFICATION_FIELDS | {"country", "bbb_code"}
CREATION_FIELDS = PROVENANCE_FIELDS | {
    "request_id",
    "country_name",
    "link_collection_location",
    "acquisition_type",
    "donor_institution",
    "latitude",
    "longitude",
    "name",
    "name_language",
}
ACQUISITION_TYPES = (
    Origin.SourceType.DONATION,
    Origin.SourceType.FIELD_COLLECTION,
    Origin.SourceType.ARTIFICIAL_FERTILIZATION_WILD,
    Origin.SourceType.ARTIFICIAL_FERTILIZATION_CAPTIVE,
)
TEXT_MAX_LENGTH = 150
# Origin.latitude/longitude: DecimalField(max_digits=9, decimal_places=6).
COORDINATE_DECIMAL_PLACES = 6


def _clean_text(value, errors, field, *, max_length=TEXT_MAX_LENGTH):
    """Optional single-line text: None or blank is absent, never a stored empty value."""
    if value is None:
        return None
    if not isinstance(value, str) or "\x00" in value:
        errors[field] = ["invalid"]
        return None
    value = " ".join(value.split())
    if not value:
        return None
    if len(value) > max_length:
        errors[field] = ["too_long"]
    return value


def _clean_coordinate(value, errors, field, limit):
    """Decimal degrees; 0 is a real coordinate, only None/"" is absent."""
    if value is None or value == "":
        return None
    if isinstance(value, bool) or not isinstance(value, (int, float, str)):
        errors[field] = ["invalid"]
        return None
    try:
        number = Decimal(str(value).strip())
    except InvalidOperation:
        errors[field] = ["invalid"]
        return None
    if not number.is_finite():
        errors[field] = ["invalid"]
        return None
    if number < -limit or number > limit:
        errors[field] = ["out_of_range"]
        return None
    if -number.as_tuple().exponent > COORDINATE_DECIMAL_PLACES:
        errors[field] = ["too_precise"]
        return None
    return number.quantize(Decimal(1).scaleb(-COORDINATE_DECIMAL_PLACES))


def _clean_creation(data):
    """Return the cleaned creation request or refuse the payload.

    ``request_id`` is the client idempotency key: a UUID that identifies one
    deliberate creation intent. It is required so a retry can never allocate a
    second X by accident.
    """
    if not isinstance(data, dict):
        raise serializers.ValidationError({"non_field_errors": ["invalid"]})
    errors = {field: ["not_allowed"] for field in set(data) - CREATION_FIELDS}
    request_id = data.get("request_id")
    if isinstance(request_id, uuid.UUID):
        pass
    elif isinstance(request_id, str):
        try:
            request_id = uuid.UUID(request_id)
        except (ValueError, AttributeError, TypeError):
            errors["request_id"] = ["invalid"]
    else:
        errors["request_id"] = ["invalid"]

    raw_country = data.get("country")
    country = normalize_country_code(raw_country)
    if country is None and raw_country not in (None, ""):
        errors["country"] = ["invalid"]
    country_name = _clean_text(data.get("country_name"), errors, "country_name")
    location_label = _clean_text(data.get("location_label"), errors, "location_label")
    flags = {
        field: data.get(field, False)
        for field in ("country_unknown", "location_unknown")
    }
    for field, value in flags.items():
        if type(value) is not bool:
            errors[field] = ["invalid"]

    bbb_code = data.get("bbb_code")
    if bbb_code in (None, ""):
        bbb_code = None
    elif not isinstance(bbb_code, str) or not SEGMENT.fullmatch(
        bbb_code.strip().upper()
    ):
        errors["bbb_code"] = ["invalid_format"]
        bbb_code = None
    else:
        bbb_code = bbb_code.strip().upper()
    link = data.get("link_collection_location")
    if link is not None and (type(link) is not int or link <= 0):
        errors["link_collection_location"] = ["invalid"]

    acquisition = data.get("acquisition_type")
    if acquisition in (None, ""):
        acquisition = None
    elif acquisition not in ACQUISITION_TYPES:
        errors["acquisition_type"] = ["invalid"]
        acquisition = None
    donor = _clean_text(data.get("donor_institution"), errors, "donor_institution")
    if (
        donor is not None
        and acquisition != Origin.SourceType.DONATION
        and "acquisition_type" not in errors
    ):
        errors["donor_institution"] = ["donation_only"]

    latitude = _clean_coordinate(data.get("latitude"), errors, "latitude", 90)
    longitude = _clean_coordinate(data.get("longitude"), errors, "longitude", 180)
    if (
        "latitude" not in errors
        and "longitude" not in errors
        and (latitude is None) != (longitude is None)
    ):
        errors["latitude" if latitude is None else "longitude"] = ["required_pair"]

    name = _clean_text(data.get("name"), errors, "name")
    name_language = data.get("name_language")
    if name is None:
        name_language = None
    elif name_language not in {code for code, _label in settings.LANGUAGES}:
        errors["name_language"] = ["invalid"]
    if errors:
        raise serializers.ValidationError(errors)
    return {
        "request_id": request_id,
        "country": country,
        "country_name": country_name,
        "bbb_code": bbb_code,
        "link_collection_location": link,
        "location_label": location_label,
        **flags,
        "acquisition_type": acquisition,
        "donor_institution": donor,
        "latitude": latitude,
        "longitude": longitude,
        "name": name,
        "name_language": name_language,
    }


class InstitutionStrainCreationSerializer(serializers.BaseSerializer):
    def to_internal_value(self, data):
        return _clean_creation(data)

    def validate_new_intent(self):
        """Apply the current write contract after the service checks for a receipt."""
        cleaned = self.validated_data
        supplied = self.initial_data.keys()
        errors = {}
        if "country_name" in supplied:
            errors["country_name"] = ["not_allowed"]
        if cleaned["link_collection_location"] is not None:
            if PROVENANCE_FIELDS & supplied:
                errors["link_collection_location"] = [
                    "exclusive_with_provenance_fields"
                ]
        else:
            if cleaned["bbb_code"] is None:
                errors["bbb_code"] = ["required"]
            for field, flag in (
                ("country", "country_unknown"),
                ("location_label", "location_unknown"),
            ):
                if cleaned[flag] and field in supplied:
                    errors[field] = ["exclusive_with_unknown"]
                elif not cleaned[flag] and cleaned[field] is None:
                    errors[field] = ["required"]
        if errors:
            raise InstitutionSpeciesInvalid(errors)

    def receipt_matches(self, intent, previous):
        if "location_label" in previous:
            return "country_name" not in self.initial_data and intent == previous
        # Already committed legacy requests can replay, but their old payloads
        # cannot assign provenance on any new request.
        if CLASSIFICATION_FIELDS & self.initial_data.keys():
            return False
        legacy_intent = {
            field: value
            for field, value in intent.items()
            if field not in CLASSIFICATION_FIELDS
        }
        return previous == {
            **legacy_intent,
            "country_name": self.validated_data["country_name"],
        }
