import { useId, useRef, useState } from 'react';

import { ApiError, ApiResourceCancelledError } from '../api/client';
import type { Translator } from '../i18n';
import type { PlannedWeekday } from '../types';
import { formatWeekdayName, PLANNED_WEEKDAYS } from '../utils/weekday';
import PolypbaseIcon from './PolypbaseIcon';
import styles from './PlannedWeekdaySelect.module.css';

type SaveState =
  | { kind: 'idle' }
  | { kind: 'saving'; option: string }
  | {
      kind: 'error';
      key: 'plannedWeekdayForbidden' | 'plannedWeekdaySaveError';
    };

type Props = {
  id: string;
  value: PlannedWeekday | null;
  locale: string;
  onSave: (weekday: PlannedWeekday | null) => Promise<void>;
  t: Translator;
};

export default function PlannedWeekdaySelect({
  id,
  value,
  locale,
  onSave,
  t,
}: Props) {
  const feedbackId = useId();
  const saving = useRef(false);
  const [state, setState] = useState<SaveState>({ kind: 'idle' });
  const committedOption = value == null ? '' : String(value);
  const isSaving = state.kind === 'saving';
  const selectedOption = isSaving ? state.option : committedOption;
  const selectedDay = PLANNED_WEEKDAYS.find(
    (weekday) => String(weekday) === selectedOption,
  );
  const selectedLabel =
    selectedDay == null
      ? t('plannedWeekdayValueNone')
      : formatWeekdayName(selectedDay, locale);

  async function save(option: string) {
    if (saving.current || option === committedOption) return;
    saving.current = true;
    setState({ kind: 'saving', option });
    try {
      await onSave(option === '' ? null : (Number(option) as PlannedWeekday));
      setState({ kind: 'idle' });
    } catch (error) {
      if (error instanceof ApiResourceCancelledError) {
        setState({ kind: 'idle' });
      } else {
        setState({
          kind: 'error',
          key:
            error instanceof ApiError && error.status === 403
              ? 'plannedWeekdayForbidden'
              : 'plannedWeekdaySaveError',
        });
      }
    } finally {
      saving.current = false;
    }
  }

  return (
    <>
      <span className={styles.control}>
        <span
          className={`${styles.display} box-planned-weekday-value`}
          aria-hidden="true"
        >
          <span className={styles.day}>{selectedLabel}</span>
          <PolypbaseIcon name="chevron-down" size={14} />
        </span>
        <select
          id={id}
          className={`${styles.select} box-planned-weekday-select`}
          name="planned_weekday"
          value={selectedOption}
          disabled={isSaving}
          aria-busy={isSaving}
          aria-describedby={feedbackId}
          onChange={(event) => void save(event.currentTarget.value)}
        >
          <option value="">{t('plannedWeekdayValueNone')}</option>
          {PLANNED_WEEKDAYS.map((weekday) => (
            <option key={weekday} value={weekday}>
              {formatWeekdayName(weekday, locale)}
            </option>
          ))}
        </select>
      </span>
      <span
        id={feedbackId}
        className={styles.feedback}
        data-state={state.kind}
        role="status"
      >
        {state.kind === 'error' ? t(state.key) : null}
      </span>
    </>
  );
}
