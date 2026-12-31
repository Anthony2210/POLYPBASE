import { X } from 'lucide-react';
import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { useDialogFocusTrap } from '../hooks/useDialogFocusTrap';
import type { TranslationKey, Translator } from '../i18n';
import type {
  BoxDetail,
  BoxMovementCorrectionPayload,
  BoxMovementInsertionPayload,
  ThermalZone,
} from '../types';
import {
  isCalendarDay,
  movementCorrectionError,
  movementCorrectionErrorCode,
} from '../utils/boxMovementCorrection';
import { formatDisplayDate } from '../utils/dateFormat';
import {
  errorCode,
  hasMovementOn,
  insertionTimelines,
  isUnknownWriteResult,
  movementIsOn,
  movementRefusal,
  parisToday,
  sameDestinationAsNext,
  type MovementField,
  type MovementRefusal,
  type NextMovementOffer,
} from '../utils/missedEntries';
import styles from './MissedEntryDialog.module.css';
import ModalPortal from './ModalPortal';
import StatusTimeline from './StatusTimeline';

export type MissedMovementDialogProps = {
  box: BoxDetail;
  zones: ThermalZone[];
  onInsert: (
    boxId: number,
    payload: BoxMovementInsertionPayload,
  ) => Promise<BoxDetail>;
  onCorrect: (
    boxId: number,
    movementId: number,
    payload: BoxMovementCorrectionPayload,
  ) => Promise<void>;
  /** Reads the box and the locations again. */
  onRefresh: (boxId: number) => Promise<BoxDetail>;
  isOperationCurrent: () => boolean;
  onSaved: (outcome: 'inserted' | 'advanced') => void;
  onClose: () => void;
  t: Translator;
};

type Notice =
  | MovementRefusal
  | { field: 'form'; key: TranslationKey; date?: string };

/**
 * Adds a movement forgotten on a past day, for an Admin on desktop. The
 * Before and After bars illustrate the request; the server proves every
 * period on save. When the next movement already goes to the chosen
 * location, the dialog offers to move that movement's date earlier with the
 * existing correction instead.
 */
export default function MissedMovementDialog({
  box,
  zones,
  onInsert,
  onCorrect,
  onRefresh,
  isOperationCurrent,
  onSaved,
  onClose,
  t,
}: MissedMovementDialogProps) {
  const [day, setDay] = useState('');
  const [destinationId, setDestinationId] = useState<number | null>(null);
  const [notes, setNotes] = useState('');
  const [notice, setNotice] = useState<Notice | null>(null);
  const [pending, setPending] = useState(false);
  const [readFailed, setReadFailed] = useState(false);
  const [advance, setAdvance] = useState<
    (NextMovementOffer & { day: string }) | null
  >(null);
  // A request whose answer did not arrive, resent as it was: its revision
  // token makes a second write impossible.
  const unanswered = useRef<BoxMovementInsertionPayload | null>(null);
  // A write whose answer was lost and whose result no read has settled yet.
  // Editing the form keeps it: only a successful read clears it, and Save
  // and Avancer stay off until then.
  const unsettled = useRef<
    | { kind: 'insert'; sent: BoxMovementInsertionPayload }
    | { kind: 'advance'; id: number; day: string }
    | null
  >(null);
  const busy = useRef(false);
  const mounted = useRef(false);
  const dateRef = useRef<HTMLInputElement>(null);
  const destinationRef = useRef<HTMLSelectElement>(null);
  // A filled date never takes the first focus: the browser would select its
  // day as if it were wrong. Destination is the first field left to fill.
  const [initialFocusRef] = useState(() => (day ? destinationRef : dateRef));
  const { dialogRef } = useDialogFocusTrap<HTMLElement>({
    isOpen: true,
    onClose: () => (advance ? backToForm() : close()),
    initialFocusRef,
  });
  // A refused date takes the focus, once the form is enabled again.
  const [dateRefusals, setDateRefusals] = useState(0);
  useEffect(() => {
    if (dateRefusals) dateRef.current?.focus();
  }, [dateRefusals]);
  function refuse(found: Notice | null) {
    setNotice(found);
    if (found?.field === 'date') setDateRefusals((count) => count + 1);
  }
  // Back on the form, whose date is filled: the destination takes the focus
  // once the form is shown again.
  const [formReturns, setFormReturns] = useState(0);
  useEffect(() => {
    if (formReturns) destinationRef.current?.focus();
  }, [formReturns]);
  function focusForm() {
    setFormReturns((count) => count + 1);
  }

  useLayoutEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  const current = () => mounted.current && isOperationCurrent();
  const max = parisToday();
  const min = box.entered_on ?? undefined;
  const dayValid = isCalendarDay(day) && day <= max && (!min || day >= min);
  const shownDay = dayValid ? day : null;
  const preview = insertionTimelines({
    box,
    day: shownDay ?? max,
    destination: null,
  });
  const origin = preview.origin;
  const availableZones = zones.filter(
    (zone) =>
      zone.is_active &&
      zone.organization.id === box.organization.id &&
      zone.id !== origin?.id,
  );
  const destination =
    availableZones.find((zone) => zone.id === destinationId) ?? null;
  const timelines = insertionTimelines({
    box,
    day: shownDay ?? max,
    destination: destination?.name ?? null,
  });
  // Without a day yet, After keeps its new date to choose.
  if (!shownDay) {
    const index = timelines.after.changes.indexOf(max);
    if (index !== -1) timelines.after.changes[index] = null;
  }
  const isLast = !timelines.next;
  const id = `missed-movement-${box.organization.id}-${box.id}`;

  function close() {
    if (busy.current) return;
    onClose();
  }

  function backToForm() {
    if (busy.current) return;
    setAdvance(null);
    setNotice(null);
    focusForm();
  }

  function validate(): BoxMovementInsertionPayload | null {
    const found: Notice | null = !dayValid
      ? {
          field: 'date',
          key:
            isCalendarDay(day) && day > max
              ? 'movementErrorFuture'
              : isCalendarDay(day)
                ? 'movementBeforeCreationError'
                : 'speciesStrainEditInvalidDate',
        }
      : !destination
        ? { field: 'destination', key: 'commonChooseLocation' }
        : box.movement_history_revision == null
          ? { field: 'form', key: 'commonRequestFailed' }
          : null;
    refuse(found);
    if (found || !destination || box.movement_history_revision == null)
      return null;
    return {
      date: day,
      to_thermal_zone_id: destination.id,
      expected_revision: box.movement_history_revision,
      notes: notes.trim(),
    };
  }

  /** Reads the box again; null when it could not be read. */
  async function reread() {
    try {
      const detail = await onRefresh(box.id);
      if (current()) setReadFailed(false);
      return detail;
    } catch {
      if (current()) setReadFailed(true);
      return null;
    }
  }

  /** After a lost insertion answer: true when the box shows the movement. */
  function settleInsert(detail: BoxDetail, sent: BoxMovementInsertionPayload) {
    if (hasMovementOn(detail, sent.date, sent.to_thermal_zone_id)) {
      unanswered.current = null;
      return true;
    }
    if (detail.movement_history_revision === sent.expected_revision) {
      // Nothing was written: the same request can be sent again.
      unanswered.current = sent;
      setNotice({ field: 'form', key: 'missedEntryLostAnswer' });
    } else {
      unanswered.current = null;
      setNotice({ field: 'form', key: 'missedMovementHistoryChanged' });
    }
    return false;
  }

  /** After a lost Avancer answer: true when the movement has its new day. */
  function settleAdvance(detail: BoxDetail, id: number, day: string) {
    if (movementIsOn(detail, id, day)) return true;
    setNotice({ field: 'form', key: 'missedEntryLostAnswer' });
    return false;
  }

  function finish(saved: boolean) {
    if (!current()) return false;
    busy.current = false;
    setPending(false);
    return saved;
  }

  async function save(): Promise<boolean> {
    if (busy.current || unsettled.current || !isOperationCurrent())
      return false;
    const fresh = validate();
    if (!fresh) return false;
    const previous = unanswered.current;
    const sent =
      previous &&
      previous.date === fresh.date &&
      previous.to_thermal_zone_id === fresh.to_thermal_zone_id &&
      previous.notes === fresh.notes
        ? previous
        : fresh;
    busy.current = true;
    setPending(true);
    setReadFailed(false);
    try {
      await onInsert(box.id, sent);
    } catch (failure: unknown) {
      if (!current()) return false;
      const offer = sameDestinationAsNext(failure);
      if (offer) {
        unanswered.current = null;
        setNotice(null);
        setAdvance({ ...offer, day: sent.date });
        requestAnimationFrame(() => {
          if (mounted.current)
            dialogRef.current
              ?.querySelector<HTMLButtonElement>('button[type="submit"]')
              ?.focus();
        });
        return finish(false);
      }
      if (isUnknownWriteResult(failure)) {
        const detail = await reread();
        if (!current()) return false;
        if (!detail) {
          unsettled.current = { kind: 'insert', sent };
          setNotice({ field: 'form', key: 'missedEntryReadFailed' });
          return finish(false);
        }
        if (settleInsert(detail, sent)) {
          finish(true);
          onSaved('inserted');
          return true;
        }
        return finish(false);
      }
      unanswered.current = null;
      if (errorCode(failure) === 'box_movement_history_changed') {
        const detail = await reread();
        if (!current()) return false;
        setNotice({
          field: 'form',
          key: detail
            ? 'missedMovementHistoryChanged'
            : 'missedEntryReadFailed',
        });
        return finish(false);
      }
      refuse(movementRefusal(failure));
      return finish(false);
    }
    if (!current()) return false;
    unanswered.current = null;
    finish(true);
    onSaved('inserted');
    return true;
  }

  async function moveEarlier(): Promise<boolean> {
    if (!advance || busy.current || unsettled.current || !isOperationCurrent())
      return false;
    const movement = box.movements.find((entry) => entry.id === advance.id);
    if (movement?.revision == null) {
      setNotice({ field: 'form', key: 'movementErrorChanged' });
      return false;
    }
    busy.current = true;
    setPending(true);
    setReadFailed(false);
    try {
      await onCorrect(box.id, advance.id, {
        expected_revision: movement.revision,
        date: advance.day,
      });
    } catch (failure: unknown) {
      if (!current()) return false;
      if (isUnknownWriteResult(failure)) {
        const detail = await reread();
        if (!current()) return false;
        if (!detail) {
          unsettled.current = {
            kind: 'advance',
            id: advance.id,
            day: advance.day,
          };
          setNotice({ field: 'form', key: 'missedEntryReadFailed' });
          return finish(false);
        }
        if (settleAdvance(detail, advance.id, advance.day)) {
          finish(true);
          onSaved('advanced');
          return true;
        }
        return finish(false);
      }
      if (movementCorrectionErrorCode(failure) === 'box_movement_changed') {
        // Back to the form: a new save asks the server again.
        const detail = await reread();
        if (!current()) return false;
        setAdvance(null);
        focusForm();
        setNotice({
          field: 'form',
          key: detail
            ? 'missedMovementHistoryChanged'
            : 'missedEntryReadFailed',
        });
        return finish(false);
      }
      const refusal = movementCorrectionError(failure);
      setNotice({
        field: 'form',
        key: refusal.key,
        date: refusal.date ?? undefined,
      });
      return finish(false);
    }
    if (!current()) return false;
    // The correction answer carries the box; locations follow with it.
    await reread();
    if (!current()) return false;
    finish(true);
    onSaved('advanced');
    return true;
  }

  async function retryRead() {
    if (busy.current) return;
    busy.current = true;
    setPending(true);
    const detail = await reread();
    if (!current()) return;
    const write = unsettled.current;
    if (!detail) {
      setNotice({ field: 'form', key: 'missedEntryReadFailed' });
      finish(false);
      return;
    }
    unsettled.current = null;
    if (!write) {
      // Only the read had failed: nothing waits for a result.
      setNotice(null);
      finish(false);
      return;
    }
    const saved =
      write.kind === 'insert'
        ? settleInsert(detail, write.sent)
        : settleAdvance(detail, write.id, write.day);
    finish(saved);
    if (saved) onSaved(write.kind === 'insert' ? 'inserted' : 'advanced');
  }

  const sentence = (value: Notice) => {
    let text = t(value.key);
    if (value.date)
      text = text.replace('{date}', formatDisplayDate(value.date));
    if ('location' in value && value.location)
      text = text.replace('{location}', value.location);
    return text;
  };
  const fieldError = (field: MovementField) =>
    notice && notice.field === field && field !== 'form' ? (
      <p id={`${id}-${field}-error`} className="inline-error">
        {sentence(notice)}
      </p>
    ) : null;
  const described = (field: MovementField) =>
    notice?.field === field ? `${id}-${field}-error` : undefined;
  const formNotice = notice?.field === 'form' ? notice : null;
  const footer =
    formNotice || pending ? (
      <div className={styles.message}>
        {formNotice ? (
          <p className="inline-error" role="alert">
            {sentence(formNotice)}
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
    ) : null;

  const nextZone = timelines.next?.to_thermal_zone?.name ?? null;
  const advanceBars = advance
    ? {
        before: {
          segments: [
            { status: 'active' as const, location: origin?.name ?? null },
            {
              status: 'active' as const,
              location: advance.destination || nextZone,
            },
          ],
          changes: [{ date: advance.date, removed: true as const }],
        },
        after: {
          segments: [
            { status: 'active' as const, location: origin?.name ?? null },
            {
              status: 'active' as const,
              location: advance.destination || nextZone,
            },
          ],
          changes: [advance.day],
        },
      }
    : null;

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
              <h2 id={`${id}-title`}>
                {t(
                  advance
                    ? 'missedMovementAdvanceTitle'
                    : 'missedMovementTitle',
                )}
              </h2>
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
          {advance && advanceBars ? (
            <form
              className="box-dialog-form"
              onSubmit={(event) => {
                event.preventDefault();
                void moveEarlier();
              }}
            >
              <div className="box-dialog-body">
                <div className={styles.timelines}>
                  <StatusTimeline
                    caption={t('auditPrevious')}
                    labels="location"
                    variant="compact"
                    timeline={advanceBars.before}
                    t={t}
                  />
                  <StatusTimeline
                    caption={t('auditNew')}
                    labels="location"
                    variant="compact"
                    timeline={advanceBars.after}
                    t={t}
                  />
                </div>
                <p className={styles.note}>
                  {t('missedMovementAdvanceNote')
                    .replace('{date}', formatDisplayDate(advance.date))
                    .replace(
                      '{location}',
                      advance.destination || nextZone || '—',
                    )}
                </p>
              </div>
              <footer className={`box-dialog-actions ${styles.footer}`}>
                {footer}
                <div className={styles.buttons}>
                  <button
                    type="button"
                    className="secondary-button"
                    disabled={pending}
                    onClick={backToForm}
                  >
                    {t('cancel')}
                  </button>
                  <button
                    className="primary-button"
                    type="submit"
                    disabled={pending || readFailed}
                  >
                    {pending ? t('saving') : t('missedMovementAdvanceAction')}
                  </button>
                </div>
              </footer>
            </form>
          ) : (
            <form
              className="box-dialog-form"
              noValidate
              onSubmit={(event) => {
                event.preventDefault();
                void save();
              }}
            >
              <div className="box-dialog-body">
                {/* Illustrates the request only: the server proves the periods. */}
                <div className={styles.timelines}>
                  <StatusTimeline
                    caption={t('auditPrevious')}
                    labels="location"
                    variant="compact"
                    timeline={timelines.before}
                    t={t}
                  />
                  <StatusTimeline
                    caption={t('auditNew')}
                    labels="location"
                    variant="compact"
                    timeline={timelines.after}
                    t={t}
                  />
                </div>
                <fieldset className={styles.fields} disabled={pending}>
                  <div className={styles.pair}>
                    <div className={styles.field}>
                      <label className={styles.label} htmlFor={`${id}-date`}>
                        {t('commonDate')}
                      </label>
                      <input
                        id={`${id}-date`}
                        ref={dateRef}
                        type="date"
                        required
                        value={day}
                        min={min}
                        max={max || undefined}
                        aria-invalid={notice?.field === 'date' || undefined}
                        aria-describedby={described('date')}
                        onChange={(event) => {
                          setDay(event.target.value);
                          if (notice?.field === 'date') setNotice(null);
                        }}
                      />
                      {fieldError('date')}
                    </div>
                    <div className={styles.field}>
                      <label
                        className={styles.label}
                        htmlFor={`${id}-destination`}
                      >
                        {t('movementDestination')}
                      </label>
                      <select
                        id={`${id}-destination`}
                        ref={destinationRef}
                        required
                        value={destination?.id ?? ''}
                        aria-invalid={
                          notice?.field === 'destination' || undefined
                        }
                        aria-describedby={described('destination')}
                        onChange={(event) => {
                          setDestinationId(
                            event.target.value
                              ? Number(event.target.value)
                              : null,
                          );
                          if (notice?.field === 'destination') setNotice(null);
                        }}
                      >
                        <option value="">{t('commonChooseLocation')}</option>
                        {availableZones.map((zone) => (
                          <option key={zone.id} value={zone.id}>
                            {zone.name}
                          </option>
                        ))}
                      </select>
                      {fieldError('destination')}
                    </div>
                  </div>
                  <label htmlFor={`${id}-notes`}>
                    {t('moveDialogNote')}
                    <textarea
                      id={`${id}-notes`}
                      rows={2}
                      value={notes}
                      onChange={(event) => setNotes(event.target.value)}
                    />
                  </label>
                  {isLast && destination && box.status === 'active' ? (
                    <p className={styles.note}>
                      {t('missedMovementNowIn').replace(
                        '{location}',
                        destination.name,
                      )}
                    </p>
                  ) : null}
                </fieldset>
              </div>
              <footer className={`box-dialog-actions ${styles.footer}`}>
                {footer}
                <div className={styles.buttons}>
                  <button
                    type="button"
                    className="secondary-button"
                    disabled={pending}
                    onClick={close}
                  >
                    {t('cancel')}
                  </button>
                  <button
                    className="primary-button"
                    type="submit"
                    disabled={pending || readFailed}
                  >
                    {pending ? t('saving') : t('commonSave')}
                  </button>
                </div>
              </footer>
            </form>
          )}
        </section>
      </div>
    </ModalPortal>
  );
}
