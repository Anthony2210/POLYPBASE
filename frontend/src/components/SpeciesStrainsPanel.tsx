import { useMemo, useState } from 'react';

import { getBoxStatusPresentation } from '../boxStatus';
import type { Language, TranslationKey, Translator } from '../i18n';
import type { SpeciesTableBox } from '../utils/memberSpecies';
import type { BoxCollectionStatus } from '../utils/boxCollection';
import { formatDisplayDate } from '../utils/dateFormat';
import {
  countryName,
  groupBoxesByStrain,
  normalizeCatalogText,
  recordedStrainName,
  sortSpeciesStrains,
  type SpeciesStrain,
} from '../utils/speciesCatalog';
import BoxTrackingPreview from './BoxTrackingPreview';

import { RowActionMenu } from './RowActionMenu';
import styles from './SpeciesStrainsPanel.module.css';
import feedbackStyles from './SpeciesFeedback.module.css';

const BOX_PAGE_SIZE = 50;

// Strains stay visible with their recorded metadata and Boxes. Box counts
// come from the complete institutional collection only, never a partial cache.
export default function SpeciesStrainsPanel({
  strains,
  boxes,
  boxCollectionStatus,
  onRetryBoxCollection,
  organizationId,
  speciesName,
  language,
  onOpenBox,
  onOpenZone,
  onCreateBox,
  onEditStrain,
  t,
}: {
  strains: readonly SpeciesStrain[];
  boxes: readonly SpeciesTableBox[];
  boxCollectionStatus: BoxCollectionStatus;
  onRetryBoxCollection: () => void;
  organizationId: number;

  speciesName: string;

  language: Language;
  onOpenBox: (boxId: number, code: string) => void;
  onOpenZone: (zoneId: number) => void;
  onCreateBox?: (strainId: number) => void;
  onEditStrain?: (strain: SpeciesStrain) => void;
  t: Translator;
}) {
  const sortedStrains = useMemo(() => sortSpeciesStrains(strains), [strains]);
  const isCollectionReady = boxCollectionStatus === 'ready';
  const boxesByStrain = useMemo(
    () =>
      groupBoxesByStrain(
        isCollectionReady ? boxes : [],
        strains.map((strain) => strain.id),
        organizationId,
      ),
    [boxes, isCollectionReady, organizationId, strains],
  );

  const strainsWithBoxes = isCollectionReady
    ? sortedStrains.filter(
        (strain) => (boxesByStrain.get(strain.id)?.length ?? 0) > 0,
      )
    : sortedStrains;
  const strainsWithoutBoxes = isCollectionReady
    ? sortedStrains.filter(
        (strain) => (boxesByStrain.get(strain.id)?.length ?? 0) === 0,
      )
    : [];

  return (
    <div className={`species-strains-panel ${styles.root}`}>
      {boxCollectionStatus === 'error' ? (
        <div
          className={`species-admin-notice is-error ${feedbackStyles.root}`}
          role="alert"
        >
          <p>{t('boxCollectionLoadError')}</p>
          <button
            className="secondary-button"
            type="button"
            onClick={onRetryBoxCollection}
          >
            {t('commonTryAgain')}
          </button>
        </div>
      ) : null}

      {strainsWithBoxes.length ? (
        <ul className="species-strain-list">
          {strainsWithBoxes.map((strain) => (
            <StrainItem
              key={strain.id}
              strain={strain}
              // Null until the complete collection is loaded: no count is derived from a partial list.
              boxes={
                isCollectionReady ? (boxesByStrain.get(strain.id) ?? []) : null
              }
              isCollectionLoading={
                boxCollectionStatus !== 'ready' &&
                boxCollectionStatus !== 'error'
              }
              speciesName={speciesName}
              language={language}
              onOpenBox={onOpenBox}
              onOpenZone={onOpenZone}
              onCreateBox={onCreateBox}
              onEditStrain={onEditStrain}
              t={t}
            />
          ))}
        </ul>
      ) : null}

      {strainsWithoutBoxes.length ? (
        <section
          className={styles.noBoxGroup}
          aria-labelledby="species-empty-strains-title"
        >
          <h2 id="species-empty-strains-title" className={styles.noBoxTitle}>
            {t('speciesStrainsWithoutBoxes')}
          </h2>
          <ul className={styles.noBoxCard}>
            {strainsWithoutBoxes.map((strain) => (
              <li className={styles.noBoxRow} key={strain.id}>
                <div className={styles.noBoxSummary}>
                  <h3 className={styles.noBoxCode}>{strain.code}</h3>
                  <StrainMetadata strain={strain} language={language} t={t} />
                </div>
                {(strain.is_owned && onEditStrain) ||
                (strain.is_box_usable && onCreateBox) ? (
                  <div className={styles.actions}>
                    {strain.is_owned && onEditStrain ? (
                      <button
                        className="secondary-button"
                        type="button"
                        onClick={() => onEditStrain(strain)}
                      >
                        {t('speciesStrainEdit')}
                      </button>
                    ) : null}
                    {strain.is_box_usable && onCreateBox ? (
                      <button
                        className="secondary-button"
                        type="button"
                        onClick={() => onCreateBox(strain.id)}
                      >
                        {t('createBoxNew')}
                      </button>
                    ) : null}
                  </div>
                ) : null}
              </li>
            ))}
          </ul>
        </section>
      ) : null}

      {!strains.length ? (
        <p className="species-detail-empty">{t('speciesDetailNoStrains')}</p>
      ) : null}
    </div>
  );
}

const ACQUISITION_KEYS: Record<string, TranslationKey> = {
  field_collection: 'strainAcquisitionFieldCollection',
  artificial_fertilization_wild: 'strainAcquisitionFertilizationWild',
  artificial_fertilization_captive: 'strainAcquisitionFertilizationCaptive',
  reproduction: 'speciesStrainOriginReproduction',
  donation: 'strainAcquisitionDonation',
  exchange: 'speciesStrainOriginExchange',
  unknown: 'speciesStrainOriginUnknown',
};

function StrainMetadata({
  strain,
  language,
  t,
}: {
  strain: SpeciesStrain;
  language: Language;
  t: Translator;
}) {
  const countryCode = strain.recorded_country_code;
  const country = countryCode ? countryName(countryCode, language) : null;
  const countryPart =
    country ??
    (strain.recorded_country_unknown
      ? t('strainProvenanceCountryUnknown')
      : null);
  const recordedLocation = strain.recorded_provenance_name;
  const countryLabels = countryCode
    ? new Set(
        [language, 'fr', 'en', 'ja'].map((locale) =>
          normalizeCatalogText(countryName(countryCode, locale)),
        ),
      )
    : null;
  const locationDuplicatesCountry = Boolean(
    countryLabels &&
      recordedLocation &&
      countryLabels.has(normalizeCatalogText(recordedLocation)),
  );
  const locationPart = locationDuplicatesCountry
    ? null
    : (recordedLocation ??
      (strain.recorded_location_unknown
        ? t('strainProvenanceLocationUnknown')
        : null));
  const provenanceParts = [countryPart, locationPart].filter(
    (part): part is string => Boolean(part),
  );
  const provenance = provenanceParts.length
    ? provenanceParts.join(', ')
    : t('speciesStrainNoProvenance');
  const sourceType = strain.origin?.source_type;
  const acquisitionKey =
    sourceType && Object.keys(ACQUISITION_KEYS).includes(sourceType)
      ? ACQUISITION_KEYS[sourceType as keyof typeof ACQUISITION_KEYS]
      : undefined;
  const acquisition = acquisitionKey
    ? t(acquisitionKey)
    : t('speciesStrainNoProvenance');
  const originInstitution = strain.origin?.origin_institution_name || null;

  return (
    <dl className={styles.metadata}>
      <div>
        <dt>{t('speciesStrainProvenance')}</dt>{' '}
        <dd className={styles['species-strain-provenance']}>{provenance}</dd>
      </div>
      <div>
        <dt>{t('speciesStrainAcquisition')}</dt> <dd>{acquisition}</dd>
      </div>
      {originInstitution ? (
        <div>
          <dt>{t('speciesStrainOrigin')}</dt>{' '}
          <dd className={styles['species-strain-provenance']}>
            {originInstitution}
          </dd>
        </div>
      ) : null}
    </dl>
  );
}

function StrainItem({
  strain,
  boxes,
  isCollectionLoading,
  speciesName,
  language,
  onOpenBox,
  onOpenZone,
  onCreateBox,
  onEditStrain,
  t,
}: {
  key?: number;
  strain: SpeciesStrain;

  boxes: readonly SpeciesTableBox[] | null;
  isCollectionLoading: boolean;

  speciesName: string;
  language: Language;

  onOpenBox: (boxId: number, code: string) => void;
  onOpenZone: (zoneId: number) => void;
  onCreateBox?: (strainId: number) => void;
  onEditStrain?: (strain: SpeciesStrain) => void;
  t: Translator;
}) {
  const [areAllBoxesShown, setAreAllBoxesShown] = useState(false);
  const name = recordedStrainName(strain, language);
  const origin = strain.origin;
  const description = strain.translations?.[language]?.description;
  const notes = strain.notes?.trim() || '';
  const bodyId = `species-strain-${strain.id}`;
  const shownBoxes =
    boxes && !areAllBoxesShown ? boxes.slice(0, BOX_PAGE_SIZE) : boxes;

  return (
    <li className={`species-strain ${styles.card}`}>
      <header className={styles.cardHeader}>
        <div className={styles['species-strain-heading']}>
          <div className={styles['species-strain-summary']}>
            <h2 className={styles['species-strain-name']}>
              <em>{strain.code}</em>
            </h2>
            <StrainMetadata strain={strain} language={language} t={t} />
          </div>
          {(strain.is_owned && onEditStrain) ||
          (strain.is_box_usable && onCreateBox) ? (
            <div className={styles.actions}>
              {strain.is_owned && onEditStrain ? (
                <button
                  className="secondary-button"
                  type="button"
                  onClick={() => onEditStrain(strain)}
                >
                  {t('speciesStrainEdit')}
                </button>
              ) : null}
              {strain.is_box_usable && onCreateBox ? (
                <button
                  className="secondary-button"
                  type="button"
                  onClick={() => onCreateBox(strain.id)}
                >
                  {t('createBoxNew')}
                </button>
              ) : null}
            </div>
          ) : null}
        </div>
        {name || description || origin || notes ? (
          <dl className="species-strain-facts">
            {name ? (
              <div>
                <dt>{t('taxonomyNameByLanguage')}</dt>
                <dd>{name}</dd>
              </div>
            ) : null}

            {description ? (
              <div>
                <dt>{t('taxonomyDescriptionByLanguage')}</dt>
                <dd>{description}</dd>
              </div>
            ) : null}

            {origin ? (
              <>
                {origin.event_date ? (
                  <div>
                    <dt>{t('speciesStrainOriginDate')}</dt>
                    <dd>{formatDisplayDate(origin.event_date)}</dd>
                  </div>
                ) : null}

                {origin.description ? (
                  <div>
                    <dt>{t('movementOrigin')}</dt>
                    <dd>{origin.description}</dd>
                  </div>
                ) : null}
                {origin.latitude != null ? (
                  <div>
                    <dt>{t('speciesStrainLatitude')}</dt>
                    <dd>{origin.latitude}</dd>
                  </div>
                ) : null}
                {origin.longitude != null ? (
                  <div>
                    <dt>{t('speciesStrainLongitude')}</dt>
                    <dd>{origin.longitude}</dd>
                  </div>
                ) : null}
                {origin.technique ? (
                  <div>
                    <dt>{t('speciesStrainTechnique')}</dt>
                    <dd>{origin.technique}</dd>
                  </div>
                ) : null}
              </>
            ) : null}
            {notes ? (
              <div>
                <dt>{t('auditMetaNotes')}</dt>
                <dd>{notes}</dd>
              </div>
            ) : null}
          </dl>
        ) : null}
        {!strain.is_box_usable ? (
          <p className="species-strain-notes">
            <span>{t('speciesCatalogNotBoxUsable')}</span>
          </p>
        ) : null}
      </header>

      <div className="species-strain-body" id={bodyId}>
        {isCollectionLoading ? (
          <p className="species-detail-empty" role="status">
            {t('speciesStrainBoxesLoading')}
          </p>
        ) : null}

        {shownBoxes?.length ? (
          // Same row layout and classes as the Box Inventory.
          <div className="box-inventory-list species-box-list">
            <div className="box-inventory-table-head" aria-hidden="true">
              <span>{t('commonBox')}</span>
              <span>{t('zoneLabel')}</span>
              <span>{t('boxInventoryDates')}</span>
              <span>{t('commonLatestRecord')}</span>
              <span />
            </div>
            {shownBoxes.map((box) => (
              <SpeciesBoxRow
                key={box.id}
                box={box}
                speciesName={speciesName}
                language={language}
                onOpenBox={onOpenBox}
                onOpenZone={onOpenZone}
                t={t}
              />
            ))}
          </div>
        ) : null}
        {boxes && shownBoxes && shownBoxes.length < boxes.length ? (
          <button
            className="secondary-button code-change-more"
            type="button"
            onClick={() => setAreAllBoxesShown(true)}
          >
            {t('speciesCodeChangeShowAllBoxes').replace(
              '{count}',
              String(boxes.length),
            )}
          </button>
        ) : null}
      </div>
    </li>
  );
}

function SpeciesBoxRow({
  box,
  speciesName,
  language,
  onOpenBox,
  onOpenZone,
  t,
}: {
  key?: number;
  box: SpeciesTableBox;
  speciesName: string;
  language: Language;
  onOpenBox: (boxId: number, code: string) => void;
  onOpenZone: (zoneId: number) => void;
  t: Translator;
}) {
  const status = getBoxStatusPresentation(box.status, language);
  // As in the Inventory, an inactive or transferred Box has no current location.
  const currentZone =
    box.status === 'inactive' || box.status === 'transferred'
      ? null
      : box.thermal_zone;
  const measurement = box.latest_measurement;
  return (
    <article
      className={`box-inventory-row is-${status.tone}`}
      aria-label={`${box.global_code}, ${status.label}`}
    >
      {box.status !== 'active' ? (
        <span className="box-inventory-row-status">
          {box.status === 'pending_review'
            ? t('boxInventoryReviewMarker')
            : status.label}
        </span>
      ) : null}
      <div
        className="box-inventory-cell box-inventory-identity"
        data-label={t('commonBox')}
      >
        {/* The Inventory's own tracking preview: real data, loaded only when opened. */}
        <BoxTrackingPreview
          boxId={box.id}
          code={box.global_code}
          speciesName={speciesName}
          language={language}
          onOpenBox={onOpenBox}
          t={t}
        />
      </div>
      <div
        className="box-inventory-cell box-inventory-location"
        data-label={t('zoneLabel')}
      >
        {currentZone ? (
          <a
            href={`/zones/${currentZone.id}`}
            onClick={(event) => {
              if (
                event.button !== 0 ||
                event.ctrlKey ||
                event.metaKey ||
                event.shiftKey ||
                event.altKey
              )
                return;
              event.preventDefault();
              onOpenZone(currentZone.id);
            }}
          >
            {currentZone.name}
          </a>
        ) : (
          <span className="is-muted">{t('noZone')}</span>
        )}
      </div>
      <div
        className="box-inventory-cell box-inventory-dates"
        data-label={t('boxInventoryDates')}
      >
        {/* Species display convention: scientific bounds, never technical timestamps. */}
        <span>
          <small>{t('createdOn')}</small>
          <strong>
            {box.first_measurement_on
              ? formatDisplayDate(box.first_measurement_on)
              : t('boxInventoryNoData')}
          </strong>
        </span>
        <span>
          <small>{t('commonLatestRecord')}</small>
          <strong>
            {box.last_measurement_on
              ? formatDisplayDate(box.last_measurement_on)
              : t('boxInventoryNoData')}
          </strong>
        </span>
      </div>
      <div
        className="box-inventory-cell box-inventory-counts"
        data-label={t('commonLatestRecord')}
      >
        {/* Zero is a real count; no measurement is shown as such, never as 0. */}
        {measurement ? (
          <>
            <span>
              <strong>{measurement.polyp_count}</strong>
              <small>{t('polyps')}</small>
            </span>
            <span>
              <strong>{measurement.ephyrae_count}</strong>
              <small>{t('ephyraeFull')}</small>
            </span>
          </>
        ) : (
          <span className="box-inventory-no-measurement">
            {t('boxInventoryNoMeasurement')}
          </span>
        )}
      </div>
      <div
        className="box-inventory-cell box-inventory-actions"
        data-label={t('boxInventoryActions')}
      >
        <RowActionMenu
          ariaLabel={`${t('boxInventoryActions')} ${box.global_code}`}
          actions={[{ action: 'open', label: t('createBoxOpenCreated') }]}
          onAction={() => onOpenBox(box.id, box.global_code)}
        />
      </div>
    </article>
  );
}
