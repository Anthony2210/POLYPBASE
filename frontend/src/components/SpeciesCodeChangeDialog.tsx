import {
  type FormEvent,
  type MutableRefObject,
  useEffect,
  useRef,
  useState,
} from 'react';

import { ApiError, apiGet } from '../api/client';
import useMutationDialog from '../hooks/useMutationDialog';
import type { TranslationKey, Translator } from '../i18n';
import {
  LOCATION_CODE_PATTERN,
  normalizeSpeciesCode,
} from '../utils/speciesCatalog';
import {
  type PendingSpeciesCodeChangeAttempt,
  type SpeciesCodeChangeApplied,
  type SpeciesCodeChangeBlocker,
  type SpeciesCodeChangePreview,
  createSpeciesCodeChangeRequestId,
  executeSpeciesCodeChangeAttempt,
  extractSpeciesCodeChangeConflict,
  formatBoxCount,
  formatSpeciesCodeChangeBlockers,
  formatSpeciesCodeChangeWarnings,
  formatStrainCount,
  getInFlightSpeciesCodeChangeAttempt,
  isUncertainSpeciesCodeChangeError,
  readPendingSpeciesCodeChangeAttempt,
  speciesCodeChangePreviewPath,
} from '../utils/speciesCodeChange';
import { fillTemplate } from '../utils/template';
import ModalPortal from './ModalPortal';
import PolypbaseIcon from './PolypbaseIcon';
import styles from './SpeciesCodeChangeDialog.module.css';

const MAX_VISIBLE_ITEMS = 4;

type PreviewNotice = {
  message: string;
  action?: 'retry-preview' | 'reload';
};

type ApplyNotice = {
  message: string;
  action?: 'retry-apply' | 'reload';
};

export default function SpeciesCodeChangeDialog({
  organizationId,
  profileId,
  speciesName,
  currentCode,
  initialProposedCode,
  t,
  onClose,
  onApplied,
  onReload,
}: {
  organizationId: number;
  profileId: number;
  speciesName: string;
  currentCode: string | null;
  initialProposedCode?: string;
  t: Translator;
  onClose: () => void;
  onApplied: (applied: SpeciesCodeChangeApplied) => void;
  onReload: () => void;
}) {
  const initialPending = readPendingSpeciesCodeChangeAttempt(
    organizationId,
    profileId,
  );
  const initialCode = initialPending
    ? initialPending.proposed_code
    : initialProposedCode
      ? normalizeSpeciesCode(initialProposedCode)
      : '';

  const [proposedCode, setProposedCode] = useState(initialCode);
  const [fieldError, setFieldError] = useState<TranslationKey | null>(null);
  const [isPreviewLoading, setIsPreviewLoading] = useState(false);
  const [preview, setPreview] = useState<SpeciesCodeChangePreview | null>(null);
  const [previewNotice, setPreviewNotice] = useState<PreviewNotice | null>(
    null,
  );
  const [applyNotice, setApplyNotice] = useState<ApplyNotice | null>(null);
  const [applyBlockers, setApplyBlockers] = useState<
    SpeciesCodeChangeBlocker[] | null
  >(null);
  const [showAllItems, setShowAllItems] = useState(false);
  const [pendingAttempt, setPendingAttempt] =
    useState<PendingSpeciesCodeChangeAttempt | null>(initialPending);
  const [isAttachingInFlight, setIsAttachingInFlight] = useState(() =>
    Boolean(getInFlightSpeciesCodeChangeAttempt(organizationId, profileId)),
  );

  const previewGenerationRef = useRef(0);
  const previewAbortRef = useRef<AbortController | null>(null);
  const isMountedRef = useRef(true);
  const onAppliedRef = useRef(onApplied);
  onAppliedRef.current = onApplied;

  const inputRef = useRef<HTMLInputElement | null>(null);
  const { dialogRef, initialFocusRef, isBusy, close, submit } =
    useMutationDialog<HTMLElement>(isAttachingInFlight, onClose);

  useEffect(() => {
    isMountedRef.current = true;
    return () => {
      isMountedRef.current = false;
      previewAbortRef.current?.abort();
    };
  }, []);

  // Re-attach if the dialog closed/resized while an apply request was still in flight.
  // biome-ignore lint/correctness/useExhaustiveDependencies: attach once on mount to any already running apply request for this profile.
  useEffect(() => {
    const inFlight = getInFlightSpeciesCodeChangeAttempt(
      organizationId,
      profileId,
    );
    if (!inFlight) return;
    setIsAttachingInFlight(true);
    inFlight.then(
      (applied) => {
        if (!isMountedRef.current) return;
        setIsAttachingInFlight(false);
        setPendingAttempt(null);
        onAppliedRef.current(applied);
      },
      (error: unknown) => {
        if (!isMountedRef.current) return;
        setIsAttachingInFlight(false);
        handleApplyFailure(
          error,
          readPendingSpeciesCodeChangeAttempt(organizationId, profileId)
            ?.proposed_code ?? initialCode,
        );
      },
    );
  }, [organizationId, profileId]);

  // If opened prefilled (e.g. from the WoRMS suggestion) with no pending recovery,
  // load the read-only preview immediately; never apply anything automatically.
  // biome-ignore lint/correctness/useExhaustiveDependencies: one read-only preview when opened prefilled.
  useEffect(() => {
    if (
      initialPending ||
      !initialProposedCode ||
      !LOCATION_CODE_PATTERN.test(normalizeSpeciesCode(initialProposedCode))
    ) {
      return;
    }
    void loadPreview(normalizeSpeciesCode(initialProposedCode));
  }, []);

  function previewFailure(error: unknown): PreviewNotice | null {
    if (error instanceof ApiError) {
      if (error.status === 403) {
        return { message: t('speciesCodeChangeForbidden') };
      }
      if (error.status === 404) {
        return { message: t('speciesDetailNotFound'), action: 'reload' };
      }
      if (
        error.status === 400 &&
        error.data &&
        typeof error.data === 'object'
      ) {
        const errors = (error.data as { proposed_code?: unknown })
          .proposed_code;
        if (Array.isArray(errors) && errors.length > 0) {
          setFieldError('speciesCodeChangeCodeFormatError');
          return null;
        }
      }
    }
    return {
      message: t('speciesCodeChangePreviewError'),
      action: 'retry-preview',
    };
  }

  async function loadPreview(code: string) {
    previewAbortRef.current?.abort();
    const controller = new AbortController();
    previewAbortRef.current = controller;
    const generation = ++previewGenerationRef.current;

    setFieldError(null);
    setPreviewNotice(null);
    setApplyBlockers(null);
    setShowAllItems(false);
    setIsPreviewLoading(true);

    try {
      const result = await apiGet<SpeciesCodeChangePreview>(
        speciesCodeChangePreviewPath(profileId, code),
        { cache: 'no-store', signal: controller.signal },
      );
      if (!isMountedRef.current || generation !== previewGenerationRef.current)
        return;
      setPreview(result);
    } catch (error) {
      if (
        controller.signal.aborted ||
        !isMountedRef.current ||
        generation !== previewGenerationRef.current
      ) {
        return;
      }
      setPreview(null);
      setPreviewNotice(previewFailure(error));
    } finally {
      if (isMountedRef.current && generation === previewGenerationRef.current) {
        setIsPreviewLoading(false);
      }
    }
  }

  function handleCodeChange(rawValue: string) {
    const normalized = normalizeSpeciesCode(rawValue);
    setProposedCode(normalized);
    setPreviewNotice(null);
    setApplyNotice(null);
    setApplyBlockers(null);
    setShowAllItems(false);
    // Editing the code always invalidates any preview currently on screen.
    previewAbortRef.current?.abort();
    previewGenerationRef.current += 1;
    setPreview(null);

    if (normalized.length === 0) {
      setFieldError(null);
      setIsPreviewLoading(false);
      return;
    }

    if (/[^A-Z]/.test(normalized)) {
      setFieldError('speciesCodeChangeCodeFormatError');
      setIsPreviewLoading(false);
      return;
    }

    if (normalized.length < 3) {
      setFieldError(null);
      setIsPreviewLoading(false);
      return;
    }

    setFieldError(null);
    void loadPreview(normalized);
  }

  function handleApplyFailure(error: unknown, codeForRefresh: string) {
    if (isUncertainSpeciesCodeChangeError(error)) {
      const stored = readPendingSpeciesCodeChangeAttempt(
        organizationId,
        profileId,
      );
      setPendingAttempt(stored);
      setApplyNotice(null);
      return;
    }
    setPendingAttempt(null);

    if (error instanceof ApiError) {
      if (error.status === 403) {
        setApplyNotice({ message: t('speciesCatalogActionForbidden') });
        return;
      }
      if (error.status === 404) {
        setApplyNotice({
          message: t('speciesDetailNotFound'),
          action: 'reload',
        });
        return;
      }
      if (error.status === 409) {
        const { code, blockers } = extractSpeciesCodeChangeConflict(error);
        if (
          code === 'species_code_change_plan_changed' ||
          code === 'species_code_change_plan_incomplete'
        ) {
          // Never re-apply silently: invalidate and show the new preview.
          setPreview(null);
          setApplyBlockers(null);
          setApplyNotice({ message: t('speciesCodeChangePlanChangedError') });
          if (LOCATION_CODE_PATTERN.test(codeForRefresh)) {
            void loadPreview(codeForRefresh);
          }
          return;
        }
        if (code === 'species_code_change_blocked') {
          setApplyNotice(null);
          setApplyBlockers(
            blockers.length > 0
              ? blockers
              : [{ code: 'species_code_change_blocked' }],
          );
          return;
        }
        if (code === 'species_code_change_busy') {
          setApplyNotice({
            message: t('speciesCodeChangeBusyError'),
            action: 'retry-apply',
          });
          return;
        }
        setPreview(null);
        setApplyBlockers(null);
        setApplyNotice({ message: t('speciesCodeChangeApplyError') });
        if (LOCATION_CODE_PATTERN.test(codeForRefresh)) {
          void loadPreview(codeForRefresh);
        }
        return;
      }
    }

    setApplyNotice({ message: t('speciesCodeChangeApplyError') });
  }

  function runApply(attempt: PendingSpeciesCodeChangeAttempt) {
    setApplyNotice(null);
    setApplyBlockers(null);
    void submit(async () => {
      try {
        const applied = await executeSpeciesCodeChangeAttempt(attempt);
        if (!isMountedRef.current) return;
        setPendingAttempt(null);
        onAppliedRef.current(applied);
      } catch (error) {
        if (!isMountedRef.current) return;
        handleApplyFailure(error, attempt.proposed_code);
      }
    });
  }

  function handleConfirm() {
    if (
      isBusy ||
      isPreviewLoading ||
      !preview ||
      !preview.feasible ||
      preview.blockers.length > 0 ||
      applyBlockers !== null ||
      pendingAttempt !== null
    ) {
      return;
    }
    const attempt: PendingSpeciesCodeChangeAttempt = {
      version: 1,
      organizationId,
      profileId,
      request_id: createSpeciesCodeChangeRequestId(),
      proposed_code: preview.proposed_code,
      expected_plan_fingerprint: preview.plan_fingerprint,
      current_code: preview.current_code ?? currentCode,
      status: 'pending',
    };
    runApply(attempt);
  }

  function handleFormSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (pendingAttempt) return;
    if (canConfirm) {
      handleConfirm();
    }
  }

  function handleResendPending() {
    if (isBusy || !pendingAttempt) return;
    runApply(pendingAttempt);
  }

  const effectiveBlockers =
    applyBlockers ??
    (preview && (!preview.feasible || preview.blockers.length > 0)
      ? preview.blockers
      : null);
  const isBlocked = effectiveBlockers !== null;
  const isFeasiblePreview =
    preview?.feasible === true &&
    preview.blockers.length === 0 &&
    applyBlockers === null &&
    pendingAttempt === null;
  const canConfirm =
    isFeasiblePreview &&
    !isPreviewLoading &&
    !isBusy &&
    pendingAttempt === null;

  // Reversing AAA -> DEF -> AAA is blocked by box_namespace_reserved when any
  // strain is renamed, and also by box_local_id_historically_reserved when any
  // box is renamed. When 0 strains and 0 boxes change, no reservation is saved.
  const permanentNoticeKey: TranslationKey | null =
    isFeasiblePreview && preview
      ? preview.summary.boxes_to_rename > 0
        ? 'speciesCodeChangePermanentBoxesNotice'
        : preview.summary.strains_to_rename > 0
          ? 'speciesCodeChangePermanentStrainsNotice'
          : null
      : null;

  const formattedBlockers = effectiveBlockers
    ? formatSpeciesCodeChangeBlockers(
        effectiveBlockers,
        preview?.strains ?? [],
        preview?.boxes ?? [],
        t,
      )
    : [];
  const formattedWarnings =
    isFeasiblePreview && preview && preview.warnings.length > 0
      ? formatSpeciesCodeChangeWarnings(
          preview.warnings,
          preview.strains,
          preview.boxes,
          t,
        )
      : [];

  const renamedBoxes =
    isFeasiblePreview && preview
      ? preview.boxes.filter(
          (box): box is typeof box & { proposed_local_id: string } =>
            box.action === 'rename' && box.proposed_local_id != null,
        )
      : [];
  const renamedStrains =
    isFeasiblePreview && preview && renamedBoxes.length === 0
      ? preview.strains.filter(
          (strain): strain is typeof strain & { proposed_code: string } =>
            strain.action === 'rename' && strain.proposed_code != null,
        )
      : [];

  const visibleBoxes = showAllItems
    ? renamedBoxes
    : renamedBoxes.slice(0, MAX_VISIBLE_ITEMS);
  const visibleStrains = showAllItems
    ? renamedStrains
    : renamedStrains.slice(0, MAX_VISIBLE_ITEMS);

  let renameSummary: string | null = null;
  if (isFeasiblePreview && preview) {
    const boxesCount = preview.summary.boxes_to_rename;
    const strainsCount = preview.summary.strains_to_rename;
    if (boxesCount > 0 && strainsCount > 0) {
      renameSummary = fillTemplate(t('speciesCodeChangeRenameBothSummary'), {
        boxes: formatBoxCount(boxesCount, t),
        strains: formatStrainCount(strainsCount, t),
      });
    } else if (boxesCount > 0) {
      const formatted = formatBoxCount(boxesCount, t);
      renameSummary = fillTemplate(
        t(
          boxesCount === 1
            ? 'speciesCodeChangeRenameOneSummary'
            : 'speciesCodeChangeRenameManySummary',
        ),
        { item: formatted, items: formatted },
      );
    } else if (strainsCount > 0) {
      const formatted = formatStrainCount(strainsCount, t);
      renameSummary = fillTemplate(
        t(
          strainsCount === 1
            ? 'speciesCodeChangeRenameOneSummary'
            : 'speciesCodeChangeRenameManySummary',
        ),
        { item: formatted, items: formatted },
      );
    } else {
      renameSummary = t('speciesCodeChangeRenameNoneSummary');
    }
  }

  const displayedCurrentCode = preview?.current_code ?? currentCode ?? '—';
  const inputDisabled = isBusy || pendingAttempt !== null;
  const titleId = 'species-code-change-title';
  const subtitleId = 'species-code-change-species';
  const inputId = 'species-code-change-input';
  const fieldErrorId = 'species-code-change-input-error';
  const permanentNoticeId = 'species-code-change-permanent-notice';

  return (
    <ModalPortal>
      {/* biome-ignore lint/a11y/noStaticElementInteractions: backdrop dismisses the dialog; Escape and Close button provide keyboard access. */}
      <div
        className="modal-backdrop box-dialog-backdrop"
        role="presentation"
        onMouseDown={(event) => {
          if (event.target === event.currentTarget) close();
        }}
      >
        <section
          ref={dialogRef}
          aria-busy={isBusy || isPreviewLoading}
          className={`box-dialog ${styles.dialog}`}
          role="dialog"
          aria-modal="true"
          aria-labelledby={titleId}
          aria-describedby={subtitleId}
          tabIndex={-1}
        >
          <header className="box-dialog-heading">
            <div>
              <h2 id={titleId}>{t('speciesCodeChangeAction')}</h2>
              <p id={subtitleId} className={styles.speciesName}>
                {speciesName}
              </p>
            </div>
            <button
              className="icon-button box-dialog-close"
              type="button"
              aria-label={t('close')}
              title={t('close')}
              disabled={isBusy}
              onClick={close}
            >
              <PolypbaseIcon name="close" size={19} aria-hidden="true" />
            </button>
          </header>

          <form
            className="box-dialog-form"
            onSubmit={handleFormSubmit}
            noValidate
          >
            <div className={`box-dialog-body ${styles.body}`}>
              <div className={styles.fieldGroup}>
                <label className={styles.fieldLabel} htmlFor={inputId}>
                  {t('speciesCodeChangeNewLabel')}
                </label>
                <div className={styles.codeRow}>
                  <span className={styles.currentCode}>
                    {displayedCurrentCode}
                  </span>
                  <span className={styles.arrow} aria-hidden="true">
                    →
                  </span>
                  <input
                    id={inputId}
                    ref={(node) => {
                      inputRef.current = node;
                      if (!pendingAttempt) {
                        (
                          initialFocusRef as MutableRefObject<HTMLElement | null>
                        ).current = node;
                      }
                    }}
                    className={styles.codeInput}
                    value={proposedCode}
                    maxLength={3}
                    autoComplete="off"
                    spellCheck={false}
                    disabled={inputDisabled}
                    aria-invalid={fieldError !== null || isBlocked}
                    aria-describedby={fieldError ? fieldErrorId : undefined}
                    onChange={(event) => handleCodeChange(event.target.value)}
                  />
                  {isPreviewLoading ? (
                    <span className={styles.loadingStatus} role="status">
                      {t('loading')}
                    </span>
                  ) : null}
                </div>
              </div>

              {fieldError ? (
                <p id={fieldErrorId} className={styles.errorText} role="alert">
                  {t(fieldError)}
                </p>
              ) : null}

              {pendingAttempt ? (
                <p className={styles.resendText} role="alert">
                  {fillTemplate(t('speciesCodeChangeLostResponseMessage'), {
                    current: pendingAttempt.current_code ?? currentCode ?? '—',
                    proposed: pendingAttempt.proposed_code,
                  })}
                </p>
              ) : null}

              {applyNotice ? (
                <div className={styles.errorStack} role="alert">
                  <p className={styles.errorText}>{applyNotice.message}</p>
                  {applyNotice.action === 'reload' ? (
                    <button
                      className={`secondary-button ${styles.inlineAction}`}
                      type="button"
                      disabled={isBusy}
                      onClick={onReload}
                    >
                      {t('reloadAction')}
                    </button>
                  ) : null}
                  {applyNotice.action === 'retry-apply' && canConfirm ? (
                    <button
                      className={`secondary-button ${styles.inlineAction}`}
                      type="button"
                      disabled={isBusy}
                      onClick={handleConfirm}
                    >
                      {t('commonRetry')}
                    </button>
                  ) : null}
                </div>
              ) : null}

              {previewNotice ? (
                <div className={styles.errorStack} role="alert">
                  <p className={styles.errorText}>{previewNotice.message}</p>
                  {previewNotice.action === 'reload' ? (
                    <button
                      className={`secondary-button ${styles.inlineAction}`}
                      type="button"
                      disabled={isBusy}
                      onClick={onReload}
                    >
                      {t('reloadAction')}
                    </button>
                  ) : null}
                  {previewNotice.action === 'retry-preview' ? (
                    <button
                      className={`secondary-button ${styles.inlineAction}`}
                      type="button"
                      disabled={isBusy || isPreviewLoading}
                      onClick={() => {
                        const code = normalizeSpeciesCode(proposedCode);
                        if (LOCATION_CODE_PATTERN.test(code)) {
                          void loadPreview(code);
                        }
                      }}
                    >
                      {t('commonRetry')}
                    </button>
                  ) : null}
                </div>
              ) : null}

              {isBlocked ? (
                <div className={styles.errorStack} role="alert">
                  {formattedBlockers.map((blocker) => (
                    <p key={blocker.key} className={styles.errorText}>
                      {blocker.message}
                    </p>
                  ))}
                </div>
              ) : null}

              {isFeasiblePreview && preview ? (
                <div className={styles.previewSection} role="status">
                  {renameSummary ? (
                    <p className={styles.summary}>{renameSummary}</p>
                  ) : null}

                  {visibleBoxes.length > 0 ? (
                    <div className={styles.renameSection}>
                      <ul
                        className={
                          showAllItems
                            ? `${styles.renameList} ${styles.renameListExpanded}`
                            : styles.renameList
                        }
                      >
                        {visibleBoxes.map((box) => (
                          <li key={box.id} className={styles.renameRow}>
                            <span className={styles.codeBefore}>
                              {box.current_local_id}
                            </span>
                            <span
                              className={styles.rowArrow}
                              aria-hidden="true"
                            >
                              →
                            </span>
                            <span className={styles.codeAfter}>
                              {box.proposed_local_id}
                            </span>
                          </li>
                        ))}
                      </ul>
                      {renamedBoxes.length > MAX_VISIBLE_ITEMS ? (
                        <button
                          className={`text-button ${styles.expandButton}`}
                          type="button"
                          aria-expanded={showAllItems}
                          onClick={() => setShowAllItems((value) => !value)}
                        >
                          {showAllItems
                            ? t('boxHeaderNoteShowLess')
                            : fillTemplate(t('speciesCodeChangeViewAllBoxes'), {
                                count: String(renamedBoxes.length),
                              })}
                        </button>
                      ) : null}
                    </div>
                  ) : visibleStrains.length > 0 ? (
                    <div className={styles.renameSection}>
                      <ul
                        className={
                          showAllItems
                            ? `${styles.renameList} ${styles.renameListExpanded}`
                            : styles.renameList
                        }
                      >
                        {visibleStrains.map((strain) => (
                          <li key={strain.id} className={styles.renameRow}>
                            <span className={styles.codeBefore}>
                              {strain.current_code}
                            </span>
                            <span
                              className={styles.rowArrow}
                              aria-hidden="true"
                            >
                              →
                            </span>
                            <span className={styles.codeAfter}>
                              {strain.proposed_code}
                            </span>
                          </li>
                        ))}
                      </ul>
                      {renamedStrains.length > MAX_VISIBLE_ITEMS ? (
                        <button
                          className={`text-button ${styles.expandButton}`}
                          type="button"
                          aria-expanded={showAllItems}
                          onClick={() => setShowAllItems((value) => !value)}
                        >
                          {showAllItems
                            ? t('boxHeaderNoteShowLess')
                            : fillTemplate(
                                t('speciesCodeChangeViewAllStrains'),
                                {
                                  count: String(renamedStrains.length),
                                },
                              )}
                        </button>
                      ) : null}
                    </div>
                  ) : null}

                  {permanentNoticeKey ? (
                    <p id={permanentNoticeId} className={styles.permanentLine}>
                      {t(permanentNoticeKey)}
                    </p>
                  ) : null}

                  {formattedWarnings.length > 0 ? (
                    <ul className={styles.warningList}>
                      {formattedWarnings.map((warning) => (
                        <li key={warning.key} className={styles.warningItem}>
                          {warning.message}
                        </li>
                      ))}
                    </ul>
                  ) : null}
                </div>
              ) : null}
            </div>

            <footer className="box-dialog-actions">
              <button
                className="secondary-button"
                type="button"
                disabled={isBusy}
                onClick={close}
              >
                {t('cancel')}
              </button>

              {pendingAttempt ? (
                <button
                  ref={(node) => {
                    if (pendingAttempt) {
                      (
                        initialFocusRef as MutableRefObject<HTMLElement | null>
                      ).current = node;
                    }
                  }}
                  className="primary-button"
                  type="button"
                  disabled={isBusy}
                  onClick={handleResendPending}
                >
                  {t(
                    isBusy
                      ? 'speciesCodeChangeResending'
                      : 'speciesCodeChangeResendAction',
                  )}
                </button>
              ) : (
                <button
                  className="primary-button"
                  type="submit"
                  disabled={!canConfirm}
                  aria-describedby={
                    permanentNoticeKey ? permanentNoticeId : undefined
                  }
                >
                  {t(
                    isBusy
                      ? 'speciesCodeChangeApplying'
                      : 'speciesCodeChangeAction',
                  )}
                </button>
              )}
            </footer>
          </form>
        </section>
      </div>
    </ModalPortal>
  );
}
