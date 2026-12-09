import { type Translator, getLanguageLocale } from '../i18n';
import type { OverviewBox, OverviewPlanning } from '../types';
import { formatWeekdayName } from '../utils/weekday';

export type OverviewGrouping = 'weekday' | 'location' | 'species' | 'none';
export type OverviewFocusFilter = keyof OverviewPlanning['counters'] | 'all';

export function matchesOverviewFocus(
  box: OverviewBox,
  filter: OverviewFocusFilter,
) {
  switch (filter) {
    case 'to_record':
      return box.weekly_status === 'due_today';
    case 'done':
      return box.recorded_current_week;
    case 'anomalies':
      return box.missed_weeks.length > 0;
    case 'all':
      return true;
  }
}

export function compareWeeklyRecording(a: OverviewBox, b: OverviewBox) {
  return Number(a.recorded_current_week) - Number(b.recorded_current_week);
}

type OverviewGroup<Entry> = {
  id: string | number;
  heading: string | null;
  order: number;
  entries: Entry[];
};

export function groupOverviewEntries<Entry extends { box: OverviewBox }>(
  entries: Entry[],
  grouping: OverviewGrouping,
  t: Translator,
  {
    referenceDate,
    showUnscheduledHeading = true,
  }: {
    referenceDate?: string;
    showUnscheduledHeading?: boolean;
  } = {},
): OverviewGroup<Entry>[] {
  if (grouping === 'none')
    return [{ id: 'all', heading: null, order: 0, entries }];

  const groups = new Map<string | number, OverviewGroup<Entry>>();
  const locale = getLanguageLocale(t.language);
  // Read the weekday of the server's date without applying the browser's zone.
  const firstDay = referenceDate
    ? new Date(`${referenceDate}T00:00:00Z`).getUTCDay() || 7
    : 1;
  for (const entry of entries) {
    const { planned_weekday, species_name, thermal_zone } = entry.box;
    let id: string | number;
    let heading: string | null;
    let order = 0;
    if (grouping === 'weekday') {
      id = planned_weekday ?? 'unscheduled';
      order =
        planned_weekday == null ? 7 : (planned_weekday - firstDay + 7) % 7;
      heading =
        planned_weekday == null
          ? showUnscheduledHeading
            ? t('overviewNoDay')
            : null
          : formatWeekdayName(planned_weekday, locale);
    } else if (grouping === 'location') {
      id = thermal_zone?.id ?? 'no-location';
      heading = thermal_zone?.name ?? t('noZone');
      order = thermal_zone == null ? 1 : 0;
    } else {
      id = heading = species_name;
    }
    let group = groups.get(id);
    if (!group) {
      group = { id, heading, order, entries: [] };
      groups.set(id, group);
    }
    group.entries.push(entry);
  }
  return [...groups.values()].sort(
    (a, b) =>
      a.order - b.order ||
      (a.heading ?? '').localeCompare(b.heading ?? '', locale),
  );
}
