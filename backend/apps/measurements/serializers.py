from rest_framework import serializers

from .models import BiologicalMeasurement


class BiologicalMeasurementCreateSerializer(serializers.ModelSerializer):
    polyp_count_estimated = serializers.BooleanField(
        required=False, default=False, allow_null=True
    )
    ephyrae_count_estimated = serializers.BooleanField(
        required=False, default=False, allow_null=True
    )

    class Meta:
        model = BiologicalMeasurement
        fields = [
            "measured_on",
            "polyp_count",
            "polyp_count_estimated",
            "ephyrae_count",
            "ephyrae_count_estimated",
            "strobila_count",
            "salinity_psu",
            "culture_status",
            "needs_attention",
            "notes",
        ]
        # Live entry never writes "not measured": NULL is reserved for
        # historical rows. An omitted value still defaults to a real 0.
        extra_kwargs = {
            field: {"allow_null": False}
            for field in (
                "strobila_count",
                "culture_status",
                "needs_attention",
                "notes",
            )
        }

    def validate(self, attrs):
        attrs = super().validate(attrs)
        for count_field, estimated_field in (
            ("polyp_count", "polyp_count_estimated"),
            ("ephyrae_count", "ephyrae_count_estimated"),
        ):
            count = attrs.get(
                count_field,
                getattr(
                    self.instance, count_field, 0 if self.instance is None else None
                ),
            )
            estimated = attrs.get(
                estimated_field, getattr(self.instance, estimated_field, False)
            )
            if self.instance is None and count_field not in attrs and estimated is True:
                raise serializers.ValidationError(
                    {estimated_field: "An estimate requires a count."}
                )
            if count is None and estimated is True:
                raise serializers.ValidationError(
                    {estimated_field: "An estimate requires a count."}
                )
            if count is None:
                attrs[estimated_field] = None
            elif (
                estimated_field in attrs and estimated is None and self.instance is None
            ):
                attrs[estimated_field] = False
        return attrs
