import { useCallback, useEffect, useRef, useState } from 'react';

import { ApiError, apiGet } from '../api/client';
import { useIsDesktopApp } from '../hooks/useIsDesktopApp';
import { useIsPhoneLayout } from '../hooks/useIsPhoneLayout';
import type { Language, TranslationKey, Translator } from '../i18n';

import type { BoxCollectionStatus } from '../utils/boxCollection';
import {
  memberSpeciesBoxesPath,
  memberSpeciesDetailPath,
  type MemberSpeciesBoxesResponse,
  type MemberSpeciesDetail,
  type SpeciesTableBox,
} from '../utils/memberSpecies';
import {
  type HistoricalSpeciesDetail,
  type InstitutionSpeciesDetail,
  type SpeciesStrain,
  isUsableSpeciesCode,
} from '../utils/speciesCatalog';
import {
  type SpeciesCodeChangeApplied,
  subscribeSpeciesCodeChangeApplied,
} from '../utils/speciesCodeChange';
import { fillTemplate } from '../utils/template';
import DetailBackButton from './DetailBackButton';
import PageLoader from './PageLoader';
import SpeciesCodeChangeDialog from './SpeciesCodeChangeDialog';
import SpeciesPageView from './SpeciesPageView';
import SpeciesWormsCheckDialog from './SpeciesWormsCheckDialog';
import {
  SpeciesFormDialog,
  StrainCreateDialog,
} from './SpeciesStrainsAdminSection';
import StrainEditDialog from './StrainEditDialog';
import pageStyles from './SpeciesPageView.module.css';
import feedbackStyles from './SpeciesFeedback.module.css';

type LoadState<T> =
  | { status: 'loading' }
  | { status: 'error' }
  | { status: 'forbidden' }
  | { status: 'not_found' }
  | { status: 'ready'; data: T };

function failedState(error: unknown): LoadState<never> {
  if (error instanceof ApiError && error.status === 403)
    return { status: 'forbidden' };
  if (error instanceof ApiError && error.status === 404)
    return { status: 'not_found' };
  return { status: 'error' };
}

// Administration routes used by the admin-only actions of this page (add a
// strain, scientific name and WoRMS). They stay Admin-only server-side; the
// header buttons are capability-gated and the server enforces the role.
const adminProfilePath = (id: number) =>
  `/api/admin/institution-species/${id}/`;
const adminHistoricalPath = (speciesId: number) =>
  `/api/admin/institution-species/historical/${speciesId}/`;
const adminProfileStrainsPath = (id: number) =>
  `/api/admin/institution-species/${id}/strains/`;
const adminHistoricalStrainsPath = (speciesId: number) =>
  `/api/admin/institution-species/historical/${speciesId}/strains/`;

// The member-facing species page, outside /administration: every active member
// of the active institution, on every device. It renders the same page
// component as Administration > Espèces (SpeciesPageView); the action buttons
// come only from the server-computed capabilities.
export default function SpeciesPage({
  speciesId,
  organizationId,
  language,
  onOpenBox,
  onOpenZone,
  onCreateBox,
  onSpeciesCodeChanged,
  onBack,
  t,
}: {
  speciesId: number;
  organizationId: number;
  language: Language;
  onOpenBox: (boxId: number, code: string) => void;
  onOpenZone: (zoneId: number) => void;
  // Present only when the server capability can_add_box is true.
  onCreateBox?: (strainId: number) => void;
  onSpeciesCodeChanged?: (applied: SpeciesCodeChangeApplied) => void;
  onBack: () => void;
  t: Translator;
}) {
  const isDesktopApp = useIsDesktopApp();
  const isPhoneLayout = useIsPhoneLayout();
  const headerLayout = isPhoneLayout
    ? 'phone'
    : isDesktopApp
      ? 'desktop'
      : 'tablet';
  const [detail, setDetail] = useState<LoadState<MemberSpeciesDetail>>({
    status: 'loading',
  });
  const [boxes, setBoxes] = useState<LoadState<SpeciesTableBox[]>>({
    status: 'loading',
  });
  const [version, setVersion] = useState(0);
  const [isStrainCreateOpen, setIsStrainCreateOpen] = useState(false);
  const [editingStrain, setEditingStrain] = useState<SpeciesStrain | null>(
    null,
  );
  const [isEditOpen, setIsEditOpen] = useState(false);
  const [isWormsCheckOpen, setIsWormsCheckOpen] = useState(false);
  const [codeChangeDialog, setCodeChangeDialog] = useState<{
    profileId: number;
    speciesName: string;
    currentCode: string | null;
    initialProposedCode?: string;
  } | null>(null);
  const [codeChangeConfirmation, setCodeChangeConfirmation] = useState<
    string | null
  >(null);
  const [editProfile, setEditProfile] =
    useState<InstitutionSpeciesDetail | null>(null);
  const [editExisting, setEditExisting] =
    useState<HistoricalSpeciesDetail | null>(null);
  const handledCodeChangeIdsRef = useRef<Set<string>>(new Set());
  const onSpeciesCodeChangedRef = useRef(onSpeciesCodeChanged);
  onSpeciesCodeChangedRef.current = onSpeciesCodeChanged;
  const tRef = useRef(t);
  tRef.current = t;

  const handleCodeChangeApplied = useCallback(
    (applied: SpeciesCodeChangeApplied) => {
      if (handledCodeChangeIdsRef.current.has(applied.request_id)) return;
      handledCodeChangeIdsRef.current.add(applied.request_id);
      setCodeChangeDialog(null);
      setCodeChangeConfirmation(
        fillTemplate(tRef.current('speciesCodeChangeSuccessMessage'), {
          old: applied.old_code,
          new: applied.new_code,
        }),
      );
      setVersion((value) => value + 1);
      onSpeciesCodeChangedRef.current?.(applied);
    },
    [],
  );

  const loadedProfileId =
    detail.status === 'ready' ? detail.data.institution_species_id : null;

  // Catch completion even if the dialog unmounted during an in-flight request (e.g. window resize).
  useEffect(() => {
    const profileId = codeChangeDialog?.profileId ?? loadedProfileId;
    if (profileId == null) return undefined;
    return subscribeSpeciesCodeChangeApplied(
      organizationId,
      profileId,
      handleCodeChangeApplied,
    );
  }, [
    organizationId,
    loadedProfileId,
    codeChangeDialog?.profileId,
    handleCodeChangeApplied,
  ]);

  // organizationId re-scopes the reads when the active institution changes;
  // version is the explicit retry trigger after an error.
  // biome-ignore lint/correctness/useExhaustiveDependencies: the effect reads no prop directly but must rerun on institution and retry changes.
  useEffect(() => {
    let isCurrent = true;
    const controller = new AbortController();
    const options = { cache: 'no-store', signal: controller.signal } as const;
    setDetail({ status: 'loading' });
    setBoxes({ status: 'loading' });
    apiGet<MemberSpeciesDetail>(memberSpeciesDetailPath(speciesId), options)
      .then((data) => {
        if (isCurrent) setDetail({ status: 'ready', data });
      })
      .catch((error) => {
        if (isCurrent) setDetail(failedState(error));
      });
    apiGet<MemberSpeciesBoxesResponse>(
      memberSpeciesBoxesPath(speciesId),
      options,
    )
      .then((data) => {
        if (isCurrent) setBoxes({ status: 'ready', data: data.boxes });
      })
      .catch((error) => {
        if (isCurrent) setBoxes(failedState(error));
      });
    return () => {
      isCurrent = false;
      controller.abort();
    };
  }, [speciesId, organizationId, version]);

  const back = <DetailBackButton label={t('back')} onBack={onBack} />;
  const codeChangeModal =
    isDesktopApp && codeChangeDialog ? (
      <SpeciesCodeChangeDialog
        organizationId={organizationId}
        profileId={codeChangeDialog.profileId}
        speciesName={codeChangeDialog.speciesName}
        currentCode={codeChangeDialog.currentCode}
        initialProposedCode={codeChangeDialog.initialProposedCode}
        t={t}
        onClose={() => setCodeChangeDialog(null)}
        onApplied={handleCodeChangeApplied}
        onReload={() => {
          setCodeChangeDialog(null);
          setVersion((value) => value + 1);
        }}
      />
    ) : null;

  if (detail.status === 'loading') {
    return (
      <>
        <section className={`species-page ${pageStyles.root}`} aria-busy="true">
          {back}
          <PageLoader variant="pilotage" label={t('loading')} />
        </section>
        {codeChangeModal}
      </>
    );
  }

  if (detail.status !== 'ready') {
    const message: TranslationKey =
      detail.status === 'forbidden'
        ? 'commonAccessDenied'
        : detail.status === 'not_found'
          ? 'speciesDetailNotFound'
          : 'speciesDetailLoadError';
    return (
      <section className={`species-page ${pageStyles.root}`}>
        {back}
        <div
          className={
            detail.status === 'not_found'
              ? `species-admin-notice ${feedbackStyles.root}`
              : `species-admin-notice is-error ${feedbackStyles.root}`
          }
          role="alert"
        >
          <p>{t(message)}</p>
          {detail.status === 'error' ? (
            <button
              className="secondary-button"
              type="button"
              onClick={() => setVersion((value) => value + 1)}
            >
              {t('commonRetry')}
            </button>
          ) : null}
        </div>
      </section>
    );
  }

  const data = detail.data;
  const name = data.scientific_name || data.shared_scientific_name;
  const capabilities = data.capabilities;
  // Admin-only, on institutional information with a WoRMS reference.
  const wormsCheckProfileId =
    capabilities.can_use_worms === true &&
    data.institution_species_id != null &&
    data.worms_aphia_id != null
      ? data.institution_species_id
      : null;
  // Admin-only, desktop-only, on an institutional profile.
  const codeChangeProfileId =
    isDesktopApp &&
    capabilities.can_edit_species === true &&
    data.institution_species_id != null
      ? data.institution_species_id
      : null;
  const boxCollectionStatus: BoxCollectionStatus =
    boxes.status === 'ready'
      ? 'ready'
      : boxes.status === 'error' ||
          boxes.status === 'forbidden' ||
          boxes.status === 'not_found'
        ? 'error'
        : 'loading';

  // Admin-only actions open the existing Administration dialogs; the writes
  // themselves stay on the Admin-only routes, checked server-side.
  function openAddStrain() {
    if (!capabilities.can_add_strain || !data.can_create_strain) return;
    setIsStrainCreateOpen(true);
  }

  async function openEditSpecies() {
    if (!capabilities.can_edit_species && !capabilities.can_use_worms) return;
    try {
      if (data.institution_species_id != null) {
        const profile = await apiGet<InstitutionSpeciesDetail>(
          adminProfilePath(data.institution_species_id),
          { cache: 'no-store' },
        );
        setEditExisting(null);
        setEditProfile(profile);
      } else {
        const historical = await apiGet<HistoricalSpeciesDetail>(
          adminHistoricalPath(data.species_id),
          { cache: 'no-store' },
        );
        // Old URLs remain valid after association; use the revision-protected local detail.
        if (historical.institution_species_id != null) {
          const profile = await apiGet<InstitutionSpeciesDetail>(
            adminProfilePath(historical.institution_species_id),
            { cache: 'no-store' },
          );
          setEditExisting(null);
          setEditProfile(profile);
        } else {
          setEditProfile(null);
          setEditExisting(historical);
        }
      }
      setIsEditOpen(true);
    } catch {
      // Refused by the server (never an admin): nothing to open.
    }
  }

  return (
    <>
      <SpeciesPageView
        layout={headerLayout}
        back={back}
        name={name}
        code={data.species_code}
        strainCount={data.strain_count}
        boxCount={data.box_count}
        activeBoxCount={data.active_box_count}
        wormsAphiaId={data.worms_aphia_id}
        wormsUrl={data.worms_url}
        previousNames={(data.previous_names ?? []).map(
          (previous) => previous.scientific_name,
        )}
        capabilities={capabilities}
        canCreateStrain={data.can_create_strain === true}
        strainCreationIssue={data.strain_creation_issue ?? null}
        strains={data.strains}
        boxes={boxes.status === 'ready' ? boxes.data : []}
        boxCollectionStatus={boxCollectionStatus}
        onRetryBoxCollection={() => setVersion((value) => value + 1)}
        organizationId={organizationId}
        language={language}
        onOpenBox={onOpenBox}
        onOpenZone={onOpenZone}
        onCreateBox={onCreateBox}
        onAddStrain={openAddStrain}
        onEditStrain={(strain) => {
          if (!capabilities.can_edit_strain || !strain.is_owned) return;
          setEditingStrain(strain);
        }}
        onEditSpecies={() => {
          void openEditSpecies();
        }}
        onChangeCode={
          codeChangeProfileId != null
            ? () => {
                setCodeChangeConfirmation(null);
                setCodeChangeDialog({
                  profileId: codeChangeProfileId,
                  speciesName: name,
                  currentCode: data.species_code,
                });
              }
            : undefined
        }
        onCheckWorms={
          wormsCheckProfileId != null
            ? () => setIsWormsCheckOpen(true)
            : undefined
        }
        statusMessage={codeChangeConfirmation}
        t={t}
      />

      {isWormsCheckOpen && wormsCheckProfileId != null ? (
        <SpeciesWormsCheckDialog
          profileId={wormsCheckProfileId}
          t={t}
          onClose={() => setIsWormsCheckOpen(false)}
          onApplied={() => {
            setIsWormsCheckOpen(false);
            setVersion((value) => value + 1);
          }}
          onReload={() => {
            setIsWormsCheckOpen(false);
            setVersion((value) => value + 1);
          }}
          onOpenCodeChange={
            isDesktopApp && capabilities.can_edit_species === true
              ? (applied, proposedCode) => {
                  setIsWormsCheckOpen(false);
                  setCodeChangeConfirmation(null);
                  setCodeChangeDialog({
                    profileId: applied.id,
                    speciesName: applied.scientific_name,
                    currentCode: applied.species_code,
                    initialProposedCode: proposedCode,
                  });
                  setVersion((value) => value + 1);
                }
              : undefined
          }
        />
      ) : null}

      {codeChangeModal}

      {isStrainCreateOpen && isUsableSpeciesCode(data.species_code) ? (
        <StrainCreateDialog
          speciesName={name}
          createPath={
            data.institution_species_id != null
              ? adminProfileStrainsPath(data.institution_species_id)
              : adminHistoricalStrainsPath(data.species_id)
          }
          speciesCode={data.species_code}
          language={language}
          t={t}
          onClose={() => setIsStrainCreateOpen(false)}
          onCreated={() => {
            setIsStrainCreateOpen(false);
            // Creation returns a compact projection; reread the full page.
            setVersion((value) => value + 1);
          }}
        />
      ) : null}

      {editingStrain ? (
        <StrainEditDialog
          speciesName={name}
          strain={editingStrain}
          language={language}
          t={t}
          onClose={() => setEditingStrain(null)}
          onSaved={() => {
            setEditingStrain(null);
            setVersion((value) => value + 1);
          }}
          onReload={() => {
            setEditingStrain(null);
            setVersion((value) => value + 1);
          }}
        />
      ) : null}

      {isEditOpen ? (
        <SpeciesFormDialog
          mode="edit"
          profile={editProfile ?? undefined}
          existing={editExisting ?? undefined}
          t={t}
          onClose={() => setIsEditOpen(false)}
          onSaved={() => {
            setIsEditOpen(false);
            setVersion((value) => value + 1);
          }}
          // Another species of this institution: close here; the Administration
          // entry navigates, this page only rereads on save.
          onOpenExisting={() => setIsEditOpen(false)}
          onReload={() => {
            setIsEditOpen(false);
            setVersion((value) => value + 1);
          }}
        />
      ) : null}
    </>
  );
}
