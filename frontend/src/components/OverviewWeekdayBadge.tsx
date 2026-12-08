import { useRef, useState } from 'react';
import { ApiError, ApiResourceCancelledError } from '../api/client';
import { getLanguageLocale, type Translator } from '../i18n';
import type { OverviewBox, PlannedWeekday } from '../types';
import { formatWeekdayName } from '../utils/weekday';
import OverviewWeekdayPicker from './OverviewWeekdayPicker';
import styles from './OverviewWeekdayBadge.module.css';

export type SaveOverviewWeekday = (
  boxId: number,
  weekday: PlannedWeekday | null,
) => Promise<void>;

export default function OverviewWeekdayBadge({
  box,
  save,
  disabled,
  t,
}: {
  box: OverviewBox;
  save?: SaveOverviewWeekday;
  disabled: boolean;
  t: Translator;
}) {
  const [pending, setPending] = useState<{ day: PlannedWeekday | null } | null>(
    null,
  );
  const [error, setError] = useState<string | null>(null);
  const [saved, setSaved] = useState(false);
  const inFlight = useRef(false);
  if (!save)
    return (
      <small className="overview-zone-label">
        {box.planned_weekday == null
          ? t('plannedWeekdayNone')
          : formatWeekdayName(
              box.planned_weekday,
              getLanguageLocale(t.language),
            )}
      </small>
    );

  async function apply(weekday: PlannedWeekday | null) {
    if (
      !save ||
      disabled ||
      inFlight.current ||
      box.planned_weekday === weekday
    )
      return;
    inFlight.current = true;
    setPending({ day: weekday });
    setError(null);
    setSaved(false);
    try {
      await save(box.id, weekday);
      setSaved(true);
    } catch (requestError) {
      if (!(requestError instanceof ApiResourceCancelledError)) {
        setError(
          requestError instanceof ApiError && requestError.status === 403
            ? t('plannedWeekdayForbidden')
            : t('overviewPlanningSaveError'),
        );
      }
    } finally {
      inFlight.current = false;
      setPending(null);
    }
  }
  return (
    <div className={styles.picker} aria-busy={pending !== null}>
      <OverviewWeekdayPicker
        boxCode={box.global_code}
        weekday={pending ? pending.day : box.planned_weekday}
        disabled={disabled || pending !== null}
        onChange={(day) => void apply(day)}
        t={t}
      />
      <span className="sr-only" role="status">
        {saved && t('overviewPlanningQuickSaved')}
      </span>
      {error && (
        <small className="inline-error" role="alert">
          {error}
        </small>
      )}
    </div>
  );
}
