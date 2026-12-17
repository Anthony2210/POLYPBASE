import { useId, useState } from 'react';
import { ApiError, ApiResourceCancelledError } from '../api/client';
import type { Translator } from '../i18n';
import type { ZoneSalinityMeasurement } from '../types';
import type {
  ManualSalinityPayload,
  ManualSalinityUpdatePayload,
} from '../types/admin';
import { getErrorMessage } from '../utils/errors';
import { SheetDialog } from './LocationSheetDialogs';
import styles from './LocationSheetDialogs.module.css';

export default function LocationSalinityDialog({
  today,
  latest,
  onRecord,
  onCorrect,
  onRefreshCapability,
  onClose,
  t,
}: {
  today: string;
  latest: ZoneSalinityMeasurement | null;
  onRecord: (payload: ManualSalinityPayload) => Promise<unknown>;
  onCorrect: (
    id: number,
    payload: ManualSalinityUpdatePayload,
  ) => Promise<unknown>;
  onRefreshCapability: () => Promise<void>;
  onClose: () => void;
  t: Translator;
}) {
  const [editing, setEditing] = useState<ZoneSalinityMeasurement | null>(null);
  const [date, setDate] = useState(today);
  const [salinity, setSalinity] = useState('');
  const [notes, setNotes] = useState('');
  const [error, setError] = useState<string | null>(null);
  const errorId = useId();
  const canCorrect = latest?.can_edit === true;
  const canSave = !editing || (canCorrect && latest.id === editing.id);

  function selectReading(reading: ZoneSalinityMeasurement | null) {
    setEditing(reading);
    setDate(reading?.measured_on ?? today);
    setSalinity(reading == null ? '' : String(reading.salinity_psu));
    setNotes(reading?.notes ?? '');
    setError(null);
  }

  async function save() {
    const payload = { salinity_psu: salinity.trim(), notes: notes.trim() };
    if (!canSave || !payload.salinity_psu) return;
    setError(null);
    try {
      if (editing) await onCorrect(editing.id, payload);
      else await onRecord({ ...payload, measured_on: date });
      onClose();
    } catch (reason) {
      if (reason instanceof ApiResourceCancelledError) return;
      if (
        reason instanceof ApiError &&
        reason.data &&
        typeof reason.data === 'object' &&
        'code' in reason.data &&
        reason.data.code === 'salinity_edit_window_expired'
      ) {
        try {
          await onRefreshCapability();
          selectReading(null);
          setError(t('zoneSalinityEditExpired'));
        } catch (refreshError) {
          if (!(refreshError instanceof ApiResourceCancelledError))
            setError(getErrorMessage(refreshError));
        }
      } else setError(getErrorMessage(reason));
    }
  }

  return (
    <SheetDialog
      title={t(
        editing ? 'commonEditSalinityMeasurement' : 'zoneSheetRecordSalinity',
      )}
      onClose={onClose}
      t={t}
    >
      {({ initialFocusRef, isBusy, close, submit }) => (
        <form
          className={`fake-form ${styles.form}`}
          onSubmit={(event) => {
            event.preventDefault();
            void submit(save);
          }}
        >
          <div className={styles.measurementFields}>
            <label>
              {t('commonDate')}
              <input
                type="date"
                value={date}
                onChange={(event) => setDate(event.target.value)}
                required
                disabled={isBusy || editing !== null}
              />
            </label>
            <label>
              {t('commonSalinityPsu')}
              <input
                ref={initialFocusRef}
                type="number"
                inputMode="decimal"
                step="0.01"
                value={salinity}
                onChange={(event) => setSalinity(event.target.value)}
                required
                disabled={isBusy}
                aria-invalid={Boolean(error)}
                aria-describedby={error ? errorId : undefined}
              />
            </label>
          </div>
          <label>
            {t('commonComment')}
            <textarea
              rows={3}
              value={notes}
              onChange={(event) => setNotes(event.target.value)}
              disabled={isBusy}
            />
          </label>
          {error && (
            <p className="inline-error" role="alert" id={errorId}>
              {error}
            </p>
          )}
          {editing || canCorrect ? (
            <button
              type="button"
              className={`text-button ${styles.dialogSwitch}`}
              disabled={isBusy}
              onClick={() => selectReading(editing ? null : latest)}
            >
              {t(
                editing
                  ? 'zoneSalinityCreateTitle'
                  : 'commonEditSalinityMeasurement',
              )}
            </button>
          ) : null}
          <footer className={styles.actions}>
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
              disabled={isBusy || !canSave || !salinity.trim()}
            >
              {t(isBusy ? 'saving' : 'manualSalinitySave')}
            </button>
          </footer>
        </form>
      )}
    </SheetDialog>
  );
}
