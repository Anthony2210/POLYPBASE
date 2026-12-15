import { Check, Clock } from 'lucide-react';
import type { Translator } from '../i18n';
import type { OverviewBox, PlannedWeekday } from '../types';
import type { OverviewPlanningWrite } from '../utils/overviewPlanningWrites';
import OverviewWeekdayPicker from './OverviewWeekdayPicker';
import styles from './OverviewWeekdayBadge.module.css';

export type SaveOverviewWeekday = (
  boxId: number,
  weekday: PlannedWeekday | null,
) => void;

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
  const weekday =
    pending?.target === undefined ? box.planned_weekday : pending.target;
  const feedback = pending?.feedback;
  const saved = feedback === 'saved';
  const error =
    feedback === 'forbidden'
      ? t('plannedWeekdayForbidden')
      : feedback === 'error'
        ? t('overviewPlanningSaveError')
        : null;
  const status = pending?.saving
    ? t('saving')
    : saved
      ? t('overviewPlanningQuickSaved')
      : '';
  return (
    <div className={styles.picker}>
      <div className={styles.controls}>
        <OverviewWeekdayPicker
          boxCode={box.global_code}
          weekday={weekday}
          onChange={(day) => {
            if (day !== weekday) save(box.id, day);
          }}
          t={t}
        />
        <span
          className={styles.status}
          role="status"
          title={status || undefined}
        >
          {pending?.saving ? (
            <Clock aria-hidden="true" />
          ) : saved ? (
            <Check aria-hidden="true" />
          ) : null}
          <span className="sr-only">{status}</span>
        </span>
      </div>
      {error && (
        <small className="inline-error" role="alert">
          {error}
        </small>
      )}
    </div>
  );
}
