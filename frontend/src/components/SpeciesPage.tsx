import { ExternalLink } from 'lucide-react';
import { useEffect, useState } from 'react';

import { ApiError, apiGet } from '../api/client';
import type { Language, TranslationKey, Translator } from '../i18n';
import type { BoxItem } from '../types';
import type { BoxCollectionStatus } from '../utils/boxCollection';
import {
  memberSpeciesBoxesPath,
  memberSpeciesDetailPath,
  type MemberSpeciesBoxesResponse,
  type MemberSpeciesDetail,
} from '../utils/memberSpecies';
import DetailBackButton from './DetailBackButton';
import PageLoader from './PageLoader';
import SpeciesStrainsPanel from './SpeciesStrainsPanel';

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

// The member-facing species page, outside /administration: every active member
// of the active institution, on every device. Content mirrors the
// Administration species detail page (species, strains, boxes); the action
// buttons come only from the server-computed capabilities.
export default function SpeciesPage({
  speciesId,
  organizationId,
  language,
  onOpenBox,
  onOpenZone,
  onCreateBox,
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
  onBack: () => void;
  t: Translator;
}) {
  const [detail, setDetail] = useState<LoadState<MemberSpeciesDetail>>({
    status: 'loading',
  });
  const [boxes, setBoxes] = useState<LoadState<BoxItem[]>>({
    status: 'loading',
  });
  const [version, setVersion] = useState(0);

  // organizationId re-scopes the reads when the active institution changes;
  // version is the explicit retry trigger after an error.
  // biome-ignore lint/correctness/useExhaustiveDependencies: the effect reads no prop directly but must rerun on institution and retry changes.
  useEffect(() => {
    let isCurrent = true;
    setDetail({ status: 'loading' });
    setBoxes({ status: 'loading' });
    apiGet<MemberSpeciesDetail>(memberSpeciesDetailPath(speciesId), {
      cache: 'no-store',
    })
      .then((data) => {
        if (isCurrent) setDetail({ status: 'ready', data });
      })
      .catch((error) => {
        if (isCurrent) setDetail(failedState(error));
      });
    apiGet<MemberSpeciesBoxesResponse>(memberSpeciesBoxesPath(speciesId), {
      cache: 'no-store',
    })
      .then((data) => {
        if (isCurrent) setBoxes({ status: 'ready', data: data.boxes });
      })
      .catch((error) => {
        if (isCurrent) setBoxes(failedState(error));
      });
    return () => {
      isCurrent = false;
    };
  }, [speciesId, organizationId, version]);

  const back = <DetailBackButton label={t('back')} onBack={onBack} />;

  if (detail.status === 'loading') {
    return (
      <section className="species-page" aria-busy="true">
        {back}
        <PageLoader variant="pilotage" label={t('loading')} />
      </section>
    );
  }

  if (detail.status !== 'ready') {
    const message: TranslationKey =
      detail.status === 'forbidden'
        ? 'speciesCatalogForbidden'
        : detail.status === 'not_found'
          ? 'speciesDetailNotFound'
          : 'speciesDetailLoadError';
    return (
      <section className="species-page">
        {back}
        <div
          className={
            detail.status === 'not_found'
              ? 'species-admin-notice'
              : 'species-admin-notice is-error'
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
  const code = data.species_code;
  const boxCollectionStatus: BoxCollectionStatus =
    boxes.status === 'ready'
      ? 'ready'
      : boxes.status === 'error' ||
          boxes.status === 'forbidden' ||
          boxes.status === 'not_found'
        ? 'error'
        : 'loading';
  const canAddBox = data.capabilities.can_add_box === true;

  return (
    <section className="species-page" aria-labelledby="species-page-title">
      {back}

      <header className="species-page-header">
        <h1 id="species-page-title" className="species-page-title">
          {name}
          {code ? (
            <span className="species-page-code">{`(${code})`}</span>
          ) : null}
        </h1>
        <p className="species-page-summary">
          {`${data.strain_count} ${t(data.strain_count === 1 ? 'speciesCatalogStrain' : 'speciesCatalogStrains')}, ${data.box_count} ${t(data.box_count === 1 ? 'speciesDetailBox' : 'commonBoxCountPlural')} ${t(data.active_box_count === 1 ? 'speciesPageActiveOne' : 'speciesPageActiveOther').replace('{count}', String(data.active_box_count))}`}
          {data.worms_aphia_id != null ? (
            <>
              {', '}
              <a
                href={data.worms_url ?? undefined}
                target="_blank"
                rel="noreferrer"
              >
                {t('speciesCreateWormsReference')} {data.worms_aphia_id}
                <ExternalLink aria-hidden="true" size={12} />
              </a>
            </>
          ) : null}
        </p>
      </header>

      <SpeciesStrainsPanel
        strains={data.strains}
        boxes={boxes.status === 'ready' ? boxes.data : []}
        boxCollectionStatus={boxCollectionStatus}
        onRetryBoxCollection={() => setVersion((value) => value + 1)}
        organizationId={organizationId}
        speciesName={name}
        language={language}
        onOpenBox={onOpenBox}
        onOpenZone={onOpenZone}
        onCreateBox={canAddBox ? onCreateBox : undefined}
        t={t}
      />
    </section>
  );
}
