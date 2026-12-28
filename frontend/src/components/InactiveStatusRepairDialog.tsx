import { ShieldCheck, X } from 'lucide-react';
import {
  type FormEvent,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from 'react';

import useMutationDialog from '../hooks/useMutationDialog';
import type { Translator } from '../i18n';
import type { ThermalZone } from '../types';
import {
  classifiedTimelines,
  fetchRepairPreview,
  inactiveTodayTimeline,
  keepActiveTimeline,
  laterStopTimeline,
  pairTimelines,
  parseRepairRefusal,
  reactivationMovement,
  repairRefusalMessage,
  selectionKey,
  type InactiveStatusRepairApplyPayload,
  type InactiveStatusRepairEvent,
  type InactiveStatusRepairPreview,
  type InactiveStatusRepairReceipt,
  type InactiveStatusRepairRefusal,
  type InactiveStatusRepairSelection,
} from '../utils/inactiveStatusRepair';
import { formatDisplayDate } from '../utils/dateFormat';
import ModalPortal from './ModalPortal';
import StatusTimeline from './StatusTimeline';
import styles from './InactiveStatusRepairDialog.module.css';

type PreviewEntry =
  | { state: 'loading' }
  | { state: 'ready'; preview: InactiveStatusRepairPreview }
  | { state: 'refused'; refusal: InactiveStatusRepairRefusal }
  | { state: 'failed' };

type Choice = 'cancel_deactivation' | 'extend_to_date';

const ISO_DAY = /^\d{4}-\d{2}-\d{2}$/;
const missing = '—';

export type InactiveStatusRepairDialogProps = {
  boxId: number;
  event: InactiveStatusRepairEvent;
  zones: ThermalZone[];
  t: Translator;
  onApply: (
    payload: InactiveStatusRepairApplyPayload,
  ) => Promise<InactiveStatusRepairReceipt>;
  onApplied: () => void;
  onClose: () => void;
};

/**
 * One plain question about one inactive event, answered from server previews.
 *
 * Every date, location and timeline comes from the preview of the exact
 * selection, and Apply sends that preview's fingerprint. The parent unmounts
 * the dialog when the box, institution or role changes, so a late answer is
 * dropped instead of being shown or written for another box.
 */
export default function InactiveStatusRepairDialog({
  boxId,
  event,
  zones,
  t,
  onApply,
  onApplied,
  onClose,
}: InactiveStatusRepairDialogProps) {
  const { dialogRef, initialFocusRef, isBusy, close, submit } =
    useMutationDialog<HTMLButtonElement>(false, onClose);
  const id = useId();
  const titleId = `${id}-title`;
  const messageId = `${id}-message`;
  const mounted = useRef(true);
  useLayoutEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  const has = (operation: InactiveStatusRepairEvent['operations'][number]) =>
    event.operations.includes(operation);
  const mode = has('cancel_pair')
    ? 'pair'
    : has('qualify_active')
      ? 'classified'
      : 'inactive';
  const choices: Choice[] = (
    ['cancel_deactivation', 'extend_to_date'] as const
  ).filter((operation) => has(operation));
  const [choice, setChoice] = useState<Choice | null>(
    choices.length === 1 ? choices[0] : null,
  );
  const [endOn, setEndOn] = useState('');
  const [zoneId, setZoneId] = useState<number | null>(null);
  const [entries, setEntries] = useState<Record<string, PreviewEntry>>({});
  const [applyMessage, setApplyMessage] = useState<string | null>(null);
  const inFlight = useRef(new Map<string, AbortController>());
  const generation = useRef(0);

  const stop = event.audit_id;
  const pairSelection: InactiveStatusRepairSelection | null =
    mode === 'pair' ? { operation: 'cancel_pair', stop_audit_id: stop } : null;
  const cancelSelection: InactiveStatusRepairSelection | null =
    mode === 'inactive' && has('cancel_deactivation')
      ? { operation: 'cancel_deactivation', stop_audit_id: stop }
      : null;
  const extendSelection: InactiveStatusRepairSelection | null =
    mode === 'inactive' && has('extend_to_date') && ISO_DAY.test(endOn)
      ? { operation: 'extend_to_date', stop_audit_id: stop, end_on: endOn }
      : null;
  const qualifySelection: InactiveStatusRepairSelection | null =
    mode === 'classified' && zoneId != null
      ? { operation: 'qualify_active', stop_audit_id: stop, zone_id: zoneId }
      : null;
  const needed = [
    pairSelection,
    cancelSelection,
    extendSelection,
    qualifySelection,
  ].filter((selection): selection is InactiveStatusRepairSelection =>
    Boolean(selection),
  );
  const neededKey = needed.map(selectionKey).join('|');
  const selected =
    mode === 'pair'
      ? pairSelection
      : mode === 'classified'
        ? qualifySelection
        : choice === 'cancel_deactivation'
          ? cancelSelection
          : choice === 'extend_to_date'
            ? extendSelection
            : null;
  const entryOf = (selection: InactiveStatusRepairSelection | null) =>
    selection ? entries[selectionKey(selection)] : undefined;
  const previewOf = (selection: InactiveStatusRepairSelection | null) => {
    const entry = entryOf(selection);
    return entry?.state === 'ready' ? entry.preview : null;
  };
  const selectedEntry = entryOf(selected);
  const selectedPreview = previewOf(selected);

  useEffect(
    () => () => {
      for (const controller of inFlight.current.values()) controller.abort();
      inFlight.current.clear();
    },
    [],
  );

  // biome-ignore lint/correctness/useExhaustiveDependencies: neededKey identifies the selections; entries gates repeats.
  useEffect(() => {
    for (const selection of needed) {
      const key = selectionKey(selection);
      if (entries[key] || inFlight.current.has(key)) continue;
      const controller = new AbortController();
      const started = generation.current;
      const isCurrent = () =>
        mounted.current &&
        !controller.signal.aborted &&
        started === generation.current;
      inFlight.current.set(key, controller);
      setEntries((current) => ({ ...current, [key]: { state: 'loading' } }));
      fetchRepairPreview(boxId, selection, controller.signal)
        .then((preview) => {
          if (isCurrent())
            setEntries((current) => ({
              ...current,
              [key]: { state: 'ready', preview },
            }));
        })
        .catch((error: unknown) => {
          if (!isCurrent()) return;
          const refusal = parseRepairRefusal(error);
          setEntries((current) => ({
            ...current,
            [key]: refusal
              ? { state: 'refused', refusal }
              : { state: 'failed' },
          }));
        })
        .finally(() => {
          if (inFlight.current.get(key) === controller)
            inFlight.current.delete(key);
        });
    }
  }, [neededKey, entries, boxId]);

  function reloadPreviews() {
    generation.current += 1;
    for (const controller of inFlight.current.values()) controller.abort();
    inFlight.current.clear();
    setEntries({});
  }

  const inactiveToday =
    mode === 'inactive'
      ? inactiveTodayTimeline(
          event,
          previewOf(cancelSelection) ?? previewOf(extendSelection),
        )
      : null;
  const knownLocation = inactiveToday?.segments[0].location ?? null;

  // INVARIANT: The sentence must be true. Only the preview knows whether the
  // repair deletes the reactivation movement (a pair at the same location).
  const pairPreview = previewOf(pairSelection);
  const keptNote =
    mode === 'pair' && !pairPreview
      ? null
      : pairPreview?.movements.some(
            (row) => row.role === 'reactivation' && row.effect === 'removed',
          )
        ? 'boxLifecycleRepairRecordsKeptNote'
        : 'boxLifecycleRepairKeptNote';

  // INVARIANT: A stale preview means the event was repaired or changed: no
  // choice is left, so only the reason and a way out remain.
  const unavailable = Object.values(entries).some(
    (entry) =>
      entry.state === 'refused' &&
      entry.refusal.code === 'inactive_repair_stale',
  );
  const canApply =
    !isBusy && !unavailable && selected != null && selectedPreview != null;
  const closeButtonRef = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    if (unavailable) closeButtonRef.current?.focus();
  }, [unavailable]);

  async function handleSubmit(formEvent: FormEvent<HTMLFormElement>) {
    formEvent.preventDefault();
    if (!canApply || !selected || !selectedPreview) return;
    const payload: InactiveStatusRepairApplyPayload = {
      ...selected,
      expected_fingerprint: selectedPreview.fingerprint,
    };
    await submit(async () => {
      setApplyMessage(null);
      try {
        const receipt = await onApply(payload);
        if (!mounted.current) return;
        if (
          receipt.stop_audit_id !== payload.stop_audit_id ||
          receipt.operation !== payload.operation
        )
          throw new Error('Unexpected inactive status repair receipt.');
        onApplied();
      } catch (error: unknown) {
        if (!mounted.current) return;
        const refusal = parseRepairRefusal(error);
        setApplyMessage(repairRefusalMessage(refusal, t));
        // INVARIANT: A changed history is never applied silently; the Admin
        // reviews the reloaded preview and its new fingerprint first.
        if (refusal?.code === 'inactive_repair_stale') reloadPreviews();
      }
    });
  }

  const previewMessage = (() => {
    if (!selectedEntry || selectedEntry.state === 'ready') return null;
    if (selectedEntry.state === 'loading') return t('loading');
    if (selectedEntry.state === 'failed') return t('commonRequestFailed');
    return selectedEntry.refusal.code === 'inactive_repair_stale'
      ? t('boxLifecycleRepairUnavailableError')
      : repairRefusalMessage(selectedEntry.refusal, t);
  })();
  // A refused or failed preview outranks the apply message: after a stale
  // apply, the reloaded preview may say the repair is no longer possible.
  const previewBlocks =
    selectedEntry?.state === 'refused' || selectedEntry?.state === 'failed';
  const message = unavailable
    ? t('boxLifecycleRepairUnavailableError')
    : isBusy
      ? t('saving')
      : previewBlocks
        ? previewMessage
        : (applyMessage ?? previewMessage);
  const isError =
    unavailable ||
    (!isBusy &&
      (applyMessage != null ||
        selectedEntry?.state === 'refused' ||
        selectedEntry?.state === 'failed'));

  const title = {
    pair: 'boxLifecycleRepairPairTitle',
    inactive: 'boxLifecycleRepairInactiveTitle',
    classified: 'boxLifecycleRepairClassifiedTitle',
  }[mode] as Parameters<Translator>[0];
  const submitLabel =
    mode === 'pair'
      ? t('boxLifecycleRepairRemoveSubmit')
      : mode === 'inactive' && choice === 'extend_to_date'
        ? t('boxLifecycleRepairDateSubmit')
        : t('boxLifecycleRepairActivateSubmit');
  // Every label the button can take keeps its place, so the button width,
  // and the buttons beside it, never change when the choice changes.
  const submitLabels =
    mode === 'inactive' && choices.includes('extend_to_date')
      ? [
          t('boxLifecycleRepairActivateSubmit'),
          t('boxLifecycleRepairDateSubmit'),
        ]
      : [submitLabel];

  const availableZones = useMemo(
    () =>
      zones
        .filter((zone) => zone.is_active)
        .sort((first, second) =>
          first.name.localeCompare(second.name, 'fr', {
            numeric: true,
            sensitivity: 'base',
          }),
        ),
    [zones],
  );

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
          aria-busy={isBusy}
          className={`box-dialog ${styles.dialog}`}
          role="dialog"
          aria-modal="true"
          aria-labelledby={titleId}
          onMouseDown={(mouseEvent) => mouseEvent.stopPropagation()}
        >
          <header className="box-dialog-heading">
            <div>
              <h2 id={titleId}>{t(title)}</h2>
            </div>
            {unavailable ? null : (
              <button
                ref={initialFocusRef}
                className="icon-button box-dialog-close"
                type="button"
                aria-label={t('close')}
                title={t('close')}
                disabled={isBusy}
                onClick={close}
              >
                <X aria-hidden="true" size={19} />
              </button>
            )}
          </header>

          <form className="box-dialog-form" onSubmit={handleSubmit}>
            <div className="box-dialog-body">
              {unavailable ? (
                <p
                  className={`inline-error ${styles.unavailable}`}
                  role="alert"
                >
                  {message}
                </p>
              ) : null}

              {mode === 'pair' && !unavailable ? (
                <PairBody
                  event={event}
                  preview={previewOf(pairSelection)}
                  t={t}
                />
              ) : null}

              {mode === 'inactive' && !unavailable ? (
                <>
                  {inactiveToday ? (
                    <StatusTimeline
                      caption={t('boxLifecycleRepairToday')}
                      timeline={inactiveToday}
                      t={t}
                    />
                  ) : null}
                  <fieldset
                    className={styles.choices}
                    aria-labelledby={titleId}
                    disabled={isBusy}
                  >
                    {choices.map((operation) => {
                      const preview =
                        operation === 'cancel_deactivation'
                          ? previewOf(cancelSelection)
                          : previewOf(extendSelection);
                      const label =
                        operation === 'cancel_deactivation'
                          ? t('boxLifecycleRepairMistakeChoice')
                          : t('boxLifecycleRepairLaterStopChoice');
                      return (
                        <div
                          key={operation}
                          className={styles.choice}
                          data-selected={choice === operation || undefined}
                        >
                          <label className={styles.choiceLabel}>
                            <input
                              type="radio"
                              name={`${id}-choice`}
                              value={operation}
                              checked={choice === operation}
                              onChange={() => {
                                setChoice(operation);
                                setApplyMessage(null);
                              }}
                            />
                            <span className={styles.choiceTitle}>{label}</span>
                          </label>
                          <StatusTimeline
                            caption={t('boxLifecycleRepairAfter')}
                            timeline={
                              operation === 'cancel_deactivation'
                                ? keepActiveTimeline(preview, knownLocation)
                                : laterStopTimeline(preview, knownLocation)
                            }
                            t={t}
                          />
                          {operation === 'extend_to_date' ? (
                            <label className="box-lifecycle-field">
                              <span>
                                {t('boxLifecycleRepairLastTrackedDay')}
                              </span>
                              <input
                                type="date"
                                value={endOn}
                                required={choice === 'extend_to_date'}
                                aria-describedby={
                                  choice === 'extend_to_date'
                                    ? messageId
                                    : undefined
                                }
                                onFocus={() => setChoice('extend_to_date')}
                                onChange={(changeEvent) => {
                                  setChoice('extend_to_date');
                                  setApplyMessage(null);
                                  setEndOn(changeEvent.target.value);
                                }}
                              />
                            </label>
                          ) : null}
                        </div>
                      );
                    })}
                  </fieldset>
                </>
              ) : null}

              {mode === 'classified' && !unavailable ? (
                <>
                  <ClassifiedTimelines
                    event={event}
                    preview={previewOf(qualifySelection)}
                    t={t}
                  />
                  <label className="box-lifecycle-field">
                    <span>{t('zoneLabel')}</span>
                    <select
                      value={zoneId ?? ''}
                      required
                      disabled={isBusy}
                      aria-describedby={messageId}
                      onChange={(changeEvent) => {
                        setApplyMessage(null);
                        setZoneId(
                          changeEvent.target.value
                            ? Number(changeEvent.target.value)
                            : null,
                        );
                      }}
                    >
                      <option value="">{t('commonChooseLocation')}</option>
                      {availableZones.map((zone) => (
                        <option key={zone.id} value={zone.id}>
                          {zone.name}
                        </option>
                      ))}
                    </select>
                  </label>
                </>
              ) : null}

              {unavailable ? null : (
                <p className={styles.kept}>
                  {keptNote ? (
                    <>
                      <ShieldCheck aria-hidden="true" size={20} />
                      <span>{t(keptNote)}</span>
                    </>
                  ) : null}
                </p>
              )}
            </div>

            <footer className={`box-dialog-actions ${styles.footer}`}>
              {unavailable ? (
                <button
                  ref={closeButtonRef}
                  className="secondary-button"
                  type="button"
                  onClick={close}
                >
                  {t('close')}
                </button>
              ) : (
                <>
                  {/* Reserved beside the buttons: a status or refusal never moves them. */}
                  <div className={styles.message} id={messageId}>
                    {message ? (
                      <p
                        className={isError ? 'inline-error' : undefined}
                        role={isError ? 'alert' : 'status'}
                      >
                        {message}
                      </p>
                    ) : null}
                    {selectedEntry?.state === 'failed' && !isBusy ? (
                      <button
                        type="button"
                        className="secondary-button"
                        onClick={reloadPreviews}
                      >
                        {t('commonTryAgain')}
                      </button>
                    ) : null}
                  </div>
                  <div className={styles.buttons}>
                    <button
                      className="secondary-button"
                      type="button"
                      disabled={isBusy}
                      onClick={close}
                    >
                      {t('cancel')}
                    </button>
                    <button
                      className="primary-button"
                      type="submit"
                      disabled={!canApply}
                      aria-describedby={messageId}
                    >
                      <span className={styles.submitLabels}>
                        {submitLabels.map((label) => (
                          <span
                            key={label}
                            aria-hidden={
                              label === submitLabel ? undefined : 'true'
                            }
                            data-shown={label === submitLabel || undefined}
                          >
                            {label}
                          </span>
                        ))}
                      </span>
                    </button>
                  </div>
                </>
              )}
            </footer>
          </form>
        </section>
      </div>
    </ModalPortal>
  );
}

function PairBody({
  event,
  preview,
  t,
}: {
  event: InactiveStatusRepairEvent;
  preview: InactiveStatusRepairPreview | null;
  t: Translator;
}) {
  const timelines = preview
    ? pairTimelines(event, preview)
    : {
        today: {
          segments: [
            { status: 'active' as const },
            { status: 'stopped' as const },
            { status: 'active' as const },
          ],
          changes: [event.date, null],
        },
        after: { segments: [{ status: 'active' as const }], changes: [] },
      };
  const restart = preview ? reactivationMovement(preview) : null;
  const move =
    restart?.effect === 'reclassified' && restart.after ? restart.after : null;
  return (
    <>
      <StatusTimeline
        caption={t('boxLifecycleRepairToday')}
        timeline={timelines.today}
        pendingLabel={missing}
        t={t}
      />
      <StatusTimeline
        caption={t('boxLifecycleRepairAfter')}
        timeline={timelines.after}
        pendingLabel={missing}
        t={t}
      />
      {move ? (
        <p className={styles.note}>
          {t('boxLifecycleRepairMoveKeptNote')
            .replace('{date}', formatDisplayDate(move.date))
            .replace('{from}', move.from_location?.name ?? missing)
            .replace('{to}', move.to_location?.name ?? missing)}
        </p>
      ) : null}
    </>
  );
}

function ClassifiedTimelines({
  event,
  preview,
  t,
}: {
  event: InactiveStatusRepairEvent;
  preview: InactiveStatusRepairPreview | null;
  t: Translator;
}) {
  const timelines = classifiedTimelines(event, preview);
  return (
    <>
      <StatusTimeline
        caption={t('boxLifecycleRepairToday')}
        timeline={timelines.today}
        t={t}
      />
      <StatusTimeline
        caption={t('boxLifecycleRepairAfter')}
        timeline={timelines.after}
        pendingLabel={null}
        t={t}
      />
    </>
  );
}
