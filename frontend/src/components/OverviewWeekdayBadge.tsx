import { useRef, useState } from 'react';
import { ApiError, ApiResourceCancelledError } from '../api/client';
import type { Translator } from '../i18n';
import type { OverviewBox, PlannedWeekday } from '../types';
import type { OverviewPlanningWrite } from '../utils/overviewPlanningWrites';

import OverviewWeekdayPicker from './OverviewWeekdayPicker';
import styles from './OverviewWeekdayBadge.module.css';

export type SaveOverviewWeekday = (
  boxId: number,
  weekday: PlannedWeekday | null,
) => Promise<void>;

export default function OverviewWeekdayBadge({
  box,
  save,
  pending,
  t,
}: {
  box: OverviewBox;
  save: SaveOverviewWeekday;
  pending?: OverviewPlanningWrite;
  t: Translator;
}) {
  const [error, setError] = useState<string | null>(null);
  const [saved, setSaved] = useState(false);
  const inFlight = useRef(false);
  const weekday = pending ? pending.target : box.planned_weekday;

  async function apply(next: PlannedWeekday | null) {
    if (pending?.saving || inFlight.current || weekday === next) return;
    inFlight.current = true;
    setError(null);
    setSaved(false);
    try {
      await save(box.id, next);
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
    }
  }
  return (
    <div className={styles.picker} aria-busy={pending?.saving ?? false}>
      <OverviewWeekdayPicker
        boxCode={box.global_code}
        weekday={weekday}
        disabled={pending?.saving ?? false}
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
