import type { PlannedWeekday } from '../types';

// Anchor on a known ISO week: 2024-01-01 has ISO weekday 1, so the days are consecutive UTC dates.
const ISO_WEEK_MONDAY_UTC_MS = Date.UTC(2024, 0, 1);
const DAY_MS = 86_400_000;

export const PLANNED_WEEKDAYS: readonly PlannedWeekday[] = [
  1, 2, 3, 4, 5, 6, 7,
];

/** Localized weekday name from the locale (Intl), never a hard-coded list. */
export function formatWeekdayName(
  weekday: PlannedWeekday,
  locale: string,
  width: 'long' | 'short' | 'narrow' = 'long',
): string {
  return new Intl.DateTimeFormat(locale, {
    weekday: width,
    timeZone: 'UTC',
  }).format(new Date(ISO_WEEK_MONDAY_UTC_MS + (weekday - 1) * DAY_MS));
}
