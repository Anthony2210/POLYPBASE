import { type FormEvent, useEffect, useRef, useState } from 'react';

import { ApiError, apiPatch } from '../api/client';
import useMutationDialog from '../hooks/useMutationDialog';
import type { Language, TranslationKey, Translator } from '../i18n';
import {
  ACQUISITION_TYPES,
  adminStrainPath,
  buildStrainEditPayload,
  coordinateProblems,
  type CoordinateProblem,
  getServiceFailure,
  type SpeciesStrain,
} from '../utils/speciesCatalog';
import ModalPortal from './ModalPortal';
import PolypbaseIcon from './PolypbaseIcon';
import dialogStyles from './SpeciesDialog.module.css';
import feedbackStyles from './SpeciesFeedback.module.css';

const ACQUISITION_LABEL_KEYS: Record<string, TranslationKey> = {
  donation: 'strainAcquisitionDonation',
  field_collection: 'strainAcquisitionFieldCollection',
  artificial_fertilization_wild: 'strainAcquisitionFertilizationWild',
  artificial_fertilization_captive: 'strainAcquisitionFertilizationCaptive',
  reproduction: 'speciesStrainOriginReproduction',
  exchange: 'speciesStrainOriginExchange',
};

const COORDINATE_PROBLEM_KEYS: Record<CoordinateProblem, TranslationKey> = {
  invalid: 'strainGpsInvalid',
  out_of_range: 'strainGpsOutOfRange',
  required_pair: 'strainGpsPair',
};

const DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/;

type EditFeedback = {
  content?: string;
  isStale?: boolean;
  dateError?: TranslationKey;
  latitudeError?: TranslationKey;
  longitudeError?: TranslationKey;
};

function initialAcquisitionType(strain: SpeciesStrain): string {
  const sourceType = strain.origin?.source_type ?? '';
  if (!sourceType || sourceType === 'unknown') return '';
  return sourceType;
}

function isValidIsoDate(value: string): boolean {
  if (!value) return true;
  if (!DATE_PATTERN.test(value)) return false;
  const parsed = new Date(`${value}T00:00:00Z`);
  return (
    !Number.isNaN(parsed.getTime()) &&
    parsed.toISOString().slice(0, 10) === value
  );
}

export default function StrainEditDialog({
  speciesName,
  strain,
  language,
  t,
  onClose,
  onSaved,
  onReload,
}: {
  speciesName: string;
  strain: SpeciesStrain;
  language: Language;
  t: Translator;
  onClose: () => void;
  onSaved: (updated: SpeciesStrain) => void;
  onReload: () => void;
}) {
  const initialTranslation = strain.translations?.[language];
  const initialAcquisition = initialAcquisitionType(strain);

  const [name, setName] = useState(initialTranslation?.name ?? '');
  const [description, setDescription] = useState(
    initialTranslation?.description ?? '',
  );
  const [acquisitionType, setAcquisitionType] = useState(initialAcquisition);
  const [donor, setDonor] = useState(
    strain.origin?.origin_institution_name ?? '',
  );
  const [acquisitionDate, setAcquisitionDate] = useState(
    strain.origin?.event_date ?? '',
  );
  // Keep 0 distinct from empty: only null/undefined becomes "".
  const [latitude, setLatitude] = useState(
    strain.origin?.latitude != null ? String(strain.origin.latitude) : '',
  );
  const [longitude, setLongitude] = useState(
    strain.origin?.longitude != null ? String(strain.origin.longitude) : '',
  );
  const [notes, setNotes] = useState(strain.notes ?? '');

  const [isValidationShown, setIsValidationShown] = useState(false);
  const [feedback, setFeedback] = useState<EditFeedback | null>(null);

  const { close, dialogRef, initialFocusRef, isBusy, submit } =
    useMutationDialog<HTMLInputElement>(false, onClose);
  const isMountedRef = useRef(true);
  useEffect(() => {
    isMountedRef.current = true;
    return () => {
      isMountedRef.current = false;
    };
  }, []);

  const gpsProblems = coordinateProblems(latitude, longitude);
  const dateProblem: TranslationKey | null = isValidIsoDate(
    acquisitionDate.trim(),
  )
    ? null
    : 'speciesStrainEditInvalidDate';

  const latitudeKey =
    feedback?.latitudeError ??
    (gpsProblems.latitude
      ? COORDINATE_PROBLEM_KEYS[gpsProblems.latitude]
      : null);
  const longitudeKey =
    feedback?.longitudeError ??
    (gpsProblems.longitude
      ? COORDINATE_PROBLEM_KEYS[gpsProblems.longitude]
      : null);
  const dateKey = feedback?.dateError ?? dateProblem;

  // Include legacy recorded acquisition type if present on this strain so
  // editing other fields never drops or corrupts it.
  const acquisitionOptions: string[] = [...ACQUISITION_TYPES];
  if (
    initialAcquisition &&
    !acquisitionOptions.includes(initialAcquisition) &&
    ACQUISITION_LABEL_KEYS[initialAcquisition]
  ) {
    acquisitionOptions.push(initialAcquisition);
  }

  function edit(update: () => void) {
    update();
    setFeedback(null);
  }

  function failureFeedback(error: unknown): EditFeedback {
    if (!(error instanceof ApiError)) {
      return { content: t('speciesStrainEditError') };
    }
    if (error.status === 403) {
      return { content: t('speciesCatalogActionForbidden') };
    }
    if (error.status === 404) {
      return { content: t('speciesStrainEditNotFound') };
    }
    const failure = getServiceFailure(error.data);
    if (error.status === 409 && failure?.code === 'stale_revision') {
      return {
        content: t('speciesStrainEditStale'),
        isStale: true,
      };
    }
    if (error.status === 400 && error.data && typeof error.data === 'object') {
      const data = error.data as Record<string, unknown>;
      const next: EditFeedback = {};
      if (Array.isArray(data.acquisition_date)) {
        next.dateError = 'speciesStrainEditInvalidDate';
      }
      if (Array.isArray(data.latitude)) {
        const code = String(data.latitude[0]);
        next.latitudeError =
          code === 'out_of_range'
            ? 'strainGpsOutOfRange'
            : code === 'required_pair'
              ? 'strainGpsPair'
              : 'strainGpsInvalid';
      }
      if (Array.isArray(data.longitude)) {
        const code = String(data.longitude[0]);
        next.longitudeError =
          code === 'out_of_range'
            ? 'strainGpsOutOfRange'
            : code === 'required_pair'
              ? 'strainGpsPair'
              : 'strainGpsInvalid';
      }
      if (next.dateError || next.latitudeError || next.longitudeError) {
        return next;
      }
    }
    return { content: t('speciesStrainEditError') };
  }

  async function save() {
    setIsValidationShown(true);
    if (isBusy) return;
    const invalidField = dateProblem
      ? 'strain-edit-date'
      : gpsProblems.latitude
        ? 'strain-edit-latitude'
        : gpsProblems.longitude
          ? 'strain-edit-longitude'
          : null;
    if (invalidField) {
      document.getElementById(invalidField)?.focus();
      return;
    }
    setFeedback(null);
    const payload = buildStrainEditPayload(
      {
        name,
        description,
        acquisitionType,
        donor,
        acquisitionDate,
        latitude,
        longitude,
        notes,
      },
      language,
      strain.revision ?? 1,
    );
    await submit(async () => {
      try {
        const updated = await apiPatch<SpeciesStrain>(
          adminStrainPath(strain.id),
          payload,
        );
        if (isMountedRef.current) onSaved(updated);
      } catch (requestError) {
        if (isMountedRef.current) setFeedback(failureFeedback(requestError));
      }
    });
  }

  function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    void save();
  }

  const fieldError = (id: string, key: TranslationKey | null | undefined) =>
    isValidationShown && key ? (
      <small id={id} className="strain-field-error">
        {t(key)}
      </small>
    ) : null;

  return (
    <ModalPortal>
      {/* biome-ignore lint/a11y/noStaticElementInteractions: backdrop dismisses the dialog; Escape and Close button handle keyboard access. */}
      <div
        className="modal-backdrop box-dialog-backdrop"
        role="presentation"
        onMouseDown={(event) => {
          if (event.target === event.currentTarget) close();
        }}
      >
        <section
          ref={dialogRef}
          aria-busy={isBusy}
          className={`box-dialog species-form-dialog strain-create-dialog ${dialogStyles.root}`}
          role="dialog"
          aria-modal="true"
          aria-labelledby="strain-edit-title"
          aria-describedby="strain-edit-species"
          tabIndex={-1}
        >
          <header className="box-dialog-heading">
            <div>
              <h2 id="strain-edit-title">{t('speciesStrainEdit')}</h2>
              <p id="strain-edit-species" className="strain-create-species">
                <em>{speciesName}</em> ({strain.code})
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

          <form className="box-dialog-form" onSubmit={handleSubmit} noValidate>
            <div className="box-dialog-body species-form-body">
              <fieldset className="strain-location-fieldset" disabled={isBusy}>
                <label className="strain-location-field strain-name-field">
                  <span>{t('strainName')}</span>
                  <input
                    ref={initialFocusRef}
                    value={name}
                    maxLength={150}
                    autoComplete="off"
                    onChange={(event) =>
                      edit(() => setName(event.target.value))
                    }
                  />
                </label>

                <label className="strain-location-field">
                  <span>{t('taxonomyDescriptionByLanguage')}</span>
                  <textarea
                    rows={3}
                    value={description}
                    maxLength={2000}
                    onChange={(event) =>
                      edit(() => setDescription(event.target.value))
                    }
                  />
                </label>

                <label className="strain-location-field">
                  <span>{t('strainAcquisitionType')}</span>
                  <select
                    value={acquisitionType}
                    onChange={(event) =>
                      edit(() => setAcquisitionType(event.target.value))
                    }
                  >
                    <option value="">{t('strainAcquisitionNone')}</option>
                    {acquisitionOptions.map((value) => (
                      <option key={value} value={value}>
                        {t(ACQUISITION_LABEL_KEYS[value])}
                      </option>
                    ))}
                  </select>
                </label>

                {acquisitionType === 'donation' ? (
                  <label className="strain-location-field">
                    <span>{t('strainDonorInstitution')}</span>
                    <input
                      value={donor}
                      maxLength={150}
                      autoComplete="off"
                      onChange={(event) =>
                        edit(() => setDonor(event.target.value))
                      }
                    />
                  </label>
                ) : null}

                <label className="strain-location-field">
                  <span>{t('speciesStrainOriginDate')}</span>
                  <input
                    id="strain-edit-date"
                    type="date"
                    value={acquisitionDate}
                    aria-invalid={isValidationShown && dateKey !== null}
                    aria-describedby={
                      isValidationShown && dateKey
                        ? 'strain-edit-date-error'
                        : undefined
                    }
                    onChange={(event) =>
                      edit(() => setAcquisitionDate(event.target.value))
                    }
                  />
                  {fieldError('strain-edit-date-error', dateKey)}
                </label>

                <fieldset className="strain-location-fieldset strain-gps-fieldset">
                  <legend>{t('strainGps')}</legend>
                  <div className="strain-location-new strain-gps-pair">
                    <label className="strain-location-field">
                      <span>{t('strainGpsLatitude')}</span>
                      <input
                        id="strain-edit-latitude"
                        value={latitude}
                        inputMode="decimal"
                        autoComplete="off"
                        aria-invalid={isValidationShown && latitudeKey !== null}
                        aria-describedby={
                          isValidationShown && latitudeKey
                            ? 'strain-edit-latitude-error'
                            : undefined
                        }
                        onChange={(event) =>
                          edit(() => setLatitude(event.target.value))
                        }
                      />
                      {fieldError('strain-edit-latitude-error', latitudeKey)}
                    </label>
                    <label className="strain-location-field">
                      <span>{t('strainGpsLongitude')}</span>
                      <input
                        id="strain-edit-longitude"
                        value={longitude}
                        inputMode="decimal"
                        autoComplete="off"
                        aria-invalid={
                          isValidationShown && longitudeKey !== null
                        }
                        aria-describedby={
                          isValidationShown && longitudeKey
                            ? 'strain-edit-longitude-error'
                            : undefined
                        }
                        onChange={(event) =>
                          edit(() => setLongitude(event.target.value))
                        }
                      />
                      {fieldError('strain-edit-longitude-error', longitudeKey)}
                    </label>
                  </div>
                </fieldset>

                <label className="strain-location-field">
                  <span>{t('auditMetaNotes')}</span>
                  <textarea
                    rows={3}
                    value={notes}
                    maxLength={2000}
                    onChange={(event) =>
                      edit(() => setNotes(event.target.value))
                    }
                  />
                </label>
              </fieldset>

              {feedback?.content ? (
                <div
                  className={`species-admin-notice is-error ${feedbackStyles.root}`}
                  role="alert"
                >
                  <p>{feedback.content}</p>
                  {feedback.isStale ? (
                    <button
                      className="secondary-button species-form-follow-up"
                      type="button"
                      disabled={isBusy}
                      onClick={onReload}
                    >
                      {t('reloadAction')}
                    </button>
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
              <button
                className="primary-button species-form-submit"
                type="button"
                disabled={isBusy}
                onClick={() => {
                  void save();
                }}
              >
                {t(isBusy ? 'saving' : 'commonSave')}
              </button>
            </footer>
          </form>
        </section>
      </div>
    </ModalPortal>
  );
}
