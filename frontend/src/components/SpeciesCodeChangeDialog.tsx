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
  firstRenamedBoxExample,
  firstRenamedStrainExample,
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
import dialogStyles from './SpeciesDialog.module.css';
import feedbackStyles from './SpeciesFeedback.module.css';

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
          setFieldError(
            errors[0] === 'required'
              ? 'speciesCodeChangeCodeRequiredError'
              : 'speciesCodeChangeCodeFormatError',
          );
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
    setFieldError(null);
    setPreviewNotice(null);
    setApplyNotice(null);
    setApplyBlockers(null);
    // Editing the code always invalidates any preview currently on screen.
    previewAbortRef.current?.abort();
    previewGenerationRef.current += 1;
    setIsPreviewLoading(false);
    setPreview(null);
  }

  function handlePreviewSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (isBusy || pendingAttempt) return;
    const code = normalizeSpeciesCode(proposedCode);
    setProposedCode(code);
    if (!code) {
      setFieldError('speciesCodeChangeCodeRequiredError');
      setPreview(null);
      inputRef.current?.focus();
      return;
    }
    if (!LOCATION_CODE_PATTERN.test(code)) {
      setFieldError('speciesCodeChangeCodeFormatError');
      setPreview(null);
      inputRef.current?.focus();
      return;
    }
    setApplyNotice(null);
    void loadPreview(code);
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
    applyBlockers === null;
  const canConfirm =
    isFeasiblePreview &&
    !isPreviewLoading &&
    !isBusy &&
    pendingAttempt === null;
  // Reversing AAA -> DEF -> AAA is blocked by box_namespace_reserved when any
  // strain is renamed, and also by box_local_id_historically_reserved when any
  // box is renamed. When 0 strains and 0 boxes change, no reservation is saved.
  const permanentNoticeKey: TranslationKey | null =
    isFeasiblePreview && pendingAttempt === null && preview
      ? preview.summary.boxes_to_rename > 0
        ? 'speciesCodeChangePermanentBoxesNotice'
        : preview.summary.strains_to_rename > 0
          ? 'speciesCodeChangePermanentStrainsNotice'
          : null
      : null;
  const permanentNoticeId = 'species-code-change-permanent-notice';

  const formattedBlockers = effectiveBlockers
    ? formatSpeciesCodeChangeBlockers(
        effectiveBlockers,
        preview?.strains ?? [],
        preview?.boxes ?? [],
        t,
      )
    : [];
  const formattedWarnings =
    preview && preview.warnings.length > 0
      ? formatSpeciesCodeChangeWarnings(
          preview.warnings,
          preview.strains,
          preview.boxes,
          t,
        )
      : [];

  const boxExample = preview ? firstRenamedBoxExample(preview) : null;
  const strainExample =
    preview && !boxExample ? firstRenamedStrainExample(preview) : null;

  const displayedCurrentCode = preview?.current_code ?? currentCode ?? '—';
  const inputDisabled = isBusy || pendingAttempt !== null;
  const titleId = 'species-code-change-title';
  const subtitleId = 'species-code-change-species';
  const inputId = 'species-code-change-input';
  const fieldErrorId = 'species-code-change-input-error';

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
          className={`box-dialog species-form-dialog ${dialogStyles.root}`}
          role="dialog"
          aria-modal="true"
          aria-labelledby={titleId}
          aria-describedby={subtitleId}
          tabIndex={-1}
        >
          <header className="box-dialog-heading">
            <div>
              <h2 id={titleId}>{t('speciesCodeChangeDialogTitle')}</h2>
              <p id={subtitleId} className="strain-create-species">
                <em>{speciesName}</em>
                {currentCode ? ` (${currentCode})` : ''}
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
            onSubmit={handlePreviewSubmit}
            noValidate
          >
            <div className="box-dialog-body species-form-body">
              <div className={styles.controlsRow}>
                <div className={styles.currentCodeField}>
                  <span className={styles.currentCodeLabel}>
                    {t('speciesCodeChangeCurrentLabel')}
                  </span>
                  <span className={styles.currentCodeValue}>
                    {displayedCurrentCode}
                  </span>
                </div>

                <label className={styles.codeInputField} htmlFor={inputId}>
                  <span>{t('speciesCodeChangeNewLabel')}</span>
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
                    aria-invalid={fieldError !== null}
                    aria-describedby={fieldError ? fieldErrorId : undefined}
                    onChange={(event) => handleCodeChange(event.target.value)}
                  />
                </label>

                <button
                  className={`secondary-button ${styles.previewButton}`}
                  type="submit"
                  disabled={inputDisabled || isPreviewLoading}
                >
                  {t('speciesCodeChangePreviewAction')}
                </button>
              </div>

              {fieldError ? (
                <small
                  id={fieldErrorId}
                  className="strain-field-error"
                  role="alert"
                >
                  {t(fieldError)}
                </small>
              ) : null}

              {pendingAttempt ? (
                <div
                  className={`species-admin-notice is-error ${feedbackStyles.root}`}
                  role="alert"
                >
                  <p>
                    {fillTemplate(t('speciesCodeChangeLostResponseMessage'), {
                      current:
                        pendingAttempt.current_code ?? currentCode ?? '—',
                      proposed: pendingAttempt.proposed_code,
                    })}
                  </p>
                </div>
              ) : null}

              {applyNotice ? (
                <div
                  className={`species-admin-notice is-error ${feedbackStyles.root}`}
                  role="alert"
                >
                  <p>{applyNotice.message}</p>
                  {applyNotice.action === 'reload' ? (
                    <button
                      className="secondary-button species-form-follow-up"
                      type="button"
                      disabled={isBusy}
                      onClick={onReload}
                    >
                      {t('reloadAction')}
                    </button>
                  ) : null}
                  {applyNotice.action === 'retry-apply' && canConfirm ? (
                    <button
                      className="secondary-button species-form-follow-up"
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
                <div
                  className={`species-admin-notice is-error ${feedbackStyles.root}`}
                  role="alert"
                >
                  <p>{previewNotice.message}</p>
                  {previewNotice.action === 'reload' ? (
                    <button
                      className="secondary-button species-form-follow-up"
                      type="button"
                      disabled={isBusy}
                      onClick={onReload}
                    >
                      {t('reloadAction')}
                    </button>
                  ) : null}
                  {previewNotice.action === 'retry-preview' ? (
                    <button
                      className="secondary-button species-form-follow-up"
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

              {isPreviewLoading ? (
                <p className={styles.hint} role="status">
                  {t('speciesCodeChangePreviewLoadingText')}
                </p>
              ) : null}

              {!isPreviewLoading &&
              !preview &&
              !previewNotice &&
              !pendingAttempt &&
              !applyBlockers ? (
                <p className={styles.hint}>
                  {t('speciesCodeChangeEditInvalidatedHint')}
                </p>
              ) : null}

              {isFeasiblePreview && preview ? (
                <>
                  <div className={styles.summaryCard} role="status">
                    <p className={styles.transition}>
                      {fillTemplate(t('speciesCodeChangeTransitionSummary'), {
                        current: preview.current_code ?? currentCode ?? '—',
                        proposed: preview.proposed_code,
                      })}
                    </p>
                    <p className={styles.summaryLine}>
                      {preview.summary.strains_to_rename === 0 &&
                      preview.summary.boxes_to_rename === 0
                        ? t('speciesCodeChangeNoItemsRenameSummary')
                        : fillTemplate(
                            t('speciesCodeChangeWillRenameSummary'),
                            {
                              strains: formatStrainCount(
                                preview.summary.strains_to_rename,
                                t,
                              ),
                              boxes: formatBoxCount(
                                preview.summary.boxes_to_rename,
                                t,
                              ),
                            },
                          )}
                    </p>
                    {boxExample ? (
                      <p className={styles.example}>
                        {fillTemplate(t('speciesCodeChangeBoxExampleSummary'), {
                          before: boxExample.before,
                          after: boxExample.after,
                        })}
                      </p>
                    ) : strainExample ? (
                      <p className={styles.example}>
                        {fillTemplate(
                          t('speciesCodeChangeStrainExampleSummary'),
                          {
                            before: strainExample.before,
                            after: strainExample.after,
                          },
                        )}
                      </p>
                    ) : null}
                    {preview.summary.strains_unchanged > 0 ||
                    preview.summary.boxes_unchanged > 0 ? (
                      <p className={styles.summaryLine}>
                        {fillTemplate(
                          t('speciesCodeChangeUnchangedCountsSummary'),
                          {
                            strains: formatStrainCount(
                              preview.summary.strains_unchanged,
                              t,
                            ),
                            boxes: formatBoxCount(
                              preview.summary.boxes_unchanged,
                              t,
                            ),
                          },
                        )}
                      </p>
                    ) : null}
                  </div>

                  <div className={styles.consequences}>
                    <h3 className={styles.sectionTitle}>
                      {t('speciesCodeChangeConsequencesHeading')}
                    </h3>
                    <ul className={styles.bulletList}>
                      <li>{t('speciesCodeChangeConsequenceOldCodeText')}</li>
                      <li>{t('speciesCodeChangeConsequenceQrText')}</li>
                      <li>{t('speciesCodeChangeConsequenceRecordsText')}</li>
                      <li>
                        {t(
                          preview.summary.boxes_to_rename > 0
                            ? 'speciesCodeChangeConsequenceLabelsText'
                            : 'speciesCodeChangeConsequenceNoLabelsText',
                        )}
                      </li>
                    </ul>
                  </div>
                </>
              ) : null}

              {isBlocked ? (
                <div className={styles.blockedCard} role="alert">
                  <p className={styles.blockedTitle}>
                    {fillTemplate(t('speciesCodeChangeBlockedHeading'), {
                      current: preview?.current_code ?? currentCode ?? '—',
                      proposed: preview?.proposed_code ?? proposedCode,
                    })}
                  </p>
                  <p className={styles.blockedIntro}>
                    {t('speciesCodeChangeBlockedIntro')}
                  </p>
                  <ul className={styles.blockedList}>
                    {formattedBlockers.map((blocker) => (
                      <li key={blocker.key}>{blocker.message}</li>
                    ))}
                  </ul>
                </div>
              ) : null}

              {formattedWarnings.length > 0 ? (
                <div className={styles.warningCard} role="status">
                  <h3 className={styles.sectionTitle}>
                    {t('speciesCodeChangeWarningsHeading')}
                  </h3>
                  <ul className={styles.bulletList}>
                    {formattedWarnings.map((warning) => (
                      <li key={warning.key}>{warning.message}</li>
                    ))}
                  </ul>
                </div>
              ) : null}

              {preview && preview.boxes.length > 0 ? (
                <details className={styles.boxDetails}>
                  <summary className={styles.boxSummary}>
                    {fillTemplate(t('speciesCodeChangeShowAllBoxes'), {
                      count: String(preview.boxes.length),
                    })}
                  </summary>
                  <div className={styles.boxTableWrap}>
                    <table className={styles.boxTable}>
                      <thead>
                        <tr>
                          <th scope="col">
                            {t('speciesCodeChangeCurrentLabel')}
                          </th>
                          <th scope="col">
                            {t('speciesCodeChangeBoxListProposed')}
                          </th>
                          <th scope="col">{t('commonStatus')}</th>
                        </tr>
                      </thead>
                      <tbody>
                        {preview.boxes.map((box) => (
                          <tr key={box.id}>
                            <td className={styles.codeCell}>
                              {box.current_local_id}
                            </td>
                            <td className={styles.codeCell}>
                              {box.proposed_local_id ?? '—'}
                            </td>
                            <td>
                              <span
                                className={
                                  box.action === 'rename'
                                    ? styles.statusRename
                                    : box.action === 'blocked'
                                      ? styles.statusBlocked
                                      : styles.statusUnchanged
                                }
                              >
                                {t(
                                  box.action === 'rename'
                                    ? 'speciesCodeChangeStatusRename'
                                    : box.action === 'blocked'
                                      ? 'speciesCodeChangeStatusBlocked'
                                      : 'speciesCodeChangeStatusUnchanged',
                                )}
                              </span>
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                </details>
              ) : null}
            </div>

            <footer className="box-dialog-actions species-form-actions">
              {permanentNoticeKey ? (
                <p id={permanentNoticeId} className={styles.permanentNotice}>
                  {t(permanentNoticeKey)}
                </p>
              ) : null}

              <button
                className="secondary-button"
                type="button"
                disabled={isBusy}
                onClick={close}
              >
                {t(canConfirm || pendingAttempt ? 'cancel' : 'close')}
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
                  className="primary-button species-form-submit"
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
              ) : isFeasiblePreview ? (
                <button
                  className="primary-button species-form-submit"
                  type="button"
                  disabled={!canConfirm}
                  aria-describedby={
                    permanentNoticeKey ? permanentNoticeId : undefined
                  }
                  onClick={handleConfirm}
                >
                  {t(
                    isBusy
                      ? 'speciesCodeChangeApplying'
                      : 'speciesCodeChangeConfirmAction',
                  )}
                </button>
              ) : null}
            </footer>
          </form>
        </section>
      </div>
    </ModalPortal>
  );
}
