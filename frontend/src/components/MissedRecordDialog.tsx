import { X } from 'lucide-react';
import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { useDialogFocusTrap } from '../hooks/useDialogFocusTrap';
import type { TranslationKey, Translator } from '../i18n';
import type { BiologicalMeasurement, BoxDetail } from '../types';
import type { MeasurementPayloadValues } from '../utils/boxMeasurement';
import { isCalendarDay } from '../utils/boxMovementCorrection';
import { formatDisplayDate } from '../utils/dateFormat';
import {
  addDays,
  defaultRecordDay,
  isoWeekStart,
  isUnknownWriteResult,
  neighbourRecords,
  parseCount,
  recordRefusal,
  recordInWeek,
  type RecordField,
} from '../utils/missedEntries';
import Checkbox from './Checkbox';
import MeasurementSaveButton from './MeasurementSaveButton';
import styles from './MissedEntryDialog.module.css';
import ModalPortal from './ModalPortal';

export type MissedRecordDialogProps = {
  box: BoxDetail;
  /** The Mondays the user may fill here: one gap, or every week offered. */
  weeks: readonly string[];
  /** The server's institution day: no record after it. */
  referenceDate: string;
  isDesktop: boolean;
  /** The signed-in user's e-mail: a record by someone else is not this save. */
  authorEmail: string | null;
  onCreate: (
    boxId: number,
    payload: MeasurementPayloadValues,
  ) => Promise<BiologicalMeasurement>;
  /** Reads the box again after an answer that did not arrive. */
  onRefresh: (boxId: number) => Promise<BoxDetail>;
  isOperationCurrent: () => boolean;
  onSaved: () => void;
  onClose: () => void;
  t: Translator;
};

type Errors = Partial<Record<RecordField, TranslationKey>>;

const missing = '—';

function displayCount(value: number | null, estimated: boolean | null) {
  return value == null ? missing : `${value}${estimated === true ? '*' : ''}`;
}

/**
 * Adds a record forgotten in a past week. The date stays within the weeks the
 * server offered; the server checks every rule again on save and its refusal
 * shows at the field it concerns. A save is never sent twice: an answer that
 * does not arrive reads the box again and keeps what was typed.
 */
export default function MissedRecordDialog({
  box,
  weeks,
  referenceDate,
  isDesktop,
  authorEmail,
  onCreate,
  onRefresh,
  isOperationCurrent,
  onSaved,
  onClose,
  t,
}: MissedRecordDialogProps) {
  const [day, setDay] = useState(() =>
    defaultRecordDay(weeks, box.planned_weekday, referenceDate),
  );
  const [polyps, setPolyps] = useState('');
  const [ephyrae, setEphyrae] = useState('');
  const [polypsEstimated, setPolypsEstimated] = useState(false);
  const [ephyraeEstimated, setEphyraeEstimated] = useState(false);
  const [salinity, setSalinity] = useState('');
  const [notes, setNotes] = useState('');
  const [errors, setErrors] = useState<Errors>({});
  const [pending, setPending] = useState(false);
  const [readFailed, setReadFailed] = useState(false);
  // The values of a save whose answer was lost and whose result no read has
  // settled yet. Editing the form keeps them: only a successful read clears
  // them, and Save stays off until then.
  const unknown = useRef<MeasurementPayloadValues | null>(null);
  const busy = useRef(false);
  const mounted = useRef(false);
  const dateRef = useRef<HTMLInputElement>(null);
  const polypsRef = useRef<HTMLInputElement>(null);
  // A filled date never takes the first focus: the browser would select its
  // day as if it were wrong. Polyps is the first field left to fill.
  const [initialFocusRef] = useState(() => (day ? polypsRef : dateRef));
  const { dialogRef } = useDialogFocusTrap<HTMLElement>({
    isOpen: true,
    onClose: () => close(),
    initialFocusRef,
  });
  // A refused date takes the focus, once the form is enabled again.
  const [dateRefusals, setDateRefusals] = useState(0);
  useEffect(() => {
    if (dateRefusals) dateRef.current?.focus();
  }, [dateRefusals]);
  function refuse(found: Errors) {
    setErrors(found);
    if (found.date) setDateRefusals((count) => count + 1);
  }

  useLayoutEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  const sorted = [...weeks].sort();
  const firstWeek = sorted[0] ?? '';
  const lastWeek = sorted[sorted.length - 1] ?? '';
  const lastDay = lastWeek ? addDays(lastWeek, 6) : '';
  const max = lastDay && lastDay > referenceDate ? referenceDate : lastDay;
  const min =
    box.entered_on && box.entered_on > firstWeek ? box.entered_on : firstWeek;
  const dayValid = isCalendarDay(day);
  const { newer, older } = neighbourRecords(
    box.biological_measurements,
    dayValid ? day : '',
  );
  const id = `missed-record-${box.organization.id}-${box.id}`;

  function close() {
    if (busy.current) return;
    onClose();
  }

  const current = () => mounted.current && isOperationCurrent();

  /** Checks the form as Save would send it; null when a field is wrong. */
  function payload(): MeasurementPayloadValues | null {
    const found: Errors = {};
    if (!dayValid) found.date = 'speciesStrainEditInvalidDate';
    else if (!weeks.includes(isoWeekStart(day)) || day < min || day > max)
      found.date = 'missedRecordWeekUnavailable';
    // An empty count stays empty: it is never sent as 0.
    const polypCount = parseCount(polyps);
    const ephyraeCount = parseCount(ephyrae);
    if (!polyps.trim()) found.polyps = 'measurementCountsRequired';
    else if (polypCount == null) found.polyps = 'measurementCountsInvalid';
    if (!ephyrae.trim()) found.ephyrae = 'measurementCountsRequired';
    else if (ephyraeCount == null) found.ephyrae = 'measurementCountsInvalid';
    const salinityText = salinity.trim();
    if (
      salinityText &&
      (!Number.isFinite(Number(salinityText)) || Number(salinityText) < 0)
    )
      found.salinity = 'missedRecordSalinityInvalid';
    refuse(found);
    if (Object.keys(found).length || polypCount == null || ephyraeCount == null)
      return null;
    return {
      measured_on: day,
      polyp_count: polypCount,
      ephyrae_count: ephyraeCount,
      polyp_count_estimated: polypsEstimated,
      ephyrae_count_estimated: ephyraeEstimated,
      salinity_psu: salinityText || null,
      notes: notes.trim(),
    };
  }

  /**
   * Reads the box after a lost answer and says whether the record sent is
   * there; null when the box could not be read, which keeps the result
   * unknown.
   */
  async function reread(sent: MeasurementPayloadValues) {
    try {
      const detail = await onRefresh(box.id);
      if (!current()) return null;
      unknown.current = null;
      setReadFailed(false);
      return recordInWeek(detail, sent, authorEmail);
    } catch {
      if (current()) {
        unknown.current = sent;
        setReadFailed(true);
      }
      return null;
    }
  }

  /** Saved when the read shows the record sent; otherwise says why not. */
  function settle(found: 'sent' | 'other' | 'absent' | null) {
    if (found === 'sent') return true;
    setErrors({
      form:
        found === null
          ? 'missedEntryReadFailed'
          : found === 'other'
            ? 'measurementWeekConflict'
            : 'missedEntryLostAnswer',
    });
    return false;
  }

  async function save(): Promise<boolean> {
    if (busy.current || unknown.current || !isOperationCurrent()) return false;
    const sent = payload();
    if (!sent) return false;
    busy.current = true;
    setPending(true);
    setReadFailed(false);
    let saved = false;
    try {
      await onCreate(box.id, sent);
      saved = true;
    } catch (failure: unknown) {
      if (!current()) return false;
      if (isUnknownWriteResult(failure)) {
        // The record may have been written: the box says whether it was.
        const found = await reread(sent);
        if (!current()) return false;
        saved = settle(found);
      } else {
        const refusal = recordRefusal(failure);
        refuse({ [refusal.field]: refusal.key });
      }
    }
    if (!current()) return false;
    busy.current = false;
    setPending(false);
    if (saved) onSaved();
    return saved;
  }

  async function retryRead() {
    const sent = unknown.current;
    if (busy.current || !sent) return;
    busy.current = true;
    setPending(true);
    const found = await reread(sent);
    if (!current()) return;
    const saved = settle(found);
    busy.current = false;
    setPending(false);
    if (saved) onSaved();
  }

  const error = (field: RecordField) =>
    errors[field] ? (
      <p id={`${id}-${field}-error`} className="inline-error">
        {t(errors[field])}
      </p>
    ) : null;
  // One sentence when both counts have the same problem.
  const sameCountError = Boolean(
    errors.polyps && errors.polyps === errors.ephyrae,
  );
  const described = (field: RecordField) =>
    errors[field]
      ? `${id}-${field === 'ephyrae' && sameCountError ? 'polyps' : field}-error`
      : undefined;
  const edit = (field: RecordField, update: () => void) => {
    update();
    setErrors((current) =>
      current[field] ? { ...current, [field]: undefined } : current,
    );
  };
  const neighbour = (record: BiologicalMeasurement | null) =>
    record ? (
      <div className={styles.neighbour}>
        <span className={styles.neighbourDate}>
          {formatDisplayDate(record.measured_on)}
        </span>
        <span className={styles.polyps}>
          {displayCount(record.polyp_count, record.polyp_count_estimated)}
        </span>
        <span className={styles.ephyrae}>
          {displayCount(record.ephyrae_count, record.ephyrae_count_estimated)}
        </span>
      </div>
    ) : null;
  const saveBlocked = readFailed;

  return (
    <ModalPortal>
      {/* biome-ignore lint/a11y/noStaticElementInteractions: The backdrop is a presentation layer that closes the dialog on pointer down. */}
      <div
        className="modal-backdrop box-dialog-backdrop"
        role="presentation"
        onMouseDown={close}
      >
        <section
          ref={dialogRef}
          tabIndex={-1}
          aria-busy={pending}
          className={`box-dialog ${styles.dialog}`}
          role="dialog"
          aria-modal="true"
          aria-labelledby={`${id}-title`}
          onMouseDown={(event) => event.stopPropagation()}
        >
          <header className="box-dialog-heading">
            <div>
              <h2 id={`${id}-title`}>{t('missedRecordTitle')}</h2>
              <p className={styles.code}>{box.local_code}</p>
            </div>
            <button
              className="icon-button box-dialog-close"
              type="button"
              aria-label={t('close')}
              title={t('close')}
              disabled={pending}
              onClick={close}
            >
              <X aria-hidden="true" size={19} />
            </button>
          </header>
          <form
            className="box-dialog-form"
            noValidate
            onSubmit={(event) => {
              event.preventDefault();
              if (isDesktop) void save();
            }}
          >
            <div className="box-dialog-body">
              <fieldset className={styles.fields} disabled={pending}>
                {/* The record to fill sits between its two neighbours. */}
                <div className={styles.entry}>
                  <label className={styles.label} htmlFor={`${id}-date`}>
                    {t('commonDate')}
                  </label>
                  <label className={styles.label} htmlFor={`${id}-polyps`}>
                    {t('polypCountLabel')}
                  </label>
                  <label className={styles.label} htmlFor={`${id}-ephyrae`}>
                    {t('ephyraeCountLabel')}
                  </label>
                  {neighbour(newer)}
                  <input
                    id={`${id}-date`}
                    ref={dateRef}
                    type="date"
                    required
                    value={day}
                    min={min || undefined}
                    max={max || undefined}
                    aria-invalid={Boolean(errors.date) || undefined}
                    aria-describedby={described('date')}
                    onChange={(event) =>
                      edit('date', () => setDay(event.target.value))
                    }
                  />
                  <input
                    id={`${id}-polyps`}
                    ref={polypsRef}
                    type="number"
                    inputMode="numeric"
                    min="0"
                    step="1"
                    required
                    value={polyps}
                    aria-invalid={Boolean(errors.polyps) || undefined}
                    aria-describedby={described('polyps')}
                    onChange={(event) =>
                      edit('polyps', () => {
                        setPolyps(event.target.value);
                        if (!event.target.value.trim())
                          setPolypsEstimated(false);
                      })
                    }
                  />
                  <input
                    id={`${id}-ephyrae`}
                    type="number"
                    inputMode="numeric"
                    min="0"
                    step="1"
                    required
                    value={ephyrae}
                    aria-invalid={Boolean(errors.ephyrae) || undefined}
                    aria-describedby={described('ephyrae')}
                    onChange={(event) =>
                      edit('ephyrae', () => {
                        setEphyrae(event.target.value);
                        if (!event.target.value.trim())
                          setEphyraeEstimated(false);
                      })
                    }
                  />
                  {error('date')}
                  {error('polyps')}
                  {sameCountError ? null : error('ephyrae')}
                  {neighbour(older)}
                </div>
                <div className={styles.pair}>
                  <div className={styles.field}>
                    <label className={styles.label} htmlFor={`${id}-salinity`}>
                      {t('commonSalinityPsu')}
                    </label>
                    <input
                      id={`${id}-salinity`}
                      type="number"
                      inputMode="decimal"
                      min="0"
                      step="0.01"
                      value={salinity}
                      aria-invalid={Boolean(errors.salinity) || undefined}
                      aria-describedby={described('salinity')}
                      onChange={(event) =>
                        edit('salinity', () => setSalinity(event.target.value))
                      }
                    />
                    {error('salinity')}
                  </div>
                  <fieldset className={styles.estimates}>
                    <legend>{t('measurementEstimation')}</legend>
                    <div>
                      <Checkbox
                        label={t('polypCountLabel')}
                        aria-label={`${t('measurementEstimation')}: ${t('polypCountLabel')}`}
                        checked={polypsEstimated}
                        disabled={!polyps.trim()}
                        onChange={setPolypsEstimated}
                      />
                      <Checkbox
                        label={t('ephyraeCountLabel')}
                        aria-label={`${t('measurementEstimation')}: ${t('ephyraeCountLabel')}`}
                        checked={ephyraeEstimated}
                        disabled={!ephyrae.trim()}
                        onChange={setEphyraeEstimated}
                      />
                    </div>
                  </fieldset>
                </div>
                <label htmlFor={`${id}-notes`}>
                  {t('observation')}
                  <textarea
                    id={`${id}-notes`}
                    rows={2}
                    value={notes}
                    onChange={(event) => setNotes(event.target.value)}
                  />
                </label>
              </fieldset>
            </div>
            <footer className={`box-dialog-actions ${styles.footer}`}>
              {errors.form || pending ? (
                <div className={styles.message}>
                  {errors.form ? (
                    <p className="inline-error" role="alert">
                      {t(errors.form)}
                    </p>
                  ) : (
                    <p role="status">{t('saving')}</p>
                  )}
                  {readFailed && !pending ? (
                    <button
                      type="button"
                      className="secondary-button"
                      onClick={() => void retryRead()}
                    >
                      {t('reloadAction')}
                    </button>
                  ) : null}
                </div>
              ) : null}
              <div className={styles.buttons}>
                <button
                  type="button"
                  className="secondary-button"
                  disabled={pending}
                  onClick={close}
                >
                  {t('cancel')}
                </button>
                {/* A desktop saves like every box dialog; tablets and phones keep hold-to-save. */}
                {isDesktop ? (
                  <button
                    className="primary-button"
                    type="submit"
                    disabled={saveBlocked || pending}
                  >
                    {pending ? t('saving') : t('commonSave')}
                  </button>
                ) : (
                  <MeasurementSaveButton
                    isDesktop={false}
                    isDisabled={saveBlocked}
                    isSaving={pending}
                    labels={{
                      hold: t('holdToSave'),
                      save: t('commonSave'),
                      saving: t('saving'),
                    }}
                    onSave={save}
                  />
                )}
              </div>
            </footer>
          </form>
        </section>
      </div>
    </ModalPortal>
  );
}
