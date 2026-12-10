export type ZoneTemperatureOrderSource = {
  id: number;
  target_temperature_c: string | null;
  latest_temperature: {
    average_temperature_c: number | string;
  } | null;
};

export function parseZoneTemperature(
  value: string | number | null | undefined,
): number | null {
  if (value === null || value === undefined || value === '') return null;
  const numericValue =
    typeof value === 'number' ? value : Number.parseFloat(value);
  return Number.isFinite(numericValue) ? numericValue : null;
}

export function getZoneReferenceTemperature(
  zone: ZoneTemperatureOrderSource,
): number | null {
  return (
    parseZoneTemperature(zone.target_temperature_c) ??
    parseZoneTemperature(zone.latest_temperature?.average_temperature_c)
  );
}

export function compareZoneReferenceTemperatures(
  first: number | null,
  second: number | null,
): number {
  return (
    (first ?? Number.POSITIVE_INFINITY) -
    (second ?? Number.POSITIVE_INFINITY)
  );
}

export function sortZonesByReferenceTemperature<
  Zone extends ZoneTemperatureOrderSource,
>(zones: readonly Zone[]): Zone[] {
  return [...zones].sort((first, second) =>
    compareZoneReferenceTemperatures(
      getZoneReferenceTemperature(first),
      getZoneReferenceTemperature(second),
    ),
  );
}
