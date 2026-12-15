import { type FormEvent, useEffect, useRef, useState } from 'react';

import { ApiError, apiGet, apiPut } from '../api/client';
import { getLanguageLocale, type Language, type Translator } from '../i18n';
import { fillTemplate } from '../utils/auditPresentation';
import { createOneDecimalFormatter } from '../utils/environmentFormat';
import {
  buildThresholdDraft,
  getThresholdApiErrors,
  INSTITUTION_SETTINGS_PATH,
  type InstitutionSettings,
  MAX_THRESHOLD_C,
  parseThresholdDraft,
  TEMPERATURE_LEVEL_KEYS,
  type TemperatureLevel,
  THRESHOLD_ERROR_KEYS,
  THRESHOLD_FIELDS,
  type ThresholdDraft,
  type ThresholdErrors,
  type ThresholdField,
} from '../utils/temperatureThresholds';
import styles from './InstitutionSettingsAdminSection.module.css';
import { InlineError, LoadingState } from './states';

const FIELD_LABEL_KEYS = {
  temperature_watch_threshold_c: 'institutionSettingsWatchThresholdLabel',
  temperature_out_threshold_c: 'institutionSettingsOutThresholdLabel',
} as const;

const LEVEL_CLASS: Record<TemperatureLevel, string> = {
  normal: styles.levelNormal,
  watch: styles.levelWatch,
  out: styles.levelOut,
};

type ThresholdValues = Record<ThresholdField, string>;
type SaveFailure = 'forbidden' | 'error' | null;

function fieldId(field: ThresholdField) {
  return `institution-settings-${field}`;
}

function sameValues(values: ThresholdValues, settings: InstitutionSettings) {
  return THRESHOLD_FIELDS.every(
    (field) => Number(values[field]) === Number(settings[field]),
  );
}

/**
 * Administration tab for the active institution's temperature thresholds.
 * Django authorizes and validates every save; this form mirrors its rules
 * only to show errors and the level preview while typing.
 */
export default function InstitutionSettingsAdminSection({
  language,
  t,
}: {
  language: Language;
  t: Translator;
}) {
  const [settings, setSettings] = useState<InstitutionSettings | null>(null);
  const [loadFailed, setLoadFailed] = useState(false);
  const [loadVersion, setLoadVersion] = useState(0);
  const [draft, setDraft] = useState<ThresholdDraft | null>(null);
  const [touched, setTouched] = useState<Set<ThresholdField>>(new Set());
  const [serverErrors, setServerErrors] = useState<ThresholdErrors>({});
  const [isSaving, setIsSaving] = useState(false);
  const [saveFailure, setSaveFailure] = useState<SaveFailure>(null);
  const [savedVisible, setSavedVisible] = useState(false);
  const isMountedRef = useRef(true);
  const headingRef = useRef<HTMLHeadingElement>(null);

  useEffect(() => {
    isMountedRef.current = true;
    return () => {
      isMountedRef.current = false;
    };
  }, []);

  const locale = getLanguageLocale(language);
  // A ref so a language switch does not reload; the next draft uses it.
  const localeRef = useRef(locale);
  localeRef.current = locale;

  // biome-ignore lint/correctness/useExhaustiveDependencies: loadVersion is the retry trigger.
  useEffect(() => {
    let active = true;
    setLoadFailed(false);
    apiGet<InstitutionSettings>(INSTITUTION_SETTINGS_PATH).then(
      (loaded) => {
        if (!active) return;
        setSettings(loaded);
        setDraft(buildThresholdDraft(loaded, localeRef.current));
      },
      () => {
        if (active) setLoadFailed(true);
      },
    );
    return () => {
      active = false;
    };
  }, [loadVersion]);

  const formatter = createOneDecimalFormatter(locale);
  const parsed = draft ? parseThresholdDraft(draft) : null;
  const clientErrors: ThresholdErrors =
    parsed && !parsed.ok ? parsed.errors : {};
  const canEdit = settings?.can_edit === true;
  const isUnchanged =
    !!settings && !!parsed?.ok && sameValues(parsed.values, settings);

  function fieldErrorMessage(field: ThresholdField) {
    const code =
      serverErrors[field] ?? (touched.has(field) ? clientErrors[field] : null);
    if (!code) return null;
    return fillTemplate(t(THRESHOLD_ERROR_KEYS[code]), {
      max: formatter.format(Number(MAX_THRESHOLD_C)),
    });
  }

  function updateField(field: ThresholdField, value: string) {
    setDraft((current) => (current ? { ...current, [field]: value } : current));
    setServerErrors({});
    setSavedVisible(false);
  }

  function markTouched(field: ThresholdField) {
    setTouched((current) => new Set(current).add(field));
  }

  async function save(values: ThresholdValues) {
    setIsSaving(true);
    setSaveFailure(null);
    setSavedVisible(false);
    try {
      const saved = await apiPut<InstitutionSettings>(
        INSTITUTION_SETTINGS_PATH,
        values,
      );
      if (!isMountedRef.current) return;
      setSettings(saved);
      setDraft(buildThresholdDraft(saved, localeRef.current));
      setTouched(new Set());
      setServerErrors({});
      setSavedVisible(true);
    } catch (error) {
      if (!isMountedRef.current) return;
      const fieldErrors =
        error instanceof ApiError && error.status === 400
          ? getThresholdApiErrors(error.data)
          : null;
      if (fieldErrors) setServerErrors(fieldErrors);
      else
        setSaveFailure(
          error instanceof ApiError && error.status === 403
            ? 'forbidden'
            : 'error',
        );
    } finally {
      if (isMountedRef.current) setIsSaving(false);
    }
  }

  function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!parsed || isSaving || !canEdit) return;
    if (!parsed.ok) {
      setTouched(new Set(THRESHOLD_FIELDS));
      const firstInvalid = THRESHOLD_FIELDS.find(
        (field) => parsed.errors[field],
      );
      if (firstInvalid) document.getElementById(fieldId(firstInvalid))?.focus();
      return;
    }
    void save(parsed.values);
  }

  function renderPreview() {
    if (!parsed?.ok) {
      return (
        <p className={styles.previewUnavailable}>
          {t('institutionSettingsPreviewUnavailable')}
        </p>
      );
    }
    const watch = formatter.format(
      Number(parsed.values.temperature_watch_threshold_c),
    );
    const out = formatter.format(
      Number(parsed.values.temperature_out_threshold_c),
    );
    const ranges: Array<[TemperatureLevel, string]> = [
      [
        'normal',
        fillTemplate(t('institutionSettingsPreviewNormal'), { value: watch }),
      ],
      [
        'watch',
        fillTemplate(t('institutionSettingsPreviewWatch'), {
          min: watch,
          max: out,
        }),
      ],
      ['out', fillTemplate(t('institutionSettingsPreviewOut'), { value: out })],
    ];
    return (
      <ul className={styles.levels}>
        {ranges.map(([level, range]) => (
          <li key={level} className={styles.level} data-level={level}>
            <span
              className={`${styles.levelMark} ${LEVEL_CLASS[level]}`}
              aria-hidden="true"
            />
            <strong className={styles.levelName}>
              {t(TEMPERATURE_LEVEL_KEYS[level])}
            </strong>
            <span className={styles.levelRange}>{range}</span>
          </li>
        ))}
      </ul>
    );
  }

  return (
    <section
      className={`admin-section ${styles.section}`}
      id="admin-institution-settings"
      aria-labelledby="admin-institution-settings-title"
    >
      <h2 className="sr-only" id="admin-institution-settings-title">
        {t('adminTabInstitutionSettings')}
      </h2>
      <h3
        className={styles.title}
        id="institution-settings-title"
        ref={headingRef}
        tabIndex={-1}
      >
        {t('institutionSettingsThresholdsTitle')}
      </h3>
      <p className={styles.help} id="institution-settings-help">
        {t('institutionSettingsThresholdsHelp')}
      </p>

      {loadFailed ? (
        <InlineError
          title={t('institutionSettingsLoadErrorTitle')}
          message={t('institutionSettingsLoadErrorText')}
          retryLabel={t('commonRetry')}
          onRetry={() => setLoadVersion((version) => version + 1)}
          focusAfterRetryRef={headingRef}
        />
      ) : !settings || !draft ? (
        <LoadingState label={t('loading')} shape="control" count={2} />
      ) : (
        <form className={styles.form} noValidate onSubmit={handleSubmit}>
          <fieldset
            className={styles.fields}
            disabled={isSaving || !canEdit}
            aria-describedby="institution-settings-help"
          >
            {THRESHOLD_FIELDS.map((field) => {
              const message = fieldErrorMessage(field);
              return (
                <div className={styles.field} key={field}>
                  <label htmlFor={fieldId(field)}>
                    {t(FIELD_LABEL_KEYS[field])}
                  </label>
                  <input
                    id={fieldId(field)}
                    type="text"
                    inputMode="decimal"
                    autoComplete="off"
                    value={draft[field]}
                    aria-invalid={message ? true : undefined}
                    aria-describedby={
                      message ? `${fieldId(field)}-error` : undefined
                    }
                    onChange={(event) => updateField(field, event.target.value)}
                    onBlur={() => markTouched(field)}
                  />
                  {message ? (
                    <small
                      className="member-field-error"
                      id={`${fieldId(field)}-error`}
                    >
                      {message}
                    </small>
                  ) : null}
                </div>
              );
            })}
          </fieldset>

          <section
            className={styles.preview}
            aria-labelledby="institution-settings-preview-title"
          >
            <h4
              className={styles.previewTitle}
              id="institution-settings-preview-title"
            >
              {t('institutionSettingsPreviewTitle')}
            </h4>
            {renderPreview()}
          </section>

          {!canEdit || saveFailure === 'forbidden' ? (
            <p className="inline-error" role="alert">
              {t('institutionSettingsForbidden')}
            </p>
          ) : null}
          {saveFailure === 'error' && parsed?.ok ? (
            <InlineError
              compact
              title={t('institutionSettingsSaveErrorTitle')}
              message={t('institutionSettingsSaveErrorText')}
              retryLabel={t('commonRetry')}
              isRetrying={isSaving}
              onRetry={() => void save(parsed.values)}
              focusAfterRetryRef={headingRef}
            />
          ) : null}
          {savedVisible ? (
            <p className="inline-success" role="status">
              {t('institutionSettingsSaved')}
            </p>
          ) : null}

          <footer className={styles.actions}>
            <button
              className="primary-button"
              type="submit"
              disabled={isSaving || !canEdit || isUnchanged}
            >
              {isSaving ? t('saving') : t('commonSave')}
            </button>
          </footer>
        </form>
      )}
    </section>
  );
}
