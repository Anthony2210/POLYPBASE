import { useEffect, useLayoutEffect, useRef, useState } from 'react';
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
  formatMovementTimestamp,
  isAnotherParisWeek,
  isCalendarDay,
  isLifecycleMovement,
  latestPersistedMovement,
  movementCorrectionCapabilities,
  movementCorrectionError,
  movementCorrectionErrorCode,
  movementKindKey,
  parisMovementDay,
  parisMovementWeekBounds,
  resolveParisMovementTime,
  toParisMovementInput,
} from '../utils/boxMovementCorrection';
import { formatDisplayDate } from '../utils/dateFormat';

import MeasurementSaveButton from './MeasurementSaveButton';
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
  /** Opened on an older movement: its staleness is checked by its own ID. */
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
  const focusOnOpen = useRef(false);

  useLayoutEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  const displayedBox = refreshed?.base === box ? refreshed.detail : box;
  const draftReference = draft
    ? draft.byId
      ? latestPersistedMovement(
          displayedBox,
          (entry) => entry.id === draft.movement.id,
        )
      : latestPersistedMovement(
          displayedBox,
          (entry) =>
            isLifecycleMovement(draft.movement) || !isLifecycleMovement(entry),
        )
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
  // Split fields check themselves as they are typed: an empty or impossible
  // day never reaches the timeline, a formatter or the server.
  const dayError = splitDate && !dayValid;
  const timeError = splitDate && !dayError ? (draftTime?.error ?? null) : null;
  const inputError: TranslationKey | null = dayError
    ? 'speciesStrainEditInvalidDate'
    : timeError;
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
    const latest = latestPersistedMovement(
      displayedBox,
      (entry) => isLifecycleMovement(target) || !isLifecycleMovement(entry),
    );
    setDraft({
      movement: { ...target, to_thermal_zone: destination },
      capabilities: targetCapabilities,
      byId: latest?.id !== target.id,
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
    const input = draft.capabilities.date ? dateInputRef : notesInputRef;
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

  const feedback = (
    <>
      {accessLost ? (
        <p className="measurement-lock-note movement-correction-feedback">
          {t('movementAdminDesktopOnlyNote')}
        </p>
      ) : null}
      {inputError && draft ? (
        <p
          id={`movement-${box.organization.id}-${box.id}-${draft.movement.id}-input-error`}
          className="inline-error movement-correction-feedback"
        >
          {t(inputError)}
        </p>
      ) : null}
      {saved ? (
        <p className="movement-correction-feedback" role="status">
          {t('movementSaved')}
        </p>
      ) : null}
      {error ? (
        <p className="inline-error movement-correction-feedback" role="alert">
          {error.date
            ? t(error.key).replace('{date}', formatDisplayDate(error.date))
            : t(error.key)}
        </p>
      ) : null}
      {pending ? (
        <p className="movement-correction-feedback" role="status">
          {t(saved || reviewRequired || refreshRequired ? 'loading' : 'saving')}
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
    </>
  );

  if (draft) {
    // The two locations around the movement, before and after the new day.
    // After shows the destination that Save sends, not the recorded one.
    const sentDestination =
      (draft.capabilities.destination &&
        availableZones.find((zone) => zone.id === draft.destination)?.name) ||
      draft.movement.to_thermal_zone.name;
    const route = (to: string): StatusTimelineSegment[] => [
      { status: 'active', location: draft.movement.from_thermal_zone?.name },
      { status: 'active', location: to },
    ];
    const id = `movement-${box.organization.id}-${box.id}-${draft.movement.id}`;
    return (
      <section
        className="box-section measurement-form-section measurement-module is-expanded movement-correction-editor"
        aria-busy={pending}
      >
        <form
          className="fake-form"
          onSubmit={(event) => {
            event.preventDefault();
            if (isDesktop) void saveCorrection();
          }}
        >
          <div className="section-title">
            <div>
              <h2>{t('movementCorrect')}</h2>
              {draft.movement.kind !== 'ordinary' &&
              draft.movement.kind !== 'unclassified' ? (
                <p className="movement-kind-label">
                  {t(movementKindKey(draft.movement))}
                </p>
              ) : null}
            </div>
          </div>
          <fieldset className="measurement-editor-fields" disabled={locked}>
            <div className="movement-correction-fields">
              <label htmlFor={`${id}-origin`}>
                {t('movementOrigin')}
                <input
                  id={`${id}-origin`}
                  readOnly
                  value={
                    draft.movement.from_thermal_zone?.name ??
                    t('movementNoOrigin')
                  }
                />
              </label>
              <label htmlFor={`${id}-destination`}>
                {t('movementDestination')}
                {draft.capabilities.destination ? (
                  <select
                    id={`${id}-destination`}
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
                ) : (
                  <input
                    id={`${id}-destination`}
                    readOnly
                    value={draft.movement.to_thermal_zone.name}
                  />
                )}
              </label>
            </div>
            <div className="movement-correction-details">
              {splitDate ? (
                <div className={styles.dateTime}>
                  <label htmlFor={`${id}-date`}>
                    {t('movementDay')}
                    <input
                      id={`${id}-date`}
                      type="date"
                      required
                      value={draftDay}
                      ref={dateInputRef}
                      aria-invalid={dayError || undefined}
                      aria-describedby={
                        dayError ? `${id}-input-error` : undefined
                      }
                      onChange={(event) =>
                        setDraft({ ...draft, day: event.target.value })
                      }
                    />
                  </label>
                  {/* Hidden, not removed, so the note never moves. */}
                  <label
                    htmlFor={`${id}-time`}
                    className={anotherWeek ? styles.hidden : undefined}
                    aria-hidden={anotherWeek || undefined}
                  >
                    {t('movementTime')}
                    <input
                      id={`${id}-time`}
                      type="time"
                      step="1"
                      required={!anotherWeek}
                      disabled={anotherWeek}
                      value={draftClock}
                      aria-invalid={Boolean(timeError) || undefined}
                      aria-describedby={
                        timeError ? `${id}-input-error` : undefined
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
                  </label>
                </div>
              ) : (
                <label htmlFor={`${id}-date`}>
                  {t('movementDate')}
                  {draft.capabilities.date ? (
                    <input
                      id={`${id}-date`}
                      type="datetime-local"
                      step="1"
                      required
                      value={draftInput}
                      min={weekBounds?.min}
                      max={weekBounds?.max}
                      ref={dateInputRef}
                      onChange={(event) => {
                        const [day = '', clock = ''] =
                          event.target.value.split('T');
                        setDraft({ ...draft, day, clock });
                      }}
                    />
                  ) : (
                    <input
                      id={`${id}-date`}
                      readOnly
                      value={formatMovementTimestamp(
                        draft.movement.moved_at,
                        language,
                      )}
                    />
                  )}
                </label>
              )}
              <label className="notes-field" htmlFor={`${id}-notes`}>
                {t('moveDialogNote')}
                <textarea
                  id={`${id}-notes`}
                  ref={notesInputRef}
                  value={draft.notes}
                  rows={3}
                  onChange={(event) =>
                    setDraft({ ...draft, notes: event.target.value })
                  }
                />
              </label>
            </div>
          </fieldset>
          {splitDate && dayValid && originalDay && draftDay !== originalDay ? (
            <div className={styles.preview}>
              <StatusTimeline
                caption={t('auditPrevious')}
                labels="location"
                timeline={{
                  segments: route(draft.movement.to_thermal_zone.name),
                  changes: [{ date: originalDay, removed: true }],
                }}
                t={t}
              />
              {/* Illustrates the entered day only: there is no server preview. */}
              <StatusTimeline
                caption={t('auditNew')}
                labels="location"
                timeline={{
                  segments: route(sentDestination),
                  changes: [draftDay],
                }}
                t={t}
              />
              <p className={styles.summary}>
                {t('movementCorrectionDaySummary')
                  .replace('{location}', sentDestination)
                  .replace('{date}', formatDisplayDate(draftDay))}
              </p>
            </div>
          ) : null}
          {feedback}
          {!pending && (reviewRequired || draftChanged) ? (
            <p className="measurement-lock-note" role="status">
              {t('movementReviewReopen')}
            </p>
          ) : null}
          <div className="measurement-actions-row">
            {hasChanges ? (
              <MeasurementSaveButton
                isDesktop={isDesktop}
                isDisabled={locked || Boolean(inputError) || accessLost}
                isSaving={pending}
                labels={{
                  hold: t('holdToUpdate'),
                  save: t('movementSave'),
                  saving: t(saved ? 'loading' : 'saving'),
                }}
                onSave={saveCorrection}
              />
            ) : null}
            <button
              type="button"
              className="secondary-button measurement-cancel-button"
              disabled={pending}
              onClick={closeEditor}
            >
              {t(reviewRequired || draftChanged ? 'movementReview' : 'cancel')}
            </button>
          </div>
        </form>
      </section>
    );
  }

  return refreshRequired ? <div>{feedback}</div> : null;
}
