/** Localized numeric text with exactly one decimal place; callers supply the unit. */
export function createOneDecimalFormatter(locale?: string): Intl.NumberFormat {
  return new Intl.NumberFormat(locale, {
    minimumFractionDigits: 1,
    maximumFractionDigits: 1,
  });
}

export function formatTemperature(
  value: string | number | null | undefined,
  { includeUnit = true } = {},
) {
  if (value === null || value === undefined || value === '') return '-';
  const numericValue =
    typeof value === 'number' ? value : Number.parseFloat(value);
  return Number.isFinite(numericValue)
    ? `${numericValue.toFixed(1)}${includeUnit ? '°C' : ''}`
    : '-';
}

/** Signed difference in °C, without its unit. A rounded zero has no sign. */
export function formatSignedTemperature(value: number) {
  const magnitude = Math.abs(value).toFixed(1);
  const sign = Number(magnitude) === 0 ? '' : value > 0 ? '+' : '−';
  return `${sign}${magnitude}`;
}

export function formatTemperatureValue(
  value: string | number | null | undefined,
) {
  if (value === null || value === undefined || value === '') return '-';
  const numericValue =
    typeof value === 'number' ? value : Number.parseFloat(value);
  return Number.isFinite(numericValue) ? `${numericValue.toFixed(1)}°C` : '-';
}

export function formatSalinity(value: string | number | null | undefined) {
  if (value === null || value === undefined || value === '') return '-';
  const numeric = typeof value === 'string' ? Number.parseFloat(value) : value;
  return Number.isNaN(numeric) ? '-' : numeric.toFixed(1);
}
