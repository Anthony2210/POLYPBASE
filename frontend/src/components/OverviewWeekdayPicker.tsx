import { getLanguageLocale, type Translator } from '../i18n';
import type { PlannedWeekday } from '../types';
import { formatWeekdayName, PLANNED_WEEKDAYS } from '../utils/weekday';
import SegmentedControl from './SegmentedControl';

const NO_DAY = 'none';

export default function OverviewWeekdayPicker({
  boxCode,
  weekday,
  disabled,
  onChange,
  t,
}: {
  boxCode: string;
  weekday: PlannedWeekday | null;
  disabled?: boolean;
  onChange: (day: PlannedWeekday | null) => void;
  t: Translator;
}) {
  const locale = getLanguageLocale(t.language);
  const options = [
    ...PLANNED_WEEKDAYS.map((day) => ({
      value: String(day),
      label: formatWeekdayName(day, locale, 'narrow'),
      ariaLabel: formatWeekdayName(day, locale),
    })),
    {
      value: NO_DAY,
      label: t('plannedWeekdayValueNone'),
      ariaLabel: t('plannedWeekdayNone'),
    },
  ];
  return (
    <SegmentedControl
      compact
      manual
      inline
      disabled={disabled}
      label={t('overviewPlanningBoxDay').replace('{box}', boxCode)}
      value={weekday == null ? NO_DAY : String(weekday)}
      options={options}
      onChange={(value) => {
        const day = PLANNED_WEEKDAYS.find(
          (weekday) => String(weekday) === value,
        );
        if (value === NO_DAY || day !== undefined) onChange(day ?? null);
      }}
    />
  );
}
