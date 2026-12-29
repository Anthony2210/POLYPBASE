import { ShieldCheck, X } from 'lucide-react';
import {
  type FormEvent,
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
} from 'react';

import useMutationDialog from '../hooks/useMutationDialog';
import type { Translator } from '../i18n';
import type { BoxDetail } from '../types';
import { formatDisplayDate } from '../utils/dateFormat';
import {
  parseRepairRefusal,
  type InactiveStatusRepairRefusal,
} from '../utils/inactiveStatusRepair';
import {
  fetchRemovalPreview,
  isRemovalReceipt,
  isUnknownRemovalResult,
  MOVEMENT_REMOVAL_REASON_MAX_LENGTH,
  movementIsGone,
  removalOutcome,
  removalRefusalMessage,
  removalTimelines,
  type MovementRemovalAttempt,
  type MovementRemovalPayload,
  type MovementRemovalPreview,
  type MovementRemovalReceipt,
} from '../utils/movementRemoval';
import ModalPortal from './ModalPortal';
import StatusTimeline from './StatusTimeline';
import styles from './MovementRemovalDialog.module.css';

type PreviewEntry =
  | { state: 'loading' }
  | { state: 'ready'; preview: MovementRemovalPreview }
  | { state: 'refused'; refusal: InactiveStatusRepairRefusal }
  | { state: 'failed' };

export type MovementRemovalDialogProps = {
  boxId: number;
  boxCode: string;
  movementId: number;
  /** The movement's Paris day from the history row, until a preview dates it. */
  date: string | null;
  t: Translator;
  onApply: (payload: MovementRemovalPayload) => Promise<MovementRemovalReceipt>;
  /** The removal is done: confirmed by its receipt or by a fresh read of the box. */
  onApplied: () => void;
  onClose: () => void;
  /** Reads the box again, and publishes it, when an apply has no known result. */
  onReadBox: () => Promise<BoxDetail>;
  /** A request sent earlier for this movement whose result is still unknown. */
  pendingRequest?: MovementRemovalAttempt | null;
  /**
   * Keeps, or forgets with null, the request whose result is not known yet.
   * Called before every send: the parent settles that request with Django's
   * answer even once this dialog is gone.
   */
  onPendingRequest: (attempt: MovementRemovalAttempt | null) => void;
};

/**
 * Confirms the removal of one movement from the server preview.
 *
 * What is removed, and where the box is afterwards, come from the preview of
 * this exact movement; Apply sends that preview's fingerprint. A refusal shows
 * its reason with only a Close button, and a changed history asks to reload
 * the preview. Nothing here is ever forced. The parent unmounts the dialog
 * when the box, institution or role changes, so a late answer is dropped.
 *
 * An apply without a readable answer may still have been written. The dialog
 * then reads the box again: a box without the movement finishes as a success;
 * otherwise the result stays unknown and a retry sends the very same request,
 * which Django replays without writing twice. The parent keeps that request
 * across a close and reopen. Until it is settled, the dialog is in retry mode:
 * it shows the plan that request was built from and never reads a fresh one.
 */
export default function MovementRemovalDialog({
  boxId,
  boxCode,
  movementId,
  date,
  t,
  onApply,
  onApplied,
  onClose,
  onReadBox,
  pendingRequest = null,
  onPendingRequest,
}: MovementRemovalDialogProps) {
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

  const [entry, setEntry] = useState<PreviewEntry>({ state: 'loading' });
  const [applyRefusal, setApplyRefusal] =
    useState<InactiveStatusRepairRefusal | null>(null);
  const [applyFailed, setApplyFailed] = useState(false);
  const [stale, setStale] = useState(false);
  const [reason, setReason] = useState('');
  const [attempt, setAttempt] = useState(0);
  // The last preview read dates the title, also while a reload is pending.
  const [previewDate, setPreviewDate] = useState<string | null>(
    pendingRequest?.preview.removed_movements[0].date ?? null,
  );
  // INVARIANT: Once sent without a known result, the request is never rebuilt:
  // the same fingerprint and reason go again, or nothing does.
  const [sent, setSent] = useState<MovementRemovalAttempt | null>(
    pendingRequest,
  );
  // A reopened request reads no fresh preview until Django settles it.
  const [reopened] = useState(pendingRequest != null);
  const [result, setResult] = useState<'idle' | 'checking' | 'unknown'>(
    pendingRequest ? 'checking' : 'idle',
  );

  function remember(attempt: MovementRemovalAttempt | null) {
    setSent(attempt);
    onPendingRequest(attempt);
  }

  /** Reads the box again; true once the removal is known to be done. */
  async function settleUnknown() {
    setResult('checking');
    try {
      const detail = await onReadBox();
      if (!mounted.current) return true;
      if (movementIsGone(detail, boxId, movementId)) {
        remember(null);
        onApplied();
        return true;
      }
    } catch {
      // Still unknown: a failed read proves nothing either way.
    }
    if (mounted.current) setResult('unknown');
    return false;
  }

  // biome-ignore lint/correctness/useExhaustiveDependencies: Runs once, for a request reopened without a known result.
  useEffect(() => {
    if (pendingRequest) void settleUnknown();
  }, []);

  // biome-ignore lint/correctness/useExhaustiveDependencies: attempt restarts the read on purpose.
  useEffect(() => {
    if (reopened && attempt === 0) return;
    const controller = new AbortController();
    setEntry({ state: 'loading' });
    fetchRemovalPreview(boxId, movementId, controller.signal)
      .then((preview) => {
        if (!mounted.current || controller.signal.aborted) return;
        setEntry({ state: 'ready', preview });
        setPreviewDate(preview.removed_movements[0].date);
      })
      .catch((error: unknown) => {
        if (!mounted.current || controller.signal.aborted) return;
        const refusal = parseRepairRefusal(error);
        setEntry(refusal ? { state: 'refused', refusal } : { state: 'failed' });
      });
    return () => controller.abort();
  }, [boxId, movementId, attempt]);

  const reload = useCallback(() => {
    setStale(false);
    setApplyFailed(false);
    setApplyRefusal(null);
    setAttempt((value) => value + 1);
  }, []);

  const preview = entry.state === 'ready' ? entry.preview : null;
  // INVARIANT: A refusal from the preview or from apply leaves no choice:
  // the dialog keeps only the reason and a way out.
  const refusal =
    applyRefusal ?? (entry.state === 'refused' ? entry.refusal : null);
  const canApply =
    !isBusy &&
    !stale &&
    !refusal &&
    result !== 'checking' &&
    (sent != null || preview != null);

  async function handleSubmit(formEvent: FormEvent<HTMLFormElement>) {
    formEvent.preventDefault();
    if (!canApply) return;
    const request: MovementRemovalAttempt | null =
      sent ??
      (preview
        ? {
            payload: {
              expected_fingerprint: preview.fingerprint,
              reason: reason.trim(),
            },
            preview,
          }
        : null);
    if (!request) return;
    const { payload } = request;
    await submit(async () => {
      setApplyFailed(false);
      // INVARIANT: The request is kept outside the dialog before it is sent,
      // so an answer lost after the dialog closed still leaves a retry.
      onPendingRequest(request);
      try {
        const receipt = await onApply(payload);
        if (!mounted.current) return;
        if (!isRemovalReceipt(receipt, boxId, movementId))
          throw new Error('Unexpected movement removal receipt.');
        remember(null);
        onApplied();
      } catch (error: unknown) {
        if (!mounted.current) return;
        if (isUnknownRemovalResult(error)) {
          remember(request);
          await settleUnknown();
          return;
        }
        // Django answered: this request is settled and is not kept.
        remember(null);
        setResult('idle');
        const parsed = parseRepairRefusal(error);
        // INVARIANT: A changed history is never applied silently; the Admin
        // reloads the preview and reviews its new fingerprint first.
        if (parsed?.code === 'movement_removal_stale') setStale(true);
        else if (parsed) setApplyRefusal(parsed);
        else setApplyFailed(true);
      }
    });
  }

  // INVARIANT: In retry mode the dialog shows only the plan of the request it
  // resends; a fresh preview appears once Django has settled that request.
  const shown = sent ? sent.preview : preview;
  const count = shown?.removed_movements.length ?? 1;
  const submitLabel = sent
    ? t('commonRetry')
    : count > 1
      ? t('movementRemovalSubmitMany').replace('{count}', String(count))
      : t('movementRemovalAction');
  // Every label keeps its place so the preview never resizes the buttons.
  const submitLabels = [
    ...new Set([
      t('movementRemovalAction'),
      t('movementRemovalSubmitMany').replace('{count}', '2'),
      t('commonRetry'),
      submitLabel,
    ]),
  ];
  const message =
    result === 'checking'
      ? t('movementRemovalCheckingNote')
      : isBusy
        ? t('saving')
        : stale
          ? t('movementRemovalStaleError')
          : result === 'unknown'
            ? t('movementRemovalUnknownNote')
            : applyFailed || entry.state === 'failed'
              ? t('commonRequestFailed')
              : entry.state === 'loading'
                ? t('loading')
                : null;
  const isError =
    !isBusy &&
    result === 'idle' &&
    (stale || applyFailed || entry.state === 'failed');
  const timelines = shown ? removalTimelines(shown) : null;
  const outcome = shown ? removalOutcome(shown, t) : null;
  const titleDate = previewDate ?? date;
  const dateLabel = titleDate ? formatDisplayDate(titleDate) : '—';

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
          aria-describedby={refusal ? messageId : undefined}
          onMouseDown={(mouseEvent) => mouseEvent.stopPropagation()}
        >
          <header className="box-dialog-heading">
            <div>
              <h2 id={titleId}>
                {refusal
                  ? t('movementRemovalRefusedTitle')
                  : t('movementRemovalTitle').replace('{date}', dateLabel)}
              </h2>
              <p className={styles.code}>{boxCode}</p>
            </div>
            {refusal ? null : (
              <button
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

          {refusal ? (
            <>
              <div className="box-dialog-body">
                <p id={messageId} className={styles.refusal} role="alert">
                  {removalRefusalMessage(refusal, t)}
                </p>
              </div>
              <footer className={`box-dialog-actions ${styles.footer}`}>
                <button
                  ref={initialFocusRef}
                  className="secondary-button"
                  type="button"
                  onClick={close}
                >
                  {t('close')}
                </button>
              </footer>
            </>
          ) : (
            <form className="box-dialog-form" onSubmit={handleSubmit}>
              <div className="box-dialog-body">
                <StatusTimeline
                  caption={t('auditPrevious')}
                  timeline={
                    timelines?.before ?? {
                      segments: [{ status: 'unknown' }],
                      changes: [],
                    }
                  }
                  labels="location"
                  pendingLabel={null}
                  t={t}
                />
                <StatusTimeline
                  caption={t('auditNew')}
                  timeline={
                    timelines?.after ?? {
                      segments: [{ status: 'unknown' }],
                      changes: [],
                    }
                  }
                  labels="location"
                  pendingLabel={null}
                  t={t}
                />
                {/* Reserved while the preview loads, so the text never jumps. */}
                <p className={styles.outcome}>{outcome}</p>
                <p className={styles.kept}>
                  <ShieldCheck aria-hidden="true" size={20} />
                  <span>{t('movementRemovalKeptNote')}</span>
                </p>
                <label className="box-lifecycle-field">
                  <span>{t('movementRemovalReason')}</span>
                  <textarea
                    rows={2}
                    value={sent ? sent.payload.reason : reason}
                    maxLength={MOVEMENT_REMOVAL_REASON_MAX_LENGTH}
                    disabled={isBusy || sent != null}
                    onChange={(event) => setReason(event.target.value)}
                  />
                </label>
              </div>

              <footer className={`box-dialog-actions ${styles.footer}`}>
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
                  {(stale ||
                    entry.state === 'failed' ||
                    (applyFailed && !preview)) &&
                  !isBusy ? (
                    <button
                      type="button"
                      className="secondary-button"
                      onClick={reload}
                    >
                      {t('reloadAction')}
                    </button>
                  ) : null}
                </div>
                <div className={styles.buttons}>
                  <button
                    ref={initialFocusRef}
                    className="secondary-button"
                    type="button"
                    disabled={isBusy}
                    onClick={close}
                  >
                    {t('cancel')}
                  </button>
                  <button
                    className="danger-button"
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
              </footer>
            </form>
          )}
        </section>
      </div>
    </ModalPortal>
  );
}
