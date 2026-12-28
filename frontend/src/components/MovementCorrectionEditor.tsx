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
  isLifecycleMovement,
  latestPersistedMovement,
  movementCorrectionCapabilities,
  movementCorrectionErrorCode,
  movementCorrectionErrorKey,
  movementKindKey,
  parisMovementWeekBounds,
  resolveParisMovementTime,
  toParisMovementInput,
} from '../utils/boxMovementCorrection';

import MeasurementSaveButton from './MeasurementSaveButton';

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
  time: string;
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
  const [error, setError] = useState<TranslationKey | null>(null);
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
    ? latestPersistedMovement(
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
  const draftTime = draft?.capabilities.date
    ? resolveParisMovementTime(draft.time, draft.movement.moved_at)
    : null;
  const weekBounds = draft?.capabilities.date
    ? parisMovementWeekBounds(draft.movement.moved_at)
    : null;
  const hasChanges = Boolean(
    draft &&
      (draft.notes.trim() !== draft.movement.notes ||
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
      time: toParisMovementInput(target.moved_at) ?? '',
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
    const target = correctableHistoryMovements(displayedBox).find(
      (movement) => movement.id === correctionRequest.movementId,
    );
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
    if (draft.capabilities.date) {
      const result = resolveParisMovementTime(
        draft.time,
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
      setError(movementCorrectionErrorKey(failure));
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
      {saved ? (
        <p className="movement-correction-feedback" role="status">
          {t('movementSaved')}
        </p>
      ) : null}
      {error ? (
        <p className="inline-error movement-correction-feedback" role="alert">
          {t(error)}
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
              <label htmlFor={`${id}-date`}>
                {t('movementDate')}
                {draft.capabilities.date ? (
                  <input
                    id={`${id}-date`}
                    type="datetime-local"
                    step="1"
                    required
                    value={draft.time}
                    min={weekBounds?.min}
                    max={weekBounds?.max}
                    ref={dateInputRef}
                    onChange={(event) =>
                      setDraft({ ...draft, time: event.target.value })
                    }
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
                isDisabled={locked}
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
