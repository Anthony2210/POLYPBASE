import { useId, useRef, useState } from 'react';

import { ApiError, ApiResourceCancelledError } from '../api/client';
import type { Translator } from '../i18n';
import type { PlannedWeekday } from '../types';
import { formatWeekdayName, PLANNED_WEEKDAYS } from '../utils/weekday';
import styles from './PlannedWeekdaySelect.module.css';

type SaveState =
  | { kind: 'idle' | 'saved' }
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

  async function save(option: string) {
    if (saving.current || option === committedOption) return;
    saving.current = true;
    setState({ kind: 'saving', option });
    try {
      await onSave(option === '' ? null : (Number(option) as PlannedWeekday));
      setState({ kind: 'saved' });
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
      <select
        id={id}
        className={`${styles.select} box-planned-weekday-select`}
        name="planned_weekday"
        value={isSaving ? state.option : committedOption}
        disabled={isSaving}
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
      <span
        id={feedbackId}
        className={styles.feedback}
        data-state={state.kind}
        role="status"
      >
        {isSaving
          ? t('saving')
          : state.kind === 'saved'
            ? t('plannedWeekdaySaved')
            : state.kind === 'error'
              ? t(state.key)
              : null}
      </span>
    </>
  );
}
