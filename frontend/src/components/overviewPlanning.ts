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

export function overviewAnomalyLine(weeks: readonly string[], t: Translator) {
  if (!weeks.length) return null;
  const locale = getLanguageLocale(t.language);
  const dates = new Intl.DateTimeFormat(locale, {
    day: 'numeric',
    month: 'short',
    timeZone: 'UTC',
  });
  const labels = weeks.flatMap((week) => {
    const match = /^(\d{4})-W(0[1-9]|[1-4]\d|5[0-3])$/.exec(week);
    if (!match) return [];
    // January 4 is always in the first ISO week. Work in UTC so Mondays
    // don't shift when displayed in a browser west of the server.
    const monday = new Date(`${match[1]}-01-04T00:00:00Z`);
    monday.setUTCDate(
      4 - ((monday.getUTCDay() + 6) % 7) + (Number(match[2]) - 1) * 7,
    );
    return dates.format(monday);
  });
  if (!labels.length) return null;
  return t(
    labels.length === 1 ? 'overviewAnomalyWeek' : 'overviewAnomalyWeeks',
  ).replace('{dates}', new Intl.ListFormat(locale).format(labels));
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
): OverviewGroup<Entry>[] {
  if (grouping === 'none')
    return [{ id: 'all', heading: null, order: 0, entries }];

  const groups = new Map<string | number, OverviewGroup<Entry>>();
  const locale = getLanguageLocale(t.language);
  for (const entry of entries) {
    const { planned_weekday, species_name, thermal_zone } = entry.box;
    let id: string | number;
    let heading: string;
    let order = 0;
    if (grouping === 'weekday') {
      id = order = planned_weekday ?? 8;
      heading =
        planned_weekday == null
          ? t('overviewNoDay')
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
