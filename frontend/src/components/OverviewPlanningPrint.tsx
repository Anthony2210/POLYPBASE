import { useEffect, useState } from 'react';
import { flushSync } from 'react-dom';
import { getLanguageLocale, type Translator } from '../i18n';
import type { OverviewBox } from '../types';
import { formatWeekdayName, PLANNED_WEEKDAYS } from '../utils/weekday';
import { groupOverviewEntries, overviewWeekStart } from './overviewPlanning';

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
  const [printedAt, setPrintedAt] = useState(() => new Date());
  useEffect(() => {
    const updatePrintDate = () => flushSync(() => setPrintedAt(new Date()));
    window.addEventListener('beforeprint', updatePrintDate);
    return () => window.removeEventListener('beforeprint', updatePrintDate);
  }, []);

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
  const compareCode = new Intl.Collator(locale, { numeric: true }).compare;
  const planned = boxes.filter((box) => box.planned_weekday != null);
  const usedDays = new Set(planned.map((box) => box.planned_weekday));
  const days = PLANNED_WEEKDAYS.filter((day) => usedDays.has(day));
  const rows = groupOverviewEntries(
    planned.map((box) => ({ box })),
    'location',
    t,
  );
  return (
    <section className="overview-print-plan">
      <header>
        <h1>{t('overviewPlanningPrintTitle')}</h1>
        <p>
          <span>{institution}</span>
          {dates && <span>{dates}</span>}
        </p>
      </header>
      {days.length > 0 && (
        <table>
          <thead>
            <tr>
              <td />
              {days.map((day) => (
                <th key={day} scope="col">
                  {formatWeekdayName(day, locale)}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {rows.map(({ id, heading, entries }) => (
              <tr key={id}>
                <th scope="row">{heading}</th>
                {days.map((day) => {
                  const codes = entries
                    .filter(({ box }) => box.planned_weekday === day)
                    .map(({ box }) => box.global_code)
                    .sort(compareCode);
                  return (
                    <td key={day}>
                      {codes.length > 0 && (
                        <ul>
                          {codes.map((code) => (
                            <li key={code}>{code}</li>
                          ))}
                        </ul>
                      )}
                    </td>
                  );
                })}
              </tr>
            ))}
          </tbody>
          <tfoot aria-hidden="true">
            <tr>
              <td colSpan={days.length + 1} />
            </tr>
          </tfoot>
        </table>
      )}
      <footer>
        {t('overviewPlanningPrintedOn').replace(
          '{date}',
          new Intl.DateTimeFormat(locale, { dateStyle: 'medium' }).format(
            printedAt,
          ),
        )}
      </footer>
    </section>
  );
}
