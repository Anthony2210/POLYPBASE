import type { ReactNode } from 'react';

import type { Language, TranslationKey, Translator } from '../i18n';

import type { BoxCollectionStatus } from '../utils/boxCollection';
import type {
  MemberSpeciesCapabilities,
  SpeciesTableBox,
} from '../utils/memberSpecies';
import type { SpeciesStrain } from '../utils/speciesCatalog';
import { RowActionMenu, type RowActionMenuItem } from './RowActionMenu';
import SheetHeader, {
  SheetHeaderField,
  SheetHeaderMore,
  type SheetHeaderLayout,
} from './SheetHeader';
import feedbackStyles from './SpeciesFeedback.module.css';
import styles from './SpeciesPageView.module.css';
import SpeciesStrainsPanel from './SpeciesStrainsPanel';

type SpeciesHeaderMenuAction = 'edit-name' | 'change-code' | 'check-worms';

// The one species page rendered by both entries: the member-facing route
// /species/<id> and Administration > Espèces. Inside Administration only the
// shell stays (layout and back navigation); the header, the strain blocks and
// the box tables are exactly this component. Action buttons come only from the
// server-computed capabilities; the server enforces every one of them anyway.
export default function SpeciesPageView({
  layout = 'desktop',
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
  layout?: SheetHeaderLayout;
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

  const menuActions: RowActionMenuItem<SpeciesHeaderMenuAction>[] = [];
  if (canEditSpecies) {
    menuActions.push({
      action: 'edit-name',
      label: t('speciesPageEditName'),
    });
  }
  if (onChangeCode) {
    menuActions.push({
      action: 'change-code',
      label: t('speciesCodeChangeAction'),
    });
  }
  if (onCheckWorms) {
    menuActions.push({
      action: 'check-worms',
      label: t('speciesWormsCheckAction'),
    });
  }

  function handleMenuAction(action: SpeciesHeaderMenuAction) {
    if (action === 'edit-name') onEditSpecies?.();
    else if (action === 'change-code') onChangeCode?.();
    else if (action === 'check-worms') onCheckWorms?.();
  }

  const inactiveBoxCount =
    boxCount !== null && activeBoxCount !== null
      ? Math.max(0, boxCount - activeBoxCount)
      : null;

  return (
    <section
      className={`species-page ${styles.root}`}
      aria-labelledby="species-page-title"
    >
      {back}

      <SheetHeader
        layout={layout}
        title={name}
        titleAs="h1"
        titleProps={{ id: 'species-page-title' }}
        subtitle={
          code ? (
            <span className={`species-page-code ${styles.code}`}>{code}</span>
          ) : null
        }
        hooks={{
          identity: 'species-page-heading',
          fields: 'species-page-fields',
          actions: 'species-page-actions',
          footer: 'species-page-previous',
        }}
        fields={
          <>
            <SheetHeaderField label={t('taxonomyStrains')}>
              {strainCount}
            </SheetHeaderField>
            {boxCount !== null &&
            activeBoxCount !== null &&
            inactiveBoxCount !== null ? (
              <>
                <SheetHeaderField label={t('adminLabActiveBoxes')}>
                  {activeBoxCount}
                </SheetHeaderField>
                <SheetHeaderField label={t('speciesPageInactiveBoxes')}>
                  {inactiveBoxCount}
                </SheetHeaderField>
              </>
            ) : null}
            {wormsAphiaId != null ? (
              <SheetHeaderField label={t('speciesCreateWormsReference')}>
                {wormsUrl ? (
                  <a
                    className="entity-link"
                    href={wormsUrl}
                    target="_blank"
                    rel="noreferrer"
                  >
                    {wormsAphiaId}
                  </a>
                ) : (
                  wormsAphiaId
                )}
              </SheetHeaderField>
            ) : null}
          </>
        }
        actions={
          canAddStrain || menuActions.length > 0 ? (
            <>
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
              {menuActions.length > 0 ? (
                <SheetHeaderMore className="species-header-more">
                  <RowActionMenu
                    orientation="horizontal"
                    ariaLabel={`${t('boxHeaderMoreActions')} ${name}`}
                    actions={menuActions}
                    onAction={handleMenuAction}
                  />
                </SheetHeaderMore>
              ) : null}
            </>
          ) : undefined
        }
        footer={
          shownPreviousNames.length > 0 ? (
            <p
              className={`species-page-previous-names ${styles.previousNames}`}
            >
              {t('speciesPreviousNames')}{' '}
              {shownPreviousNames.map((previous, index) => (
                <span key={previous}>
                  {index > 0 ? ', ' : null}
                  <em>{previous}</em>
                </span>
              ))}
            </p>
          ) : undefined
        }
      />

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
