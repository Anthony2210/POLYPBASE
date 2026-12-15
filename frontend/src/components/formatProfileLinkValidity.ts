import { getLanguageLocale, type Language } from '../i18n';

const units = [
  ['day', 86400],
  ['hour', 3600],
  ['minute', 60],
  ['second', 1],
] as const;

export function formatProfileLinkValidity(
  seconds: number | undefined,
  language: Language,
): string | null {
  if (seconds === undefined || !Number.isSafeInteger(seconds) || seconds < 0)
    return null;

  const locale = getLanguageLocale(language);
  // French omits the minute unit in an hours-and-minutes duration: 2 h 05.
  const compactFrenchHours =
    language === 'fr' &&
    seconds >= 3600 &&
    seconds < 86400 &&
    seconds % 60 === 0;
  let remainder = seconds;
  const parts: string[] = [];
  for (const [unit, size] of units) {
    const value = Math.floor(remainder / size);
    remainder %= size;
    if (value === 0 && !(unit === 'second' && parts.length === 0)) continue;

    if (compactFrenchHours && unit === 'minute') {
      parts.push(
        new Intl.NumberFormat(locale, { minimumIntegerDigits: 2 }).format(
          value,
        ),
      );
      continue;
    }

    const formatted = new Intl.NumberFormat(locale, {
      style: 'unit',
      unit,
      unitDisplay: unit === 'day' ? 'long' : 'short',
    }).format(value);
    parts.push(language === 'ja' ? formatted.replace(/\s/gu, '') : formatted);
  }
  return parts.join(language === 'ja' ? '' : ' ');
}
