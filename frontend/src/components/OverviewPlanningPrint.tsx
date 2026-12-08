import { getLanguageLocale, type Translator } from '../i18n';
import type { OverviewBox } from '../types';
import { formatWeekdayName, PLANNED_WEEKDAYS } from '../utils/weekday';
import { overviewWeekStart } from './overviewPlanning';

export default function OverviewPlanningPrint({
  boxes,
  week,
  institution,
  t,
}: {
  boxes: readonly OverviewBox[];
  week: string;
  institution: string;
  t: Translator;
}) {
  const locale = getLanguageLocale(t.language);
  const start = overviewWeekStart(week);
  const end = start && new Date(start);
  if (end) end.setUTCDate(end.getUTCDate() + 6);
  const dates =
    start &&
    end &&
    new Intl.DateTimeFormat(locale, {
      day: 'numeric',
      month: 'long',
      year: 'numeric',
      timeZone: 'UTC',
    }).formatRange(start, end);
  return (
    <section className="overview-print-plan">
      <h1>{t('overviewPlanningPrintTitle')}</h1>
      <p>{institution}</p>
      {dates && <p>{dates}</p>}
      <table>
        <thead>
          <tr>
            {PLANNED_WEEKDAYS.map((day) => (
              <th key={day} scope="col">
                {formatWeekdayName(day, locale)}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {printRows(boxes, locale).map((row) => (
            <tr key={row.find(({ code }) => code)?.code}>
              {row.map(({ day, code }) => (
                <td key={day}>{code}</td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
    </section>
  );
}

function printRows(boxes: readonly OverviewBox[], locale: string) {
  const columns = PLANNED_WEEKDAYS.map((day) =>
    boxes
      .filter((box) => box.planned_weekday === day)
      .map((box) => box.global_code)
      .sort((a, b) => a.localeCompare(b, locale, { numeric: true })),
  );
  return Array.from(
    { length: Math.max(...columns.map((column) => column.length)) },
    (_, index) =>
      columns.map((column, day) => ({ day, code: column[index] ?? '' })),
  );
}
