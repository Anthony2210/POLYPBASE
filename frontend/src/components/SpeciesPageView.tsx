import { ExternalLink } from 'lucide-react';
import type { ReactNode } from 'react';

import type { Language, TranslationKey, Translator } from '../i18n';

import type { BoxCollectionStatus } from '../utils/boxCollection';
import type {
  MemberSpeciesCapabilities,
  SpeciesTableBox,
} from '../utils/memberSpecies';
import type { SpeciesStrain } from '../utils/speciesCatalog';
import styles from './SpeciesPageView.module.css';
import feedbackStyles from './SpeciesFeedback.module.css';
import SpeciesStrainsPanel from './SpeciesStrainsPanel';

// The one species page rendered by both entries: the member-facing route
// /species/<id> and Administration > Espèces. Inside Administration only the
// shell stays (layout and back navigation); the header, the strain blocks and
// the box tables are exactly this component. Action buttons come only from the
// server-computed capabilities; the server enforces every one of them anyway.
export default function SpeciesPageView({
  back,
  name,
  code,
  strainCount,
  // Null while the complete box collection is still loading: no total is
  // ever derived from a partial list.
  boxCount,
  activeBoxCount,
  wormsAphiaId,
  wormsUrl,
  previousNames = [],
  capabilities,
  // Read-only strain-creation readiness, identical on both entries.
  canCreateStrain,
  strainCreationIssue,
  strains,
  boxes,
  boxCollectionStatus,
  onRetryBoxCollection,
  organizationId,
  language,
  onOpenBox,
  onOpenZone,
  onCreateBox,
  onAddStrain,
  onEditStrain,
  onEditSpecies,
  onCheckWorms,
  onChangeCode,
  statusMessage,
  t,
}: {
  back: ReactNode;
  name: string;
  code: string | null;
  strainCount: number;
  boxCount: number | null;
  activeBoxCount: number | null;
  wormsAphiaId: number | null;
  wormsUrl: string | null;
  // Names replaced by a WoRMS update, newest first.
  previousNames?: readonly string[];
  capabilities: MemberSpeciesCapabilities;
  canCreateStrain: boolean;
  strainCreationIssue:
    | 'species_code_missing'
    | 'species_code_unusable'
    | 'species_code_inconsistent'
    | null;
  strains: readonly SpeciesStrain[];
  boxes: readonly SpeciesTableBox[];
  boxCollectionStatus: BoxCollectionStatus;
  onRetryBoxCollection: () => void;
  organizationId: number;
  language: Language;
  onOpenBox: (boxId: number, code: string) => void;
  onOpenZone: (zoneId: number) => void;
  onCreateBox?: (strainId: number) => void;
  onAddStrain?: () => void;
  onEditStrain?: (strain: SpeciesStrain) => void;
  onEditSpecies?: () => void;
  // Present only for an Admin, on a profile with a WoRMS reference.
  onCheckWorms?: () => void;
  // Present only for an Admin on desktop, on a species with an institutional profile.
  onChangeCode?: () => void;
  statusMessage?: string | null;
  t: Translator;
}) {
  const canAddBox = capabilities.can_add_box === true;
  const canAddStrain = capabilities.can_add_strain === true;
  const canEditStrain = capabilities.can_edit_strain === true;
  const canEditSpecies =
    capabilities.can_edit_species === true ||
    capabilities.can_use_worms === true;

  const strainIssueKey: TranslationKey =
    strainCreationIssue === 'species_code_missing'
      ? 'speciesStrainSpeciesCodeMissing'
      : strainCreationIssue === 'species_code_unusable'
        ? 'speciesStrainSpeciesCodeUnusable'
        : 'speciesCodeDataIssue';

  // A name can come back after several updates; show each one once.
  const shownPreviousNames = [...new Set(previousNames)];

  const summaryParts = [
    `${strainCount} ${t(strainCount === 1 ? 'speciesCatalogStrain' : 'speciesCatalogStrains')}`,
  ];
  if (boxCount !== null && activeBoxCount !== null) {
    summaryParts.push(
      `${boxCount} ${t(boxCount === 1 ? 'speciesDetailBox' : 'commonBoxCountPlural')} ${t(activeBoxCount === 1 ? 'speciesPageActiveOne' : 'speciesPageActiveOther').replace('{count}', String(activeBoxCount))}`,
    );
  }

  return (
    <section
      className={`species-page ${styles.root}`}
      aria-labelledby="species-page-title"
    >
      {back}

      <header className={`species-page-header ${styles.header}`}>
        <div className={styles.heading}>
          <h1
            id="species-page-title"
            className={`species-page-title ${styles.title}`}
          >
            {name}
            {code ? (
              <>
                {' '}
                <span className={styles.code}>{code}</span>
              </>
            ) : null}
          </h1>
          <p className={`species-page-summary ${styles.summary}`}>
            {summaryParts.join(', ')}
          </p>
          {wormsAphiaId != null ? (
            <a
              className={styles.worms}
              href={wormsUrl ?? undefined}
              target="_blank"
              rel="noreferrer"
            >
              {t('speciesCreateWormsReference')} {wormsAphiaId}
              <ExternalLink aria-hidden="true" size={12} />
            </a>
          ) : null}
          {shownPreviousNames.length > 0 ? (
            <p className={`species-page-summary ${styles.summary}`}>
              {t('speciesPreviousNames')}{' '}
              {shownPreviousNames.map((previous, index) => (
                <span key={previous}>
                  {index > 0 ? ', ' : null}
                  <em>{previous}</em>
                </span>
              ))}
            </p>
          ) : null}
        </div>
        {canAddStrain || canEditSpecies || onCheckWorms || onChangeCode ? (
          <div className={`species-page-actions ${styles.actions}`}>
            {canAddStrain ? (
              <button
                className="secondary-button"
                type="button"
                disabled={!canCreateStrain}
                aria-describedby={
                  !canCreateStrain ? 'species-code-issue' : undefined
                }
                onClick={onAddStrain}
              >
                {t('speciesStrainNew')}
              </button>
            ) : null}
            {canEditSpecies ? (
              <button
                className="secondary-button"
                type="button"
                onClick={onEditSpecies}
              >
                {t('speciesDetailIdentification')}
              </button>
            ) : null}
            {onChangeCode ? (
              <button
                className="secondary-button"
                type="button"
                onClick={onChangeCode}
              >
                {t('speciesCodeChangeAction')}
              </button>
            ) : null}
            {onCheckWorms ? (
              <button
                className="secondary-button"
                type="button"
                onClick={onCheckWorms}
              >
                {t('speciesWormsCheckAction')}
              </button>
            ) : null}
          </div>
        ) : null}
      </header>

      {statusMessage ? (
        <p
          className={`species-detail-message ${feedbackStyles.root}`}
          role="status"
        >
          {statusMessage}
        </p>
      ) : null}

      {canAddStrain && !canCreateStrain ? (
        <p
          id="species-code-issue"
          className={`species-code-issues ${feedbackStyles.root}`}
          role="alert"
        >
          {t(strainIssueKey)}
        </p>
      ) : null}

      <SpeciesStrainsPanel
        strains={strains}
        boxes={boxes}
        boxCollectionStatus={boxCollectionStatus}
        onRetryBoxCollection={onRetryBoxCollection}
        organizationId={organizationId}
        speciesName={name}
        language={language}
        onOpenBox={onOpenBox}
        onOpenZone={onOpenZone}
        onCreateBox={canAddBox ? onCreateBox : undefined}
        onEditStrain={canEditStrain ? onEditStrain : undefined}
        t={t}
      />
    </section>
  );
}
