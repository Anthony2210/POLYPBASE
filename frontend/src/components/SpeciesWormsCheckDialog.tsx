import { ExternalLink } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';

import { ApiError, apiGet, apiPost } from '../api/client';
import useMutationDialog from '../hooks/useMutationDialog';
import type { TranslationKey, Translator } from '../i18n';
import {
  type InstitutionSpecies,
  type PreviousSpeciesName,
  wormsCheckPath,
  wormsNamePath,
  type WormsCheckResult,
  type WormsNameApplied,
} from '../utils/speciesCatalog';
import { fillTemplate } from '../utils/template';
import ModalPortal from './ModalPortal';
import PolypbaseIcon from './PolypbaseIcon';
import styles from './SpeciesWormsCheckDialog.module.css';
import dialogStyles from './SpeciesDialog.module.css';
import feedbackStyles from './SpeciesFeedback.module.css';

type Problem = {
  message: string;
  // At most one explicit follow-up; nothing is retried implicitly.
  action?: 'check' | 'apply' | 'reload';
};

type DialogState =
  | { status: 'checking' }
  | { status: 'result'; result: WormsCheckResult }
  | { status: 'applied'; applied: WormsNameApplied }
  | { status: 'problem'; problem: Problem; result: WormsCheckResult | null };

function conflictCode(error: unknown) {
  if (!(error instanceof ApiError) || !error.data) return null;
  const code = (error.data as { code?: unknown }).code;
  return typeof code === 'string' ? code : null;
}

function conflictName(error: unknown) {
  if (!(error instanceof ApiError) || !error.data) return '';
  const name = (error.data as { scientific_name?: unknown }).scientific_name;
  return typeof name === 'string' ? name : '';
}

// One Species, checked on WoRMS by the server. The recorded name changes only
// after the Admin confirms the accepted name; Django re-verifies it with
// WoRMS and refuses a stale revision. The AAA code is never changed here.
export default function SpeciesWormsCheckDialog({
  profileId,
  t,
  onClose,
  onApplied,
  onReload,
  onOpenCodeChange,
}: {
  profileId: number;
  t: Translator;
  onClose: () => void;
  // The name changed: the caller rereads the species when the dialog closes.
  onApplied: (profile: InstitutionSpecies) => void;
  onReload: () => void;
  // Optional desktop-admin handoff to preview a suggested AAA code change.
  onOpenCodeChange?: (
    profile: InstitutionSpecies,
    proposedCode: string,
  ) => void;
}) {
  const [state, setState] = useState<DialogState>({ status: 'checking' });
  const applied = state.status === 'applied' ? state.applied : null;
  const { dialogRef, initialFocusRef, isBusy, close, submit } =
    useMutationDialog<HTMLButtonElement>(false, () => {
      if (applied) onApplied(applied);
      else onClose();
    });
  const generation = useRef(0);

  const failure = (key: TranslationKey, values = {}) =>
    fillTemplate(t(key), values);

  function checkProblem(error: unknown): Problem {
    if (error instanceof ApiError) {
      if (error.status === 403)
        return { message: t('speciesCatalogActionForbidden') };
      if (error.status === 404)
        return { message: t('speciesDetailNotFound'), action: 'reload' };
      if (error.status === 409)
        return { message: t('speciesEditStale'), action: 'reload' };
      if (error.status === 503)
        return { message: t('speciesWormsUnavailable'), action: 'check' };
    }
    return { message: t('speciesDetailLoadError'), action: 'check' };
  }

  function applyProblem(error: unknown, result: WormsCheckResult): Problem {
    const code = conflictCode(error);
    if (error instanceof ApiError && error.status === 403)
      return { message: t('speciesCatalogActionForbidden') };
    if (error instanceof ApiError && error.status === 404)
      return { message: t('speciesDetailNotFound'), action: 'reload' };
    if (error instanceof ApiError && error.status === 503)
      return { message: t('speciesWormsUnavailable'), action: 'apply' };
    switch (code) {
      case 'stale_revision':
      case 'worms_reference_missing':
        return { message: t('speciesEditStale'), action: 'reload' };
      case 'worms_proposal_outdated':
        return { message: t('speciesWormsOutdated'), action: 'check' };
      case 'worms_name_unchanged':
        return { message: t('speciesWormsUnchanged'), action: 'reload' };
      case 'worms_reference_not_found':
        return {
          message: failure('speciesWormsNotFound', {
            aphiaId: String(result.current.worms_aphia_id),
          }),
        };
      case 'worms_reference_rank':
      case 'worms_reference_name_mismatch':
        return { message: t('speciesWormsRejected') };
      case 'institution_species_name_exists':
        return { message: t('speciesEditNameExists') };
      case 'historical_name_collision':
        return { message: t('speciesEditHistoricalNameCollision') };
      case 'institution_aphia_id_exists':
        return {
          message: failure('speciesCreateAphiaExists', {
            name: conflictName(error),
          }),
        };
      default:
        return { message: t('speciesEditError'), action: 'apply' };
    }
  }

  function check() {
    const current = ++generation.current;
    setState({ status: 'checking' });
    apiGet<WormsCheckResult>(wormsCheckPath(profileId), { cache: 'no-store' })
      .then((result) => {
        if (current === generation.current)
          setState({ status: 'result', result });
      })
      .catch((error) => {
        if (current === generation.current)
          setState({
            status: 'problem',
            problem: checkProblem(error),
            result: null,
          });
      });
  }

  // biome-ignore lint/correctness/useExhaustiveDependencies: one check when the dialog opens; retries are explicit.
  useEffect(() => {
    check();
    return () => {
      generation.current += 1;
    };
  }, []);

  function apply(result: WormsCheckResult) {
    const accepted = result.accepted;
    if (!accepted) return;
    void submit(async () => {
      try {
        const response = await apiPost<WormsNameApplied>(
          wormsNamePath(profileId),
          {
            expected_revision: result.revision,
            scientific_name: accepted.scientific_name,
            worms_aphia_id: accepted.worms_aphia_id,
          },
        );
        setState({ status: 'applied', applied: response });
      } catch (error) {
        setState({
          status: 'problem',
          problem: applyProblem(error, result),
          result,
        });
      }
    });
  }

  function followUp(action: NonNullable<Problem['action']>) {
    if (action === 'reload') onReload();
    else if (action === 'check') check();
    else if (state.status === 'problem' && state.result) apply(state.result);
  }

  const result =
    state.status === 'result'
      ? state.result
      : state.status === 'problem'
        ? state.result
        : null;
  const proposal =
    result?.status === 'new_accepted_name' && result.accepted ? result : null;
  const canApply = state.status === 'result' && proposal !== null && !isBusy;
  const previous: PreviousSpeciesName | null = applied?.previous_name ?? null;
  const suggestion = applied?.code_change_suggestion ?? null;
  const titleId = 'species-worms-check-title';

  let message: string | null = null;
  if (state.status === 'checking') message = t('speciesWormsChecking');
  else if (state.status === 'result') {
    if (state.result.status === 'unchanged')
      message = t('speciesWormsUnchanged');
    else if (state.result.status === 'not_found')
      message = failure('speciesWormsNotFound', {
        aphiaId: String(state.result.current.worms_aphia_id),
      });
    else if (state.result.status === 'no_accepted_name')
      message = t('speciesWormsNoAcceptedName');
    else message = t('speciesWormsNewAcceptedName');
  }

  return (
    <ModalPortal>
      {/* biome-ignore lint/a11y/noStaticElementInteractions: The backdrop is an optional pointer shortcut; the close button and Escape provide keyboard dismissal. */}
      <div
        className="modal-backdrop box-dialog-backdrop"
        role="presentation"
        onMouseDown={close}
      >
        <section
          ref={dialogRef}
          aria-busy={isBusy || state.status === 'checking'}
          className={`box-dialog species-form-dialog ${dialogStyles.root}`}
          role="dialog"
          aria-modal="true"
          aria-labelledby={titleId}
          tabIndex={-1}
          onMouseDown={(event) => event.stopPropagation()}
        >
          <header className="box-dialog-heading">
            <div>
              <h2 id={titleId}>{t('speciesWormsCheckAction')}</h2>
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

          <div className="box-dialog-form">
            <div className="box-dialog-body species-form-body">
              {message ? <p role="status">{message}</p> : null}

              {proposal?.accepted ? (
                <>
                  <dl className={styles.comparison}>
                    <div className={styles.name}>
                      <dt>{t('speciesWormsRecordedName')}</dt>
                      <dd className={styles.scientific}>
                        {proposal.current.scientific_name}
                      </dd>
                      <dd className={styles.reference}>
                        {t('speciesCreateWormsReference')}{' '}
                        {proposal.current.worms_aphia_id}
                      </dd>
                    </div>
                    <div className={styles.name}>
                      <dt>{t('speciesWormsAcceptedName')}</dt>
                      <dd className={styles.scientific}>
                        {proposal.accepted.scientific_name}
                      </dd>
                      <dd className={styles.reference}>
                        <a
                          href={proposal.accepted.worms_url}
                          target="_blank"
                          rel="noreferrer"
                        >
                          {t('speciesCreateWormsReference')}{' '}
                          {proposal.accepted.worms_aphia_id}
                          <ExternalLink aria-hidden="true" size={12} />
                        </a>
                      </dd>
                    </div>
                  </dl>
                  {state.status === 'result' ? (
                    <p className="species-worms-note">
                      {t('speciesWormsUpdateEffects')}
                    </p>
                  ) : null}
                </>
              ) : null}

              {applied ? (
                <div
                  className={`species-detail-message ${feedbackStyles.root}`}
                  role="status"
                >
                  <p>
                    {fillTemplate(t('speciesWormsUpdated'), {
                      name: previous?.scientific_name ?? '',
                    })}
                  </p>
                  {suggestion ? (
                    <>
                      <p>
                        {fillTemplate(
                          t(
                            suggestion.feasible
                              ? 'speciesWormsCodeSuggestion'
                              : 'speciesWormsCodeSuggestionBlocked',
                          ),
                          {
                            code: suggestion.current_code,
                            proposed: suggestion.proposed_code,
                          },
                        )}
                      </p>
                      {onOpenCodeChange ? (
                        <button
                          className={`secondary-button ${styles.suggestionAction}`}
                          type="button"
                          disabled={isBusy}
                          onClick={() =>
                            onOpenCodeChange(applied, suggestion.proposed_code)
                          }
                        >
                          {fillTemplate(t('speciesCodeChangeWormsAction'), {
                            code: suggestion.proposed_code,
                          })}
                        </button>
                      ) : null}
                    </>
                  ) : null}
                </div>
              ) : null}

              {state.status === 'problem' ? (
                <div
                  className={`species-admin-notice is-error ${feedbackStyles.root}`}
                  role="alert"
                >
                  <p>{state.problem.message}</p>
                  {state.problem.action ? (
                    <button
                      className="secondary-button species-form-follow-up"
                      type="button"
                      disabled={isBusy}
                      onClick={() => {
                        if (state.problem.action)
                          followUp(state.problem.action);
                      }}
                    >
                      {t(
                        state.problem.action === 'reload'
                          ? 'reloadAction'
                          : 'commonRetry',
                      )}
                    </button>
                  ) : null}
                </div>
              ) : null}
            </div>

            <footer className="box-dialog-actions species-form-actions">
              <button
                ref={canApply ? undefined : initialFocusRef}
                className="secondary-button"
                type="button"
                disabled={isBusy}
                onClick={close}
              >
                {t(proposal && !applied ? 'cancel' : 'close')}
              </button>
              {proposal && !applied ? (
                <button
                  ref={canApply ? initialFocusRef : undefined}
                  className="primary-button species-form-submit"
                  type="button"
                  disabled={!canApply}
                  onClick={() => apply(proposal)}
                >
                  {t(isBusy ? 'saving' : 'speciesWormsApply')}
                </button>
              ) : null}
            </footer>
          </div>
        </section>
      </div>
    </ModalPortal>
  );
}
