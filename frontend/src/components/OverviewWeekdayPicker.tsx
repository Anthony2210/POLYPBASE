import { getLanguageLocale, type Translator } from '../i18n';
import type { PlannedWeekday } from '../types';
import { formatWeekdayName, PLANNED_WEEKDAYS } from '../utils/weekday';
import SegmentedControl from './SegmentedControl';

const NO_DAY = 'none';
const optionsByTranslator = new WeakMap<
  Translator,
  ReturnType<typeof weekdayOptions>
>();

function weekdayOptions(t: Translator) {
  const locale = getLanguageLocale(t.language);
  return [
    ...PLANNED_WEEKDAYS.map((day) => ({
      value: String(day),
      label: formatWeekdayName(day, locale, 'narrow'),
      ariaLabel: formatWeekdayName(day, locale),
    })),
    {
      value: NO_DAY,
      label: t('plannedWeekdayValueNone'),
      ariaLabel: t('noPlannedWeekday'),
    },
  ];
}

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
  // Every row uses the same translated labels. Avoid rebuilding Intl formatters
  // for every picker when one row changes.
  let options = optionsByTranslator.get(t);
  if (!options) {
    options = weekdayOptions(t);
    optionsByTranslator.set(t, options);
  }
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
