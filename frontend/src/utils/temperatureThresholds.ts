import type { TranslationKey } from '../i18n';

export const INSTITUTION_SETTINGS_PATH = '/api/institution/settings/';

export type InstitutionSettings = {
  temperature_watch_threshold_c: string;
  temperature_out_threshold_c: string;
  can_edit: boolean;
};

export type ThresholdField =
  | 'temperature_watch_threshold_c'
  | 'temperature_out_threshold_c';

export const THRESHOLD_FIELDS: readonly ThresholdField[] = [
  'temperature_watch_threshold_c',
  'temperature_out_threshold_c',
];

/** Field error codes shared with the Django validation. */
export type ThresholdErrorCode =
  | 'required'
  | 'invalid'
  | 'not_positive'
  | 'too_precise'
  | 'too_large'
  | 'not_above_watch';

export type ThresholdDraft = Record<ThresholdField, string>;
export type ThresholdErrors = Partial<
  Record<ThresholdField, ThresholdErrorCode>
>;

export type ThresholdParseResult =
  | { ok: true; values: Record<ThresholdField, string> }
  | { ok: false; errors: ThresholdErrors };

// Stored as three digits with one decimal place.
export const MAX_THRESHOLD_C = '99.9';
// Same defaults as Organization in Django, shown in the settings note.
export const DEFAULT_THRESHOLDS_C: Record<ThresholdField, string> = {
  temperature_watch_threshold_c: '0.5',
  temperature_out_threshold_c: '1.5',
};
const NUMBER_PATTERN = /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)$/;

export const THRESHOLD_ERROR_KEYS: Record<ThresholdErrorCode, TranslationKey> =
  {
    required: 'institutionSettingsErrorRequired',
    invalid: 'institutionSettingsErrorInvalid',
    not_positive: 'institutionSettingsErrorNotPositive',
    too_precise: 'institutionSettingsErrorTooPrecise',
    too_large: 'institutionSettingsErrorTooLarge',
    not_above_watch: 'institutionSettingsErrorNotAboveWatch',
  };

/** The decimal separator of a locale: "," in French, "." in English. */
export function getDecimalSeparator(locale: string) {
  return (
    new Intl.NumberFormat(locale)
      .formatToParts(1.5)
      .find((part) => part.type === 'decimal')?.value ?? '.'
  );
}

/**
 * "1.50" -> "1.5" (or "1,5" in French): the field shows the value in the
 * interface language, not the storage format. Parsing accepts both.
 */
export function buildThresholdDraft(
  settings: Pick<InstitutionSettings, ThresholdField>,
  locale: string,
): ThresholdDraft {
  const separator = getDecimalSeparator(locale);
  return {
    temperature_watch_threshold_c: trimDecimal(
      settings.temperature_watch_threshold_c,
      separator,
    ),
    temperature_out_threshold_c: trimDecimal(
      settings.temperature_out_threshold_c,
      separator,
    ),
  };
}

function trimDecimal(value: string, separator: string) {
  const numeric = Number(value);
  return Number.isFinite(numeric)
    ? String(numeric).replace('.', separator)
    : value;
}

/**
 * Tenths as an integer, so comparisons never use binary fractions.
 * Returns an error code when the text is not a valid threshold.
 */
function parseTenths(text: string): number | ThresholdErrorCode {
  const value = text.trim().replace(',', '.');
  if (!value) return 'required';
  if (!NUMBER_PATTERN.test(value)) return 'invalid';
  const negative = value.startsWith('-');
  const [whole, fraction = ''] = value.replace(/^[+-]/, '').split('.');
  const significant = fraction.replace(/0+$/, '');
  const wholeDigits = whole.replace(/^0+/, '');
  const isZero = !wholeDigits && !/[1-9]/.test(fraction);
  if (negative || isZero) return 'not_positive';
  // Same order as the server: above 99.9 is too large before too precise.
  if (
    wholeDigits.length > 2 ||
    (wholeDigits === '99' && significant.length > 1 && significant[0] === '9')
  )
    return 'too_large';
  if (significant.length > 1) return 'too_precise';
  return Number(wholeDigits || '0') * 10 + Number(significant || '0');
}

/** Mirror the server rules so errors show before saving; Django stays the authority. */
export function parseThresholdDraft(
  draft: ThresholdDraft,
): ThresholdParseResult {
  const errors: ThresholdErrors = {};
  const tenths: Partial<Record<ThresholdField, number>> = {};
  for (const field of THRESHOLD_FIELDS) {
    const parsed = parseTenths(draft[field]);
    if (typeof parsed === 'number') tenths[field] = parsed;
    else errors[field] = parsed;
  }
  const watch = tenths.temperature_watch_threshold_c;
  const out = tenths.temperature_out_threshold_c;
  if (watch !== undefined && out !== undefined && watch >= out)
    errors.temperature_out_threshold_c = 'not_above_watch';
  if (watch === undefined || out === undefined || Object.keys(errors).length)
    return { ok: false, errors };
  return {
    ok: true,
    values: {
      temperature_watch_threshold_c: formatTenths(watch),
      temperature_out_threshold_c: formatTenths(out),
    },
  };
}

/** One valid threshold in API format ("1,5" -> "1.5"), or null. */
export function parseThresholdValue(text: string): string | null {
  const tenths = parseTenths(text);
  return typeof tenths === 'number' ? formatTenths(tenths) : null;
}

function formatTenths(tenths: number) {
  return `${Math.floor(tenths / 10)}.${tenths % 10}`;
}

const ERROR_CODES = new Set<string>(Object.keys(THRESHOLD_ERROR_KEYS));

/** Field codes from a 400 response, or null when the body is not that contract. */
export function getThresholdApiErrors(data: unknown): ThresholdErrors | null {
  if (!data || typeof data !== 'object') return null;
  const { code, errors } = data as { code?: unknown; errors?: unknown };
  if (code !== 'invalid_temperature_thresholds' || !errors) return null;
  if (typeof errors !== 'object') return null;
  const result: ThresholdErrors = {};
  for (const field of THRESHOLD_FIELDS) {
    const value = (errors as Record<string, unknown>)[field];
    if (typeof value === 'string' && ERROR_CODES.has(value))
      result[field] = value as ThresholdErrorCode;
  }
  return Object.keys(result).length ? result : null;
}

export type TemperatureLevel = 'normal' | 'watch' | 'out';

export const TEMPERATURE_LEVEL_KEYS: Record<TemperatureLevel, TranslationKey> =
  {
    normal: 'temperatureLevelNormal',
    watch: 'temperatureLevelWatch',
    out: 'temperatureLevelOut',
  };
