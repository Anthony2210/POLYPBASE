import { X } from 'lucide-react';
import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { useDialogFocusTrap } from '../hooks/useDialogFocusTrap';
import type { Language, TranslationKey, Translator } from '../i18n';
import type {
  BoxDetail,
  BoxItem,
  BoxMovement,
  BoxMovementCorrectionPayload,
  ThermalZone,
} from '../types';
import {
  canCorrectMovement,
  correctableHistoryMovements,
  deviceUsesParisTime,
  formatMovementTimestamp,
  isAnotherParisWeek,
  isCalendarDay,
  latestPersistedMovement,
  movementCorrectionCapabilities,
  needsAdminDesktopAccess,
  movementCorrectionError,
  movementCorrectionErrorCode,
  parisMovementDay,
  parisMovementWeekBounds,
  resolveParisMovementTime,
  toParisMovementInput,
} from '../utils/boxMovementCorrection';
import { formatDisplayDate } from '../utils/dateFormat';

import MeasurementSaveButton from './MeasurementSaveButton';
import ModalPortal from './ModalPortal';
import styles from './MovementCorrectionEditor.module.css';
import StatusTimeline, { type StatusTimelineSegment } from './StatusTimeline';

export type MovementCorrectionRequest = {
  movementId: number;
  returnFocus?: HTMLButtonElement;
};

export type MovementCorrectionEditorProps = {
  box: BoxItem | BoxDetail;
  zones: ThermalZone[];
  language: Language;
  canEdit: boolean;
  isDesktop: boolean;
  /**
   * An Admin on desktop: every date-correctable movement is offered, and the
   * date can move to another ISO week (a day without time). Everyone else
   * keeps the in-week date and time of the latest movement.
   */
  allowAnotherWeek?: boolean;
  onCorrect: (
    boxId: number,
    movementId: number,
    payload: BoxMovementCorrectionPayload,
  ) => Promise<void>;
  onRefresh: (boxId: number) => Promise<BoxDetail>;
  onCorrected?: () => void;
  isOperationCurrent: () => boolean;
  correctionRequest?: MovementCorrectionRequest | null;
  onCorrectionRequestHandled?: () => void;
  t: Translator;
};

type MovementDraft = {
  movement: BoxMovement & {
    to_thermal_zone: NonNullable<BoxMovement['to_thermal_zone']>;
  };
  capabilities: ReturnType<typeof movementCorrectionCapabilities>;
  /**
   * Opened on a movement other than the latest one overall: saving needs an
   * Admin on desktop, and its staleness is checked by its own ID.
   */
  byId: boolean;
  /** Opened by an Admin on desktop: the day and time fields, kept for the draft's life. */
  split: boolean;
  /** The Paris day and wall time, kept apart so clearing one never shifts the other. */
  day: string;
  clock: string;
  destination: number;
  notes: string;
};

/** A box/organization switch discards drafts synchronously and invalidates old continuations. */
export default function MovementCorrectionEditor(
  props: MovementCorrectionEditorProps,
) {
  return (
    <MovementCorrectionState
      key={`${props.box.organization.id}:${props.box.id}`}
      {...props}
    />
  );
}

function MovementCorrectionState({
  box,
  zones,
  language,
  canEdit,
  isDesktop,
  allowAnotherWeek = false,
  onCorrect,
  onRefresh,
  onCorrected,
  isOperationCurrent,
  correctionRequest,
  onCorrectionRequestHandled,
  t,
}: MovementCorrectionEditorProps) {
  const [refreshed, setRefreshed] = useState<{
    base: BoxItem | BoxDetail;
    detail: BoxDetail;
  } | null>(null);
  const [draft, setDraft] = useState<MovementDraft | null>(null);
  const [pending, setPending] = useState(false);
  const [error, setErrorState] = useState<{
    key: TranslationKey;
    date: string | null;
  } | null>(null);
  const setError = (key: TranslationKey | null, date: string | null = null) =>
    setErrorState(key ? { key, date } : null);
  const [saved, setSaved] = useState(false);
  const [reviewRequired, setReviewRequired] = useState(false);
  const [refreshRequired, setRefreshRequired] = useState(false);
  const mounted = useRef(false);
  const busy = useRef(false);
  const latestProps = useRef({ box, isOperationCurrent });
  latestProps.current = { box, isOperationCurrent };
  const returnFocus = useRef<HTMLButtonElement>();
  const dateInputRef = useRef<HTMLInputElement>(null);
  const notesInputRef = useRef<HTMLTextAreaElement>(null);
  const destinationInputRef = useRef<HTMLSelectElement>(null);
  const focusOnOpen = useRef(false);
  const { dialogRef } = useDialogFocusTrap<HTMLElement>({
    isOpen: Boolean(draft),
    onClose: () => closeEditor(),
  });

  useLayoutEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  const displayedBox = refreshed?.base === box ? refreshed.detail : box;
  // A draft of the latest movement is checked against the latest movement
  // overall, the rule that offered it: anything newer asks for a review.
  const draftReference = draft
    ? draft.byId
      ? latestPersistedMovement(
          displayedBox,
          (entry) => entry.id === draft.movement.id,
        )
      : latestPersistedMovement(displayedBox)
    : null;
  const draftChanged = Boolean(
    draft &&
      (draft.movement.id !== draftReference?.id ||
        draft.movement.revision !== draftReference?.revision),
  );
  const locked =
    pending || !canEdit || reviewRequired || refreshRequired || draftChanged;
  const availableZones = zones.filter(
    (zone) =>
      zone.is_active &&
      zone.organization.id === box.organization.id &&
      zone.id !== draft?.movement.from_thermal_zone?.id,
  );
  // An Admin on desktop edits the day and the time apart; a day in another
  // ISO week is sent alone and the time field steps aside. The fields stay as
  // they opened, so a lost right never swaps them and drops what was typed.
  const adminAccess = allowAnotherWeek && isDesktop;
  const splitDate = Boolean(draft?.split);
  const draftDay = draft?.day ?? '';
  const draftClock = draft?.clock ?? '';
  const draftInput = draftDay || draftClock ? `${draftDay}T${draftClock}` : '';
  const originalDay = draft ? parisMovementDay(draft.movement.moved_at) : null;
  const dayValid = isCalendarDay(draftDay);
  const anotherWeek = Boolean(
    splitDate &&
      draft &&
      dayValid &&
      isAnotherParisWeek(draft.movement.moved_at, draftDay),
  );
  const draftTime =
    draft?.capabilities.date && !anotherWeek
      ? resolveParisMovementTime(draftInput, draft.movement.moved_at)
      : null;
  // The day and time check themselves as they are typed: an empty or
  // impossible day never reaches the timeline, a formatter or the server.
  const hasDate = Boolean(draft?.capabilities.date);
  const dayError: TranslationKey | null =
    hasDate && !dayValid
      ? 'speciesStrainEditInvalidDate'
      : draftTime?.error === 'movementTimeOutsideWeek'
        ? draftTime.error
        : null;
  const timeError: TranslationKey | null =
    hasDate && !dayError ? (draftTime?.error ?? null) : null;
  const inputError = dayError ?? timeError;
  // The day the bars show: a day that cannot be saved keeps the recorded one.
  const shownDay = dayValid && !dayError ? draftDay : originalDay;
  // An older movement or another week needs an Admin on desktop. If that right
  // goes while the draft is open, Save waits and the draft stays as typed.
  const accessLost = Boolean(
    draft && !adminAccess && (draft.byId || anotherWeek),
  );
  const weekBounds = draft?.capabilities.date
    ? parisMovementWeekBounds(draft.movement.moved_at)
    : null;
  const hasChanges = Boolean(
    draft &&
      (draft.notes.trim() !== draft.movement.notes ||
        anotherWeek ||
        (draftTime &&
          (draftTime.error ||
            draftTime.timestamp !== draft.movement.moved_at)) ||
        (draft.capabilities.destination &&
          draft.destination !== draft.movement.to_thermal_zone.id)),
  );

  function openEditor(target: BoxMovement) {
    const destination = target?.to_thermal_zone;
    const targetCapabilities = target
      ? movementCorrectionCapabilities(displayedBox, target)
      : null;
    if (
      !target ||
      !destination ||
      !targetCapabilities ||
      !canEdit ||
      !canCorrectMovement(targetCapabilities) ||
      pending ||
      refreshRequired ||
      !isOperationCurrent()
    )
      return;
    focusOnOpen.current = true;
    setDraft({
      movement: { ...target, to_thermal_zone: destination },
      capabilities: targetCapabilities,
      byId: needsAdminDesktopAccess(displayedBox, target),
      split: Boolean(allowAnotherWeek && isDesktop && targetCapabilities.date),
      day: toParisMovementInput(target.moved_at)?.slice(0, 10) ?? '',
      clock: toParisMovementInput(target.moved_at)?.slice(11) ?? '',
      destination: destination.id,
      notes: target.notes,
    });
    setError(null);
    setSaved(false);
    setReviewRequired(false);
  }

  useEffect(() => {
    if (!draft || !focusOnOpen.current) return;
    focusOnOpen.current = false;
    // A filled date never takes the first focus: the browser would select
    // its day as if it were wrong.
    const input = !draft.capabilities.date
      ? notesInputRef
      : !draft.day
        ? dateInputRef
        : draft.capabilities.destination
          ? destinationInputRef
          : notesInputRef;
    input.current?.focus();
  }, [draft]);

  // Handle each parent request once; local state changes must not replay an editor open or refresh.
  // biome-ignore lint/correctness/useExhaustiveDependencies: correctionRequest owns this one-shot effect lifecycle.
  useEffect(() => {
    if (!correctionRequest) return;
    const target = correctableHistoryMovements(displayedBox, {
      anotherWeek: allowAnotherWeek && isDesktop,
    }).find((movement) => movement.id === correctionRequest.movementId);
    if (target) {
      returnFocus.current = correctionRequest.returnFocus;
      // After a saved correction whose refresh failed, reopening only recovers the data; it never writes again.
      if (refreshRequired) {
        if (!pending) void retryRefresh();
      } else openEditor(target);
    }
    onCorrectionRequestHandled?.();
  }, [correctionRequest]);

  function closeEditor() {
    if (busy.current) return;
    setDraft(null);
    setReviewRequired(false);
    setError(refreshRequired ? 'movementErrorRefresh' : null);
    requestAnimationFrame(() => {
      if (mounted.current) returnFocus.current?.focus();
    });
  }

  function operationGuard() {
    const originalGuard = isOperationCurrent;
    return () =>
      mounted.current &&
      originalGuard() &&
      latestProps.current.isOperationCurrent();
  }

  async function refreshSummary(current: () => boolean) {
    try {
      const detail = await onRefresh(box.id);
      if (!current()) return false;
      if (
        detail.id !== box.id ||
        detail.organization.id !== box.organization.id
      ) {
        throw new Error('Unexpected box refresh scope.');
      }
      setRefreshed({ base: latestProps.current.box, detail });
      setRefreshRequired(false);
      return true;
    } catch {
      if (current()) {
        setRefreshRequired(true);
        setError('movementErrorRefresh');
      }
      return false;
    }
  }

  async function retryRefresh() {
    if (busy.current || !isOperationCurrent()) return;
    const current = operationGuard();
    busy.current = true;
    setPending(true);
    setError(null);
    const refreshedSuccessfully = await refreshSummary(current);
    if (current()) {
      busy.current = false;
      setPending(false);
      if (saved && refreshedSuccessfully) {
        setDraft(null);
        setReviewRequired(false);
        requestAnimationFrame(() => {
          if (current()) returnFocus.current?.focus();
        });
      }
    }
  }

  async function saveCorrection(): Promise<boolean> {
    if (
      !draft ||
      !hasChanges ||
      locked ||
      inputError ||
      accessLost ||
      busy.current ||
      !isOperationCurrent()
    )
      return false;
    if (draft.movement.revision == null) {
      setError('movementErrorValidation');
      return false;
    }
    const payload: BoxMovementCorrectionPayload = {
      expected_revision: draft.movement.revision,
    };
    if (draft.notes.trim() !== draft.movement.notes)
      payload.notes = draft.notes.trim();
    if (anotherWeek) payload.date = draftDay;
    else if (draft.capabilities.date) {
      const result = resolveParisMovementTime(
        draftInput,
        draft.movement.moved_at,
      );
      if (result.error) {
        setError(result.error);
        return false;
      }
      if (result.timestamp !== draft.movement.moved_at)
        payload.moved_at = result.timestamp;
    }
    if (
      draft.capabilities.destination &&
      draft.destination !== draft.movement.to_thermal_zone.id
    ) {
      if (!availableZones.some((zone) => zone.id === draft.destination)) {
        setError('movementErrorValidation');
        return false;
      }
      payload.to_thermal_zone_id = draft.destination;
    }
    if (Object.keys(payload).length === 1) return false;
    const current = operationGuard();
    busy.current = true;
    setPending(true);
    setError(null);
    try {
      await onCorrect(box.id, draft.movement.id, payload);
    } catch (failure: unknown) {
      if (!current()) return false;
      const refusal = movementCorrectionError(failure);
      setError(refusal.key, refusal.date);
      if (movementCorrectionErrorCode(failure) === 'box_movement_changed') {
        // Keep the submitted snapshot frozen; refresh never rebases its revision.
        setReviewRequired(true);
        setRefreshRequired(true);
        await refreshSummary(current);
      }
      if (current()) {
        busy.current = false;
        setPending(false);
      }
      return false;
    }
    if (!current()) return false;
    onCorrected?.();
    setSaved(true);
    setReviewRequired(true);
    setRefreshRequired(true);
    const refreshedSuccessfully = await refreshSummary(current);
    if (current()) {
      busy.current = false;
      setPending(false);
      if (refreshedSuccessfully) {
        setDraft(null);
        setReviewRequired(false);
        requestAnimationFrame(() => {
          if (current()) returnFocus.current?.focus();
        });
      }
    }
    return refreshedSuccessfully;
  }

  // One sentence above the buttons: a refusal first, then what is happening,
  // then what blocks the save, then what was done.
  function currentNotice(): {
    text: string;
    role: 'alert' | 'status';
    error?: boolean;
  } | null {
    if (error)
      return {
        text: error.date
          ? t(error.key).replace('{date}', formatDisplayDate(error.date))
          : t(error.key),
        role: 'alert',
        error: true,
      };
    if (saved) return { text: t('movementSaved'), role: 'status' };
    if (pending)
      return {
        text: t(reviewRequired || refreshRequired ? 'loading' : 'saving'),
        role: 'status',
      };
    if (accessLost)
      return { text: t('movementAdminDesktopOnlyNote'), role: 'status' };
    if (draft && (reviewRequired || draftChanged))
      return { text: t('movementReviewReopen'), role: 'status' };
    return null;
  }
  const notice = currentNotice();
  const feedback =
    notice || refreshRequired ? (
      <div className={styles.message}>
        {notice ? (
          <p
            className={notice.error ? 'inline-error' : undefined}
            role={notice.role}
          >
            {notice.text}
          </p>
        ) : null}
        {refreshRequired && !pending ? (
          <button
            type="button"
            className="secondary-button"
            onClick={() => void retryRefresh()}
          >
            {t('movementRefresh')}
          </button>
        ) : null}
      </div>
    ) : null;

  if (!draft) return refreshRequired ? feedback : null;

  // The two locations around the movement, as recorded and as Save sends
  // them. After shows the destination that Save sends, not the recorded one.
  const sentDestination =
    (draft.capabilities.destination &&
      availableZones.find((zone) => zone.id === draft.destination)?.name) ||
    draft.movement.to_thermal_zone.name;
  const route = (to: string): StatusTimelineSegment[] => [
    {
      status: 'active',
      location: draft.movement.from_thermal_zone?.name ?? t('movementNoOrigin'),
    },
    { status: 'active', location: to },
  ];
  const dayChanged = Boolean(originalDay && shownDay !== originalDay);
  const id = `movement-${box.organization.id}-${box.id}-${draft.movement.id}`;
  // Every value is entered in Paris time: only a device elsewhere says so.
  const inParis = deviceUsesParisTime();
  const dateLabel = t(inParis ? 'auditMetaDate' : 'movementDay');
  const reviewing = reviewRequired || draftChanged;
  const saveBlocked =
    !hasChanges || locked || Boolean(inputError) || accessLost;
  return (
    <ModalPortal>
      {/* biome-ignore lint/a11y/noStaticElementInteractions: The backdrop is a presentation layer that closes the dialog on pointer down. */}
      <div
        className="modal-backdrop box-dialog-backdrop"
        role="presentation"
        onMouseDown={closeEditor}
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
              <h2 id={`${id}-title`}>{t('boxDetailsCorrectMove')}</h2>
              <p className={styles.code}>{box.local_code}</p>
            </div>
            <button
              className="icon-button box-dialog-close"
              type="button"
              aria-label={t('close')}
              title={t('close')}
              disabled={pending}
              onClick={closeEditor}
            >
              <X aria-hidden="true" size={19} />
            </button>
          </header>
          <form
            className="box-dialog-form"
            onSubmit={(event) => {
              event.preventDefault();
              if (isDesktop) void saveCorrection();
            }}
          >
            <div className="box-dialog-body">
              {/* Illustrates the entered day only: there is no server preview. */}
              <div className={styles.timelines}>
                <StatusTimeline
                  caption={t('auditPrevious')}
                  labels="location"
                  variant="compact"
                  timeline={{
                    segments: route(draft.movement.to_thermal_zone.name),
                    changes: [
                      dayChanged
                        ? { date: originalDay ?? '', removed: true }
                        : (originalDay ?? ''),
                    ],
                  }}
                  t={t}
                />
                <StatusTimeline
                  caption={t('auditNew')}
                  labels="location"
                  variant="compact"
                  timeline={{
                    segments: route(sentDestination),
                    changes: [shownDay ?? ''],
                  }}
                  t={t}
                />
              </div>
              <fieldset className={styles.fields} disabled={locked}>
                {draft.capabilities.destination ? (
                  <label htmlFor={`${id}-destination`}>
                    {t('movementDestination')}
                    <select
                      id={`${id}-destination`}
                      ref={destinationInputRef}
                      value={draft.destination}
                      required
                      onChange={(event) =>
                        setDraft({
                          ...draft,
                          destination: Number(event.target.value),
                        })
                      }
                    >
                      {!availableZones.some(
                        (zone) => zone.id === draft.movement.to_thermal_zone.id,
                      ) ? (
                        <option value={draft.movement.to_thermal_zone.id}>
                          {draft.movement.to_thermal_zone.name}
                        </option>
                      ) : null}
                      {availableZones.map((zone) => (
                        <option key={zone.id} value={zone.id}>
                          {zone.name}
                        </option>
                      ))}
                    </select>
                  </label>
                ) : null}
                {hasDate ? (
                  <div className={styles.dateTime}>
                    {/* Each error sits outside its label, so it never joins the field's name. */}
                    <div className={styles.field}>
                      <label htmlFor={`${id}-date`}>{dateLabel}</label>
                      <input
                        id={`${id}-date`}
                        type="date"
                        required
                        value={draftDay}
                        min={
                          splitDate ? undefined : weekBounds?.min.slice(0, 10)
                        }
                        max={
                          splitDate ? undefined : weekBounds?.max.slice(0, 10)
                        }
                        ref={dateInputRef}
                        aria-invalid={Boolean(dayError) || undefined}
                        aria-describedby={
                          dayError ? `${id}-date-error` : undefined
                        }
                        onChange={(event) =>
                          setDraft({ ...draft, day: event.target.value })
                        }
                      />
                      {dayError ? (
                        <p id={`${id}-date-error`} className="inline-error">
                          {t(dayError)}
                        </p>
                      ) : null}
                    </div>
                    {/* Hidden, not removed, so the note never moves. */}
                    <div
                      className={
                        anotherWeek
                          ? `${styles.field} ${styles.hidden}`
                          : styles.field
                      }
                      aria-hidden={anotherWeek || undefined}
                    >
                      <label htmlFor={`${id}-time`}>
                        {t(inParis ? 'movementClock' : 'movementTime')}
                      </label>
                      <input
                        id={`${id}-time`}
                        type="time"
                        step="1"
                        required={!anotherWeek}
                        disabled={anotherWeek}
                        value={draftClock}
                        aria-invalid={Boolean(timeError) || undefined}
                        aria-describedby={
                          timeError ? `${id}-time-error` : undefined
                        }
                        onChange={(event) =>
                          setDraft({
                            ...draft,
                            clock:
                              event.target.value.length === 5
                                ? `${event.target.value}:00`
                                : event.target.value,
                          })
                        }
                      />
                      {timeError ? (
                        <p id={`${id}-time-error`} className="inline-error">
                          {t(timeError)}
                        </p>
                      ) : null}
                    </div>
                  </div>
                ) : (
                  <p className={styles.recorded}>
                    <span>{dateLabel}</span>
                    {formatMovementTimestamp(draft.movement.moved_at, language)}
                  </p>
                )}
                <label htmlFor={`${id}-notes`}>
                  {t('moveDialogNote')}
                  <textarea
                    id={`${id}-notes`}
                    ref={notesInputRef}
                    value={draft.notes}
                    rows={2}
                    onChange={(event) =>
                      setDraft({ ...draft, notes: event.target.value })
                    }
                  />
                </label>
              </fieldset>
            </div>
            <footer className={`box-dialog-actions ${styles.footer}`}>
              {feedback}
              <div className={styles.buttons}>
                <button
                  type="button"
                  className="secondary-button"
                  disabled={pending}
                  onClick={closeEditor}
                >
                  {t(reviewing ? 'close' : 'cancel')}
                </button>
                {/* A desktop saves like every box dialog; tablets and phones keep hold-to-save. */}
                {isDesktop ? (
                  <button
                    className="primary-button"
                    type="submit"
                    disabled={saveBlocked || pending}
                  >
                    {pending
                      ? t(saved ? 'loading' : 'saving')
                      : t('commonSave')}
                  </button>
                ) : (
                  <MeasurementSaveButton
                    isDesktop={false}
                    isDisabled={saveBlocked}
                    isSaving={pending}
                    labels={{
                      hold: t('holdToUpdate'),
                      save: t('commonSave'),
                      saving: t(saved ? 'loading' : 'saving'),
                    }}
                    onSave={saveCorrection}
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
