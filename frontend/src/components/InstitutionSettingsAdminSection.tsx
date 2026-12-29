import { type FormEvent, useEffect, useRef, useState } from 'react';

import { ApiError, apiGet, apiPut } from '../api/client';
import { getLanguageLocale, type Language, type Translator } from '../i18n';
import { createOneDecimalFormatter } from '../utils/environmentFormat';
import {
  buildThresholdDraft,
  getThresholdApiErrors,
  INSTITUTION_SETTINGS_PATH,
  type InstitutionSettings,
  MAX_THRESHOLD_C,
  parseThresholdDraft,
  parseThresholdValue,
  TEMPERATURE_LEVEL_KEYS,
  type TemperatureLevel,
  THRESHOLD_ERROR_KEYS,
  THRESHOLD_FIELDS,
  type ThresholdDraft,
  type ThresholdErrors,
  type ThresholdField,
} from '../utils/temperatureThresholds';
import { fillTemplate } from '../utils/template';
import styles from './InstitutionSettingsAdminSection.module.css';
import { SettingRow, SettingsGroup } from './SettingsGroup';
import { InlineError, LoadingState } from './states';
import sectionStyles from './AdminSection.module.css';
import adminFormStyles from './AdminForm.module.css';

/** Each level, with the threshold that closes it (none for Out). */
const LEVELS: ReadonlyArray<{
  level: TemperatureLevel;
  field: ThresholdField | null;
}> = [
  { level: 'normal', field: 'temperature_watch_threshold_c' },
  { level: 'watch', field: 'temperature_out_threshold_c' },
  { level: 'out', field: null },
];

const LEVEL_CLASS: Record<TemperatureLevel, string> = {
  normal: styles.levelNormal,
  watch: styles.levelWatch,
  out: styles.levelOut,
};

// Illustrative curves only: they show how far each level strays from the
// dashed setpoint, never real readings.
const EXAMPLE_CURVES: Record<TemperatureLevel, string> = {
  normal: 'M2 14 C 12 11, 22 17, 34 14 S 56 11, 68 14 S 86 16, 94 13',
  watch: 'M2 14 C 12 11, 22 9, 34 10 S 56 6, 68 8 S 86 9, 94 7',
  out: 'M2 14 C 12 10, 22 6, 34 5 S 56 2, 68 3 S 86 2, 94 2',
};

type ThresholdValues = Record<ThresholdField, string>;
type SaveFailure = 'forbidden' | 'error' | null;

function fieldId(field: ThresholdField) {
  return `institution-settings-${field}`;
}

function levelId(level: TemperatureLevel) {
  return `institution-settings-level-${level}`;
}

function ExampleCurve({ level }: { level: TemperatureLevel }) {
  return (
    <svg
      className={styles.curve}
      viewBox="0 0 96 28"
      preserveAspectRatio="none"
      aria-hidden="true"
      focusable="false"
    >
      <line className={styles.setpoint} x1="0" x2="96" y1="14" y2="14" />
      <path className={styles.curveLine} d={EXAMPLE_CURVES[level]} />
    </svg>
  );
}

/**
 * Administration tab for the active institution's settings.
 * Django authorizes and validates every save; this form mirrors its rules
 * only to show errors while typing.
 */
export default function InstitutionSettingsAdminSection({
  language,
  onDirtyChange,
  t,
}: {
  language: Language;
  onDirtyChange: (dirty: boolean) => void;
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
  const formatC = (value: string) => formatter.format(Number(value));
  const parsed = draft ? parseThresholdDraft(draft) : null;
  const clientErrors: ThresholdErrors =
    parsed && !parsed.ok ? parsed.errors : {};
  const canEdit = settings?.can_edit === true;
  const isLoaded = !!settings && !!draft;
  const changeCount =
    canEdit && settings && draft
      ? THRESHOLD_FIELDS.filter((field) => {
          const value = parseThresholdValue(draft[field]);
          return value === null || Number(value) !== Number(settings[field]);
        }).length
      : 0;
  const isDirty = changeCount > 0;
  const canCancel = isDirty && !isSaving;
  const canSave = canCancel && parsed?.ok && !Object.keys(serverErrors).length;

  useEffect(() => {
    onDirtyChange(isDirty);
    if (!isDirty) return;
    function warnBeforeUnload(event: BeforeUnloadEvent) {
      event.preventDefault();
      event.returnValue = '';
    }
    window.addEventListener('beforeunload', warnBeforeUnload);
    return () => {
      onDirtyChange(false);
      window.removeEventListener('beforeunload', warnBeforeUnload);
    };
  }, [isDirty, onDirtyChange]);

  function fieldErrorMessage(field: ThresholdField) {
    const clientError = clientErrors[field];
    const showClientError =
      touched.has(field) ||
      (clientError === 'not_above_watch' &&
        touched.has('temperature_watch_threshold_c'));
    const code = serverErrors[field] ?? (showClientError ? clientError : null);
    if (!code) return null;
    return fillTemplate(t(THRESHOLD_ERROR_KEYS[code]), {
      max: formatC(MAX_THRESHOLD_C),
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
      if (document.activeElement === document.body) headingRef.current?.focus();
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
    if (canSave && parsed?.ok) void save(parsed.values);
  }

  function cancel() {
    if (!settings || !canCancel) return;
    setDraft(buildThresholdDraft(settings, locale));
    setTouched(new Set());
    setServerErrors({});
    setSaveFailure(null);
    setSavedVisible(false);
    headingRef.current?.focus();
  }

  function renderThresholdInput(
    level: TemperatureLevel,
    field: ThresholdField,
    values: ThresholdDraft,
  ) {
    const message = fieldErrorMessage(field);
    const prefixId = `${fieldId(field)}-prefix`;
    const unitId = `${fieldId(field)}-unit`;
    return (
      <>
        <span className={styles.rule}>
          <strong id={levelId(level)}>
            {t(TEMPERATURE_LEVEL_KEYS[level])}
          </strong>
          <span id={prefixId}>{t('institutionSettingsDeviationUpTo')}</span>
          <input
            className={styles.input}
            id={fieldId(field)}
            type="text"
            inputMode="decimal"
            autoComplete="off"
            value={values[field]}
            aria-labelledby={`${levelId(level)} ${prefixId} ${unitId}`}
            aria-invalid={message ? true : undefined}
            aria-describedby={message ? `${fieldId(field)}-error` : undefined}
            onChange={(event) => updateField(field, event.target.value)}
            onBlur={() => markTouched(field)}
          />
          <span id={unitId}>°C</span>
        </span>
        {message ? (
          <small
            className={`member-field-error ${adminFormStyles.root} ${styles.fieldError}`}
            id={`${fieldId(field)}-error`}
          >
            {message}
          </small>
        ) : null}
      </>
    );
  }

  function renderOutRule(values: ThresholdDraft) {
    const out = parseThresholdValue(values.temperature_out_threshold_c);
    return (
      <span className={styles.rule}>
        <strong>{t(TEMPERATURE_LEVEL_KEYS.out)}</strong>
        <span>
          {out === null
            ? t('institutionSettingsOutBeyondUnset')
            : fillTemplate(t('institutionSettingsOutBeyond'), {
                value: formatC(out),
              })}
        </span>
      </span>
    );
  }

  function renderBody() {
    if (loadFailed) {
      return (
        <InlineError
          title={t('institutionSettingsLoadErrorTitle')}
          message={t('institutionSettingsLoadErrorText')}
          retryLabel={t('commonRetry')}
          onRetry={() => setLoadVersion((version) => version + 1)}
          focusAfterRetryRef={headingRef}
        />
      );
    }
    if (!draft) {
      return <LoadingState label={t('loading')} shape="row" count={3} />;
    }
    return (
      <SettingRow
        title={t('institutionSettingsThresholdsTitle')}
        description={t('institutionSettingsThresholdsDescription')}
      >
        <fieldset className={styles.fields} disabled={isSaving || !canEdit}>
          {LEVELS.map(({ level, field }) => (
            <div
              key={level}
              className={`${styles.level} ${LEVEL_CLASS[level]}`}
            >
              <ExampleCurve level={level} />
              {field
                ? renderThresholdInput(level, field, draft)
                : renderOutRule(draft)}
            </div>
          ))}
        </fieldset>
      </SettingRow>
    );
  }

  return (
    <section
      className={`admin-section ${styles.section} ${sectionStyles.root}`}
      id="admin-institution-settings"
      aria-labelledby="admin-institution-settings-title"
    >
      <h2 className="sr-only" id="admin-institution-settings-title">
        {t('adminTabInstitutionSettings')}
      </h2>
      <form
        aria-labelledby="admin-institution-settings-title"
        className={styles.form}
        noValidate
        onSubmit={handleSubmit}
      >
        <SettingsGroup
          title={t('institutionSettingsTemperatures')}
          titleRef={headingRef}
        >
          {renderBody()}
        </SettingsGroup>

        {settings?.time_zone && (
          <SettingsGroup title={t('institutionSettingsTimeZone')}>
            <p className={styles.timeZoneValue}>{settings.time_zone}</p>
          </SettingsGroup>
        )}

        {isLoaded && (!canEdit || saveFailure === 'forbidden') ? (
          <p className="inline-error" role="alert">
            {t('institutionSettingsForbidden')}
          </p>
        ) : null}
        {saveFailure === 'error' && canSave && parsed?.ok ? (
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
        <div
          className={
            savedVisible ? `inline-success ${styles.feedback}` : 'sr-only'
          }
          role="status"
        >
          {savedVisible ? t('institutionSettingsSaved') : ''}
        </div>
        {isDirty ? (
          <footer
            className={`lab-location-form-actions ${adminFormStyles.root}`}
          >
            <span className={styles.changes}>
              {fillTemplate(
                t(
                  changeCount === 1
                    ? 'institutionSettingsUnsavedOne'
                    : 'institutionSettingsUnsavedMany',
                ),
                { count: String(changeCount) },
              )}
            </span>
            <button
              className="secondary-button"
              type="button"
              disabled={!canCancel}
              onClick={cancel}
            >
              {t('cancel')}
            </button>
            <button
              className="primary-button"
              type="submit"
              disabled={!canSave}
            >
              {isSaving ? t('saving') : t('commonSave')}
            </button>
          </footer>
        ) : null}
      </form>
    </section>
  );
}
