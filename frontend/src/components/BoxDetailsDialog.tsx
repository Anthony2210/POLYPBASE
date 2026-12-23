import { useId, useRef, useState } from 'react';
import { ApiResourceCancelledError } from '../api/client';
import type { TranslationKey, Translator } from '../i18n';
import type { BoxDetail } from '../types';
import { todayLocalIsoDate } from '../utils/boxCreationRecovery';
import {
  type BoxDetailsField,
  type BoxDetailsPayload,
  type BoxDetailsRefusal,
  type BoxDetailsValues,
  buildBoxDetailsPayload,
  parseBoxDetailsRefusal,
} from '../utils/boxDetailsEdit';
import { formatDisplayDate } from '../utils/dateFormat';
import styles from './BoxDetailsDialog.module.css';
import { SheetDialog } from './LocationSheetDialogs';
import sheetStyles from './LocationSheetDialogs.module.css';

type Conflict = Extract<BoxDetailsRefusal, { kind: 'conflict' }>;

/**
 * Admin edit of the box note and tracking start date. Only changed fields are
 * sent, each with the value the dialog started from; Django decides.
 */
export default function BoxDetailsDialog({
  box,
  onSave,
  onRefresh,
  onClose,
  t,
}: {
  box: BoxDetail;
  onSave: (payload: BoxDetailsPayload) => Promise<void>;
  /** Reload the box after a conflict so the page shows the current values. */
  onRefresh: () => void;
  onClose: () => void;
  t: Translator;
}) {
  const [baseline, setBaseline] = useState<BoxDetailsValues>(() => ({
    notes: box.notes ?? '',
    entered_on: box.entered_on ?? null,
  }));
  const [notes, setNotes] = useState(baseline.notes);
  const [enteredOn, setEnteredOn] = useState(baseline.entered_on ?? '');
  const [refusal, setRefusal] = useState<BoxDetailsRefusal | null>(null);
  const [conflict, setConflict] = useState<Conflict | null>(null);
  const [isClearShown, setIsClearShown] = useState(false);
  const dateRef = useRef<HTMLInputElement>(null);
  const id = useId();
  const ids = {
    notes: `${id}-notes`,
    notesMessage: `${id}-notes-message`,
    date: `${id}-date`,
    dateHint: `${id}-date-hint`,
    dateMessage: `${id}-date-message`,
    general: `${id}-general`,
  };

  const canEditDate = box.can_edit_entered_on === true;
  const isDateCleared = baseline.entered_on !== null && enteredOn === '';
  const payload = buildBoxDetailsPayload(baseline, {
    notes,
    entered_on: canEditDate ? enteredOn : (baseline.entered_on ?? ''),
  });

  const withDate = (key: TranslationKey, date?: string) =>
    t(key).replace('{date}', date ? formatDisplayDate(date) : t('noDate'));

  function fieldMessage(field: BoxDetailsField) {
    if (field === 'entered_on' && isClearShown && isDateCleared)
      return t('boxInfoTrackingStartRequired');
    if (refusal?.kind !== 'field' || refusal.field !== field) return null;
    if (refusal.key === 'boxInfoTrackingStartSetByTransplant' && !refusal.date)
      return t('boxInfoTrackingStartSetByTransplantNoDate');
    return withDate(refusal.key, refusal.date);
  }

  function currentValue(field: BoxDetailsField) {
    if (!conflict?.fields.includes(field)) return null;
    const value =
      field === 'notes'
        ? conflict.current.notes || t('boxInfoNoNote')
        : conflict.current.entered_on
          ? formatDisplayDate(conflict.current.entered_on)
          : t('noDate');
    return t('boxInfoCurrentValue').replace('{value}', value);
  }

  function clearFieldRefusal(field: BoxDetailsField) {
    setRefusal((current) =>
      current?.kind === 'field' && current.field === field ? null : current,
    );
  }

  const transplantOn =
    box.entered_on ?? box.incoming_subcultures?.[0]?.effective_date ?? null;
  const dateHint = !canEditDate
    ? transplantOn
      ? withDate('boxInfoTrackingStartSetByTransplant', transplantOn)
      : t('boxInfoTrackingStartSetByTransplantNoDate')
    : baseline.entered_on === null
      ? box.first_measurement_on
        ? withDate('boxInfoTrackingStartUnknown', box.first_measurement_on)
        : t('boxInfoTrackingStartUnknownNoRecord')
      : null;

  const notesMessage = fieldMessage('notes');
  const notesCurrent = currentValue('notes');
  const dateMessage = fieldMessage('entered_on');
  const dateCurrent = currentValue('entered_on');
  const describedBy = (...values: (string | false | null)[]) =>
    values.filter(Boolean).join(' ') || undefined;

  return (
    <SheetDialog<HTMLTextAreaElement>
      title={t('boxInfoEditAction')}
      onClose={onClose}
      t={t}
    >
      {({ initialFocusRef, isBusy, close, submit }) => (
        <form
          className={`fake-form ${sheetStyles.form}`}
          noValidate
          onSubmit={(event) => {
            event.preventDefault();
            if (isDateCleared) {
              setIsClearShown(true);
              dateRef.current?.focus();
              return;
            }
            const request = payload;
            if (!request) return;
            void submit(async () => {
              setRefusal(null);
              try {
                await onSave(request);
                onClose();
              } catch (reason) {
                if (reason instanceof ApiResourceCancelledError) return;
                const next = parseBoxDetailsRefusal(reason);
                if (next.kind === 'conflict') {
                  // Keep what the user typed; untouched fields follow Django.
                  if (notes === baseline.notes) setNotes(next.current.notes);
                  if (enteredOn === (baseline.entered_on ?? ''))
                    setEnteredOn(next.current.entered_on ?? '');
                  setBaseline(next.current);
                  setConflict(next);
                  onRefresh();
                }
                setRefusal(next);
              }
            });
          }}
        >
          <label className={styles.field} htmlFor={ids.notes}>
            {t('auditMetaNote')}
            <textarea
              ref={initialFocusRef}
              id={ids.notes}
              rows={4}
              value={notes}
              disabled={isBusy}
              aria-invalid={Boolean(notesMessage)}
              aria-describedby={describedBy(
                (notesMessage || notesCurrent) && ids.notesMessage,
              )}
              onChange={(event) => {
                setNotes(event.target.value);
                clearFieldRefusal('notes');
              }}
            />
          </label>
          {notesMessage || notesCurrent ? (
            <div id={ids.notesMessage} className={styles.messages}>
              {notesCurrent ? (
                <small className={styles.hint}>{notesCurrent}</small>
              ) : null}
              {notesMessage ? (
                <p className="inline-error" role="alert">
                  {notesMessage}
                </p>
              ) : null}
            </div>
          ) : null}

          <label className={styles.field} htmlFor={ids.date}>
            {t('boxHeaderTrackingStart')}
            <input
              ref={dateRef}
              id={ids.date}
              type="date"
              value={enteredOn}
              max={todayLocalIsoDate()}
              disabled={isBusy || !canEditDate}
              aria-invalid={Boolean(dateMessage)}
              aria-describedby={describedBy(
                dateHint && ids.dateHint,
                (dateMessage || dateCurrent) && ids.dateMessage,
              )}
              onChange={(event) => {
                setEnteredOn(event.target.value);
                setIsClearShown(false);
                clearFieldRefusal('entered_on');
              }}
            />
          </label>
          {dateHint ? (
            <small id={ids.dateHint} className={styles.hint}>
              {dateHint}
            </small>
          ) : null}
          {dateMessage || dateCurrent ? (
            <div id={ids.dateMessage} className={styles.messages}>
              {dateCurrent ? (
                <small className={styles.hint}>{dateCurrent}</small>
              ) : null}
              {dateMessage ? (
                <p className="inline-error" role="alert">
                  {dateMessage}
                </p>
              ) : null}
            </div>
          ) : null}

          {refusal?.kind === 'general' || refusal?.kind === 'conflict' ? (
            <p id={ids.general} className="inline-error" role="alert">
              {t(refusal.kind === 'conflict' ? 'boxInfoConflict' : refusal.key)}
            </p>
          ) : null}

          <footer className={sheetStyles.actions}>
            <button
              type="button"
              className="secondary-button"
              disabled={isBusy}
              onClick={close}
            >
              {t('cancel')}
            </button>
            <button
              type="submit"
              className="primary-button"
              disabled={isBusy || (!payload && !isDateCleared)}
            >
              {t(isBusy ? 'saving' : 'commonSave')}
            </button>
          </footer>
        </form>
      )}
    </SheetDialog>
  );
}
