import {
  type FormEvent,
  type ReactNode,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import type { Language, Translator } from '../i18n';
import type {
  BoxItem,
  LocationProbeAssignment,
  LocationSheetMonitoring,
  ThermalZone,
} from '../types';
import { useIsDesktopApp } from '../hooks/useIsDesktopApp';
import { useLocationSheetResource } from '../hooks/useLocationSheetResource';
import { ApiError, ApiResourceCancelledError } from '../api/client';
import useProbeMonitoring from '../hooks/useProbeMonitoring';
import type {
  ManualSalinityPayload,
  ManualSalinityUpdatePayload,
  ManualTemperaturePayload,
} from '../types/admin';
import {
  formatDisplayDate,
  formatDisplayDateTime,
  formatProbeReadingTime,
  getDocumentLocale,
  getProbeElapsedTime,
} from '../utils/dateFormat';
import { getErrorMessage } from '../utils/errors';
import BoxTrackingPreview from './BoxTrackingPreview';
import DetailBackButton from './DetailBackButton';
import LocationSheetHeader from './LocationSheetHeader';
import {
  ManageLocationProbesDialog,
  RenameLocationDialog,
  type ProbeAssignmentChange,
} from './LocationSheetDialogs';
import ModalPortal from './ModalPortal';
import PageLoader from './PageLoader';
import PolypbaseIcon from './PolypbaseIcon';
import { useZoneChartReadings, ZoneProbeChart } from './ZoneProbeCharts';
import { EmptyState, InlineError } from './states';
import { ZoneRecentMovements } from './ZoneMovementHistory';

type ZoneDetailProps = {
  boxCount: number;
  isLoading: boolean;
  language: Language;
  zone: ThermalZone | null;
  canRecordManualTemperature: boolean;
  canManageLocation: boolean;
  onRenameLocation: (zoneId: number, name: string) => Promise<void>;
  onChangeProbeAssignment: (
    zoneId: number,
    change: ProbeAssignmentChange,
  ) => Promise<void>;
  onBack: () => void;
  onOpenBox: (boxId: number) => void;
  onOpenBoxes: (zoneId: number) => void;
  onOpenHistory: (zoneId: number, direction: 'arrival' | 'departure') => void;
  onRecordManualSalinity: (
    zoneId: number,
    payload: ManualSalinityPayload,
  ) => Promise<ThermalZone>;
  onRefreshZoneSalinityCapability: (zoneId: number) => Promise<void>;
  onRecordManualTemperature: (
    zoneId: number,
    payload: ManualTemperaturePayload,
  ) => Promise<ThermalZone>;
  onUpdateManualSalinity: (
    zoneId: number,
    measurementId: number,
    payload: ManualSalinityUpdatePayload,
  ) => Promise<ThermalZone>;
  t: Translator;
};

export function ZoneDetailPage(props: ZoneDetailProps) {
  const { isLoading, zone, onBack, t } = props;
  if (isLoading) {
    return <PageLoader variant="zone" label={t('zoneSheet')} />;
  }

  if (!zone) {
    return (
      <section className="zone-page">
        <DetailBackButton label={t('zones')} onBack={onBack} />
        <p className="muted compact-text">{t('noZone')}</p>
      </section>
    );
  }

  return (
    <ZoneSheet
      key={`${zone.organization.id}:${zone.id}`}
      {...props}
      zone={zone}
    />
  );
}

function ZoneSheet({
  zone,
  boxCount,
  language,
  canRecordManualTemperature,
  canManageLocation,
  onRenameLocation,
  onChangeProbeAssignment,
  onBack,
  onOpenBox,
  onOpenBoxes,
  onOpenHistory,
  onRecordManualSalinity,
  onRefreshZoneSalinityCapability,
  onUpdateManualSalinity,
  onRecordManualTemperature,
  t,
}: Omit<ZoneDetailProps, 'zone' | 'isLoading'> & { zone: ThermalZone }) {
  const desktop = useIsDesktopApp();
  const canManage = desktop && canManageLocation;
  const [dialog, setDialog] = useState<'rename' | 'probes' | null>(null);
  const [assignmentRevision, setAssignmentRevision] = useState(0);
  const zonePath = `/api/thermal-zones/${zone.id}/`;
  const monitoring = useLocationSheetResource<{
    thermal_monitoring: LocationSheetMonitoring;
  }>(`${zonePath}?include_thermal_monitoring=1`);
  const assignments = useLocationSheetResource<{
    probes: LocationProbeAssignment[];
  }>(`${zonePath}probe-assignments/`);

  useEffect(() => {
    if (!canManage) setDialog(null);
  }, [canManage]);

  return (
    <section className="zone-page">
      <ZoneFunctionalSections
        language={language}
        onOpenBox={onOpenBox}
        onOpenHistory={(direction) => onOpenHistory(zone.id, direction)}
        canRecordManualSalinity={canRecordManualTemperature}
        onRecordManualSalinity={onRecordManualSalinity}
        onRefreshZoneSalinityCapability={onRefreshZoneSalinityCapability}
        onUpdateManualSalinity={onUpdateManualSalinity}
        renderBefore={(openSalinity) => (
          <TemperatureControlPanel
            zone={zone}
            assignmentRevision={assignmentRevision}
            canRecordManualTemperature={canRecordManualTemperature}
            onRecordManualTemperature={onRecordManualTemperature}
            renderHeader={(temperatureAction) => (
              <>
                <LocationSheetHeader
                  zone={zone}
                  boxCount={boxCount}
                  monitoring={monitoring.data?.thermal_monitoring ?? null}
                  probes={assignments.data?.probes ?? []}
                  desktop={desktop}
                  canWrite={canRecordManualTemperature}
                  canManage={canManage}
                  temperatureAction={temperatureAction}
                  onSalinity={openSalinity}
                  onBack={onBack}
                  onAction={(action) => {
                    if (action === 'boxes') onOpenBoxes(zone.id);
                    else if (canManage) setDialog(action);
                  }}
                  t={t}
                />
                {(monitoring.error || assignments.error) && (
                  <InlineError
                    compact
                    title={t('zoneSheet')}
                    message={t('commonRequestFailed')}
                    retryLabel={t('commonRetry')}
                    onRetry={() => {
                      monitoring.refresh();
                      assignments.refresh();
                    }}
                  />
                )}
              </>
            )}
            t={t}
          />
        )}
        zone={zone}
        t={t}
      />
      {canManage && dialog === 'rename' && (
        <RenameLocationDialog
          name={zone.name}
          onRename={(name) => onRenameLocation(zone.id, name)}
          onClose={() => setDialog(null)}
          t={t}
        />
      )}
      {canManage && dialog === 'probes' && (
        <ManageLocationProbesDialog
          zoneId={zone.id}
          assignments={assignments}
          onChange={async (change) => {
            await onChangeProbeAssignment(zone.id, change);
            setAssignmentRevision((revision) => revision + 1);
            assignments.refresh();
            monitoring.refresh();
          }}
          onClose={() => setDialog(null)}
          t={t}
        />
      )}
    </section>
  );
}

function ZoneFunctionalSections({
  language,
  onOpenBox,
  onOpenHistory,
  canRecordManualSalinity,
  renderBefore,
  onRecordManualSalinity,
  onRefreshZoneSalinityCapability,
  onUpdateManualSalinity,
  zone,
  t,
}: {
  language: Language;
  onOpenBox: (boxId: number) => void;
  onOpenHistory: (direction: 'arrival' | 'departure') => void;
  canRecordManualSalinity: boolean;
  renderBefore: (openSalinity: (() => void) | null) => ReactNode;
  onRecordManualSalinity: (
    zoneId: number,
    payload: ManualSalinityPayload,
  ) => Promise<ThermalZone>;
  onRefreshZoneSalinityCapability: (zoneId: number) => Promise<void>;
  onUpdateManualSalinity: (
    zoneId: number,
    measurementId: number,
    payload: ManualSalinityUpdatePayload,
  ) => Promise<ThermalZone>;
  zone: ThermalZone;
  t: Translator;
}) {
  const [editingSalinityId, setEditingSalinityId] = useState<number | null>(
    null,
  );
  const [isEditingSalinity, setIsEditingSalinity] = useState(false);
  const [salinityDate, setSalinityDate] = useState(getTodayInputValue);
  const [salinityValue, setSalinityValue] = useState('');
  const [salinityNotes, setSalinityNotes] = useState('');
  const [isSavingSalinity, setIsSavingSalinity] = useState(false);
  const [salinityError, setSalinityError] = useState<string | null>(null);
  const salinityInput = useRef<HTMLInputElement>(null);
  const salinityTrigger = useRef<HTMLElement | null>(null);
  useLayoutEffect(() => {
    if (isEditingSalinity) salinityInput.current?.focus();
    else if (salinityTrigger.current?.isConnected) {
      salinityTrigger.current.focus();
      salinityTrigger.current = null;
    }
  }, [isEditingSalinity]);

  function openSalinityEditor(mode: 'create' | 'correct') {
    const latestSalinity =
      mode === 'correct' && zone.latest_salinity?.can_edit
        ? zone.latest_salinity
        : null;
    if (mode === 'correct' && !latestSalinity) return;
    if (!isEditingSalinity && document.activeElement instanceof HTMLElement)
      salinityTrigger.current = document.activeElement;
    setEditingSalinityId(latestSalinity?.id ?? null);
    setSalinityDate(latestSalinity?.measured_on ?? getTodayInputValue());
    setSalinityValue(
      latestSalinity == null ? '' : String(latestSalinity.salinity_psu),
    );
    setSalinityNotes(latestSalinity?.notes ?? '');
    setSalinityError(null);
    setIsEditingSalinity(true);
  }

  function closeSalinityEditor() {
    setSalinityError(null);
    setIsEditingSalinity(false);
  }

  async function handleSalinitySubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (isSavingSalinity || !salinityValue.trim()) return;

    setIsSavingSalinity(true);
    setSalinityError(null);
    try {
      if (editingSalinityId !== null) {
        await onUpdateManualSalinity(zone.id, editingSalinityId, {
          salinity_psu: salinityValue.trim(),
          notes: salinityNotes.trim(),
        });
      } else {
        await onRecordManualSalinity(zone.id, {
          measured_on: salinityDate,
          salinity_psu: salinityValue.trim(),
          notes: salinityNotes.trim(),
        });
      }
      setIsEditingSalinity(false);
    } catch (requestError) {
      if (requestError instanceof ApiResourceCancelledError) return;
      if (
        requestError instanceof ApiError &&
        requestError.data &&
        typeof requestError.data === 'object' &&
        'code' in requestError.data &&
        requestError.data.code === 'salinity_edit_window_expired'
      ) {
        try {
          await onRefreshZoneSalinityCapability(zone.id);
          setIsEditingSalinity(false);
          setSalinityError(t('zoneSalinityEditExpired'));
        } catch (refreshError) {
          if (refreshError instanceof ApiResourceCancelledError) return;
          setSalinityError(getErrorMessage(refreshError));
        }
      } else {
        setSalinityError(getErrorMessage(requestError));
      }
    } finally {
      setIsSavingSalinity(false);
    }
  }

  return (
    <>
      {renderBefore(
        isEditingSalinity ? null : () => openSalinityEditor('create'),
      )}
      {isEditingSalinity ? (
        <section className="box-section measurement-form-section measurement-module is-expanded zone-salinity-section zone-salinity-editor-section">
          <form className="fake-form" onSubmit={handleSalinitySubmit}>
            <fieldset
              className="measurement-editor-fields"
              disabled={isSavingSalinity}
            >
              <div className="section-title">
                <h2>
                  {t(
                    editingSalinityId === null
                      ? 'zoneSalinityCreateTitle'
                      : 'commonEditSalinityMeasurement',
                  )}
                </h2>
                <span>{formatDisplayDate(salinityDate)}</span>
              </div>
              <div className="measurement-entry-grid zone-salinity-entry-grid">
                <label className="measurement-date-field">
                  <span className="measurement-field-label">
                    {t('commonDate')}
                  </span>
                  <input
                    type="date"
                    value={salinityDate}
                    onChange={(event) => setSalinityDate(event.target.value)}
                    disabled={editingSalinityId !== null}
                    aria-invalid={salinityError ? 'true' : undefined}
                    aria-describedby={
                      salinityError ? 'zone-salinity-error' : undefined
                    }
                    required
                  />
                </label>
                <label>
                  <span className="measurement-field-label">
                    {t('commonSalinityPsu')}
                  </span>
                  <input
                    ref={salinityInput}
                    type="number"
                    inputMode="decimal"
                    step="0.01"
                    value={salinityValue}
                    onChange={(event) => setSalinityValue(event.target.value)}
                    aria-invalid={salinityError ? 'true' : undefined}
                    aria-describedby={
                      salinityError ? 'zone-salinity-error' : undefined
                    }
                    required
                  />
                </label>
                <label className="notes-field">
                  <span className="measurement-field-label">
                    {t('commonComment')}
                  </span>
                  <textarea
                    rows={3}
                    value={salinityNotes}
                    onChange={(event) => setSalinityNotes(event.target.value)}
                  />
                </label>
              </div>
              {salinityError ? (
                <p className="inline-error" id="zone-salinity-error">
                  {salinityError}
                </p>
              ) : null}
              <div className="measurement-actions-row zone-salinity-actions">
                <button
                  className="primary-button"
                  type="submit"
                  disabled={isSavingSalinity}
                >
                  {isSavingSalinity ? t('saving') : t('manualSalinitySave')}
                </button>
                <button
                  className="secondary-button measurement-cancel-button"
                  type="button"
                  onClick={closeSalinityEditor}
                  disabled={isSavingSalinity}
                >
                  {t('cancel')}
                </button>
              </div>
            </fieldset>
          </form>
        </section>
      ) : (
        <section
          className={`last-reading-card measurement-summary zone-functional-section zone-salinity-section${zone.latest_salinity?.notes ? ' has-comment' : ''}${canRecordManualSalinity && zone.latest_salinity?.can_edit ? ' has-edit-capability' : ''}`}
        >
          <div>
            <h2>{t('zoneSalinityLatestTitle')}</h2>
            <span>
              {zone.latest_salinity
                ? formatDisplayDate(zone.latest_salinity.measured_on)
                : t('zoneSalinityNoReading')}
            </span>
          </div>
          <Metric
            label={t('zoneSalinity')}
            value={formatZoneSalinity(zone.latest_salinity?.salinity_psu)}
          />
          <div className="last-reading-comment">
            <small>{t('lastComment')}</small>
            <p>{zone.latest_salinity?.notes || t('noComment')}</p>
          </div>
          {canRecordManualSalinity && zone.latest_salinity?.can_edit ? (
            <div className="zone-salinity-summary-actions">
              <button
                className="icon-button measurement-summary-edit-button"
                type="button"
                aria-label={t('commonEditSalinityMeasurement')}
                title={t('commonEditSalinityMeasurement')}
                onClick={() => openSalinityEditor('correct')}
              >
                <PolypbaseIcon name="edit" size={18} />
              </button>
            </div>
          ) : null}
        </section>
      )}
      {!isEditingSalinity && salinityError ? (
        <p className="inline-error" role="alert">
          {salinityError}
        </p>
      ) : null}

      <ZoneRecentMovements
        language={language}
        onOpenBox={onOpenBox}
        onOpenHistory={onOpenHistory}
        t={t}
        zoneId={zone.id}
      />
    </>
  );
}

type ZoneBoxSpeciesGroup = {
  species: BoxItem['species'];
  boxCount: number;
  strains: Array<{
    strain: BoxItem['strain'];
    boxes: BoxItem[];
  }>;
};

export function ZoneBoxesPage({
  boxes,
  isLoading,
  language,
  zone,
  onBack,
  onOpenBox,
  t,
}: {
  boxes: BoxItem[];
  isLoading: boolean;
  language: Language;
  zone: ThermalZone | null;
  onBack: () => void;
  onOpenBox: (id: number) => void;
  t: Translator;
}) {
  const collator = useMemo(
    () => new Intl.Collator(language, { numeric: true, sensitivity: 'base' }),
    [language],
  );
  const zoneBoxes = useMemo(
    () => boxes.filter((box) => box.thermal_zone?.id === zone?.id),
    [boxes, zone?.id],
  );

  const groupedBoxes = useMemo(
    () => buildZoneBoxSpeciesGroups(zoneBoxes, collator),
    [collator, zoneBoxes],
  );

  if (isLoading) {
    return <PageLoader variant="zone" label={t('zoneBoxesDirectoryTitle')} />;
  }

  if (!zone) {
    return (
      <section className="zone-page">
        <DetailBackButton
          label={t('back')}
          onBack={onBack}
          desktopClassName="zone-back-button"
        />
        <p className="muted compact-text">{t('noZone')}</p>
      </section>
    );
  }

  return (
    <section className="zone-page zone-box-directory-page">
      <DetailBackButton
        label={t('back')}
        onBack={onBack}
        desktopClassName="zone-back-button"
      />

      <header className="entity-header entity-header--zone zone-sheet-hero zone-directory-hero">
        <div className="entity-header__identity zone-sheet-title">
          <p className="box-page-label">{t('zoneBoxesDirectoryTitle')}</p>
          <h2>{zone.name}</h2>
          <span>{zone.organization.name}</span>
        </div>
      </header>

      {groupedBoxes.length ? (
        <div className="zone-species-directory">
          {groupedBoxes.map((speciesGroup) => (
            <section
              className="zone-species-section"
              key={speciesGroup.species.id}
            >
              <header className="zone-species-heading">
                <div>
                  <small>{speciesGroup.species.genus_species_code}</small>
                  <h2>{speciesGroup.species.scientific_name}</h2>
                  {speciesGroup.species.common_name ? (
                    <span>{speciesGroup.species.common_name}</span>
                  ) : null}
                </div>
                <p>
                  <strong>{speciesGroup.boxCount}</strong>
                  <span>{t('boxes')}</span>
                </p>
              </header>

              <div className="zone-strain-list">
                {speciesGroup.strains.map((strainGroup) => (
                  <section
                    className="zone-strain-section"
                    key={strainGroup.strain.id}
                  >
                    <header className="zone-strain-heading">
                      <div>
                        <small>{t('taxonomyStrains')}</small>
                        <strong>{strainGroup.strain.code}</strong>
                      </div>
                      <span>
                        {strainGroup.boxes.length} {t('boxes')}
                      </span>
                    </header>
                    <div className="zone-directory-box-list">
                      {strainGroup.boxes.map((box) => {
                        const measurement = box.latest_measurement;

                        return (
                          <div className="zone-directory-box-row" key={box.id}>
                            <div className="box-inventory-identity zone-directory-box-identity">
                              <BoxTrackingPreview
                                boxId={box.id}
                                code={box.global_code}
                                speciesName={box.species.scientific_name}
                                language={language}
                                onOpenBox={(boxId) => onOpenBox(boxId)}
                                t={t}
                              />
                            </div>
                            <button
                              className="zone-directory-box-open"
                              type="button"
                              aria-label={`${t('commonOpen')} ${box.global_code}`}
                              onClick={() => onOpenBox(box.id)}
                            >
                              <span className="zone-directory-counts">
                                <span className="is-polyps">
                                  <strong>
                                    {box.current_polyp_state.polyp_count ?? '-'}
                                  </strong>{' '}
                                  {t('polyps')}
                                </span>
                                <span className="is-ephyrae">
                                  <strong>
                                    {measurement?.ephyrae_count ?? '-'}
                                  </strong>{' '}
                                  {t('ephyrae')}
                                </span>
                              </span>
                              <span className="zone-directory-dates">
                                <span>
                                  <small>{t('zoneCurrentStaySince')}</small>
                                  {box.current_location_started_at ? (
                                    <time
                                      dateTime={box.current_location_started_at}
                                    >
                                      {formatDisplayDate(
                                        box.current_location_started_at,
                                      )}
                                    </time>
                                  ) : (
                                    <strong>-</strong>
                                  )}
                                </span>
                                <span>
                                  <small>{t('latestReadingDate')}</small>
                                  {measurement ? (
                                    <time dateTime={measurement.measured_on}>
                                      {formatDisplayDate(
                                        measurement.measured_on,
                                      )}
                                    </time>
                                  ) : (
                                    <strong>-</strong>
                                  )}
                                </span>
                              </span>
                            </button>
                          </div>
                        );
                      })}
                    </div>
                  </section>
                ))}
              </div>
            </section>
          ))}
        </div>
      ) : (
        <div className="empty-state zone-directory-empty">
          <strong>{t('zoneBoxesDirectoryEmpty')}</strong>
        </div>
      )}
    </section>
  );
}

function buildZoneBoxSpeciesGroups(
  boxes: BoxItem[],
  collator: Intl.Collator,
): ZoneBoxSpeciesGroup[] {
  const speciesGroups = new Map<
    number,
    {
      species: BoxItem['species'];
      strains: Map<number, { strain: BoxItem['strain']; boxes: BoxItem[] }>;
    }
  >();

  for (const box of boxes) {
    const speciesGroup = speciesGroups.get(box.species.id) ?? {
      species: box.species,
      strains: new Map(),
    };
    const strainGroup = speciesGroup.strains.get(box.strain.id) ?? {
      strain: box.strain,
      boxes: [],
    };
    strainGroup.boxes.push(box);
    speciesGroup.strains.set(box.strain.id, strainGroup);
    speciesGroups.set(box.species.id, speciesGroup);
  }

  return Array.from(speciesGroups.values())
    .sort((first, second) =>
      collator.compare(
        first.species.scientific_name,
        second.species.scientific_name,
      ),
    )
    .map((group) => ({
      species: group.species,
      boxCount: Array.from(group.strains.values()).reduce(
        (total, strainGroup) => total + strainGroup.boxes.length,
        0,
      ),
      strains: Array.from(group.strains.values())
        .sort((first, second) =>
          collator.compare(first.strain.code, second.strain.code),
        )
        .map((strainGroup) => ({
          ...strainGroup,
          boxes: [...strainGroup.boxes].sort((first, second) =>
            collator.compare(first.global_code, second.global_code),
          ),
        })),
    }));
}

// The API serialises the zone salinity as a string ("35.00"); show it with the
// same single decimal as everywhere else rather than the raw stored scale.
function formatZoneSalinity(salinity: string | number | null | undefined) {
  if (salinity === null || salinity === undefined || salinity === '')
    return '—';
  const numeric =
    typeof salinity === 'number' ? salinity : Number.parseFloat(salinity);
  return Number.isFinite(numeric) ? `${numeric.toFixed(1)} PSU` : '—';
}

function renderLastProbeReading(timestamp: string, t: Translator) {
  const elapsed = getProbeElapsedTime(timestamp);
  if (!elapsed) return null;
  const duration = t(
    elapsed.unit === 'minute'
      ? 'probeElapsedMinutes'
      : elapsed.unit === 'hour'
        ? 'probeElapsedHours'
        : 'probeElapsedDays',
  ).replace('{count}', String(elapsed.count));
  // The template owns its punctuation (French spacing, Japanese full-width marks).
  const [before, after = ''] = t('probeLastReading').split('{time}');
  return (
    <p className="zone-probe-last-reading">
      {before}
      <time dateTime={timestamp} title={formatDisplayDateTime(timestamp)}>
        {formatProbeReadingTime(timestamp, getDocumentLocale())}
      </time>
      {after.replace(
        '{ago}',
        t('probeReadingAgo').replace('{duration}', duration),
      )}
    </p>
  );
}

function TemperatureControlPanel({
  zone,
  assignmentRevision,
  canRecordManualTemperature,
  onRecordManualTemperature,
  renderHeader,
  t,
}: {
  zone: ThermalZone;
  assignmentRevision: number;
  renderHeader: (action: ReactNode) => ReactNode;
  canRecordManualTemperature: boolean;
  onRecordManualTemperature: (
    zoneId: number,
    payload: ManualTemperaturePayload,
  ) => Promise<ThermalZone>;
  t: Translator;
}) {
  const probeMonitoring = zone.probe_monitoring;
  const hasConnectedProbe = probeMonitoring?.has_collected_probes === true;
  const noConnectedProbe = probeMonitoring?.has_collected_probes === false;
  const chart = useZoneChartReadings(zone, hasConnectedProbe);
  const [isEditingTemperature, setIsEditingTemperature] = useState(false);
  const {
    monitoring: probeStatus,
    error: monitoringError,
    isLoading: isMonitoringLoading,
    revalidate: revalidateMonitoring,
  } = useProbeMonitoring(zone, chart.initial);
  const chartRetry = chart.readings.retry;
  const previousAssignmentRevision = useRef(assignmentRevision);
  useEffect(() => {
    if (previousAssignmentRevision.current === assignmentRevision) return;
    previousAssignmentRevision.current = assignmentRevision;
    chartRetry();
    revalidateMonitoring();
  }, [assignmentRevision, chartRetry, revalidateMonitoring]);
  // The server grant keeps the fallback mounted while the status is revalidated;
  // only a write is blocked during the round trip or after a failed refresh.
  const manualEntryGranted =
    canRecordManualTemperature &&
    (hasConnectedProbe
      ? probeStatus?.manual_entry_available === true
      : noConnectedProbe && probeMonitoring.manual_entry_available === true);
  const canEnterManually =
    manualEntryGranted && !isMonitoringLoading && monitoringError === null;
  const [temperatureDate, setTemperatureDate] = useState(getTodayInputValue);
  const [manualTemperature, setManualTemperature] = useState('');
  const [isSavingTemperature, setIsSavingTemperature] = useState(false);
  const [temperatureError, setTemperatureError] = useState<string | null>(null);
  const temperatureActionRef = useRef<HTMLButtonElement>(null);
  const probeHeadingRef = useRef<HTMLHeadingElement>(null);
  const restoreTemperatureFocus = useRef(false);
  useLayoutEffect(() => {
    if (!isEditingTemperature && restoreTemperatureFocus.current) {
      (temperatureActionRef.current ?? probeHeadingRef.current)?.focus({
        preventScroll: true,
      });
      restoreTemperatureFocus.current = false;
    }
  }, [isEditingTemperature]);

  async function handleManualTemperatureSubmit(
    event: FormEvent<HTMLFormElement>,
  ) {
    event.preventDefault();
    if (!canEnterManually || isSavingTemperature || !manualTemperature.trim())
      return;

    setIsSavingTemperature(true);
    setTemperatureError(null);
    try {
      await onRecordManualTemperature(zone.id, {
        measured_on: temperatureDate,
        temperature_c: manualTemperature.trim(),
      });
      setManualTemperature('');
      setIsEditingTemperature(false);
    } catch (requestError) {
      if (requestError instanceof ApiResourceCancelledError) return;
      setTemperatureError(getErrorMessage(requestError));
      if (
        hasConnectedProbe &&
        requestError instanceof ApiError &&
        requestError.status === 409
      )
        revalidateMonitoring();
    } finally {
      setIsSavingTemperature(false);
    }
  }

  function closeTemperatureEditor() {
    setTemperatureError(null);
    setManualTemperature('');
    setIsEditingTemperature(false);
  }

  const manualAction = canRecordManualTemperature ? (
    <button
      className="secondary-button zone-temperature-action"
      ref={temperatureActionRef}
      type="button"
      disabled={!canEnterManually || isEditingTemperature}
      onClick={() => {
        restoreTemperatureFocus.current = true;
        setIsEditingTemperature(true);
      }}
    >
      {t('manualTemperatureAction')}
    </button>
  ) : null;
  const lastReadingAt = probeStatus?.has_collected_probes
    ? probeStatus.last_reading_at
    : null;
  // Connected probes with no reading at all get their own sentence; only a
  // lapsed last reading means the probes no longer send data.
  const probesNeverSentReading =
    probeStatus?.has_collected_probes === true && lastReadingAt === null;
  const monitoringStatus = monitoringError ? (
    <InlineError
      compact
      className="probe-series-status"
      title={t('probeMonitoringUnavailableTitle')}
      message={t('probeMonitoringError')}
      retryLabel={t('commonRetry')}
      onRetry={revalidateMonitoring}
      focusAfterRetryRef={probeHeadingRef}
    />
  ) : null;

  return (
    <>
      {renderHeader(manualAction)}
      {hasConnectedProbe ? (
        <ZoneProbeChart
          chart={chart}
          headingRef={probeHeadingRef}
          lastReading={
            lastReadingAt ? renderLastProbeReading(lastReadingAt, t) : null
          }
          manualFallback={
            manualEntryGranted ? (
              <div className="zone-probe-manual-fallback">
                <p className="zone-probe-empty">
                  {probesNeverSentReading
                    ? t('probeNeverSentReading')
                    : t('probeNoRecentReadings')}
                </p>
              </div>
            ) : null
          }
          monitoringStatus={monitoringStatus}
          zone={zone}
          t={t}
        />
      ) : (
        <section className="zone-page-section zone-functional-section zone-probe-chart-section">
          <div className="zone-probe-chart-heading">
            <h2 ref={probeHeadingRef} tabIndex={-1}>
              {t('probeReadingsTitle')}
            </h2>
          </div>
          {noConnectedProbe ? (
            <EmptyState compact title={t('probeNoConnectedProbe')} />
          ) : null}
        </section>
      )}
      {isEditingTemperature ? (
        <TemperatureEntryModal
          onCancel={closeTemperatureEditor}
          canSubmit={canEnterManually}
          isSaving={isSavingTemperature}
          onSubmit={handleManualTemperatureSubmit}
          date={temperatureDate}
          onDateChange={setTemperatureDate}
          value={manualTemperature}
          onValueChange={setManualTemperature}
          error={temperatureError}
          t={t}
        />
      ) : null}
    </>
  );
}

function TemperatureEntryModal({
  onCancel,
  canSubmit,
  isSaving,
  onSubmit,
  date,
  onDateChange,
  value,
  onValueChange,
  error,
  t,
}: {
  onCancel: () => void;
  canSubmit: boolean;
  isSaving: boolean;
  onSubmit: (event: FormEvent<HTMLFormElement>) => void;
  date: string;
  onDateChange: (value: string) => void;
  value: string;
  onValueChange: (value: string) => void;
  error: string | null;
  t: Translator;
}) {
  const dialogRef = useRef<HTMLElement>(null);
  const savingRef = useRef(isSaving);
  savingRef.current = isSaving;

  useLayoutEffect(() => {
    dialogRef.current?.focus({ preventScroll: true });
  }, []);

  useEffect(() => {
    function handleKeyDown(event: KeyboardEvent) {
      if (event.key === 'Escape') {
        if (!savingRef.current) onCancel();
        return;
      }
      if (event.key !== 'Tab') return;
      const dialog = dialogRef.current;
      if (!dialog) return;
      const controls = Array.from(
        dialog.querySelectorAll<HTMLElement>(
          'input:not(:disabled), button:not(:disabled)',
        ),
      );
      const first = controls[0];
      const last = controls[controls.length - 1];
      if (!first || !last) return;
      if (
        event.shiftKey &&
        (document.activeElement === first ||
          !dialog.contains(document.activeElement))
      ) {
        event.preventDefault();
        last.focus();
      } else if (
        !event.shiftKey &&
        (document.activeElement === last ||
          !dialog.contains(document.activeElement))
      ) {
        event.preventDefault();
        first.focus();
      }
    }
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [onCancel]);

  return (
    <ModalPortal>
      {/* biome-ignore lint/a11y/noStaticElementInteractions: The backdrop is pointer-only; the dialog provides Cancel and Escape. */}
      <div
        className="modal-backdrop"
        onMouseDown={() => {
          if (!isSaving) onCancel();
        }}
      >
        <section
          ref={dialogRef}
          className="zone-temperature-modal"
          tabIndex={-1}
          role="dialog"
          aria-modal="true"
          aria-labelledby="zone-temperature-modal-title"
          onMouseDown={(event) => event.stopPropagation()}
        >
          <div className="zone-temperature-modal-heading">
            <h2 id="zone-temperature-modal-title">
              {t('manualTemperatureTitle')}
            </h2>
            <button
              className="modal-close-button"
              type="button"
              aria-label={t('cancel')}
              onClick={onCancel}
              disabled={isSaving}
            >
              <PolypbaseIcon name="close" size={18} />
            </button>
          </div>
          <form className="zone-inline-editor" onSubmit={onSubmit}>
            <label>
              <span className="measurement-field-label">{t('commonDate')}</span>
              <input
                type="date"
                value={date}
                onChange={(event) => onDateChange(event.target.value)}
                aria-invalid={error ? 'true' : undefined}
                aria-describedby={error ? 'zone-temperature-error' : undefined}
                required
              />
            </label>
            <label>
              <span className="measurement-field-label">
                {t('manualTemperatureValue')}
              </span>
              <input
                type="number"
                inputMode="decimal"
                step="0.01"
                value={value}
                onChange={(event) => onValueChange(event.target.value)}
                aria-invalid={error ? 'true' : undefined}
                aria-describedby={error ? 'zone-temperature-error' : undefined}
                required
              />
            </label>
            {error ? (
              <p
                className="inline-error"
                id="zone-temperature-error"
                role="alert"
              >
                {error}
              </p>
            ) : null}
            <div className="zone-inline-editor-actions">
              <button
                className="primary-button"
                type="submit"
                disabled={isSaving || !canSubmit}
              >
                {isSaving ? t('saving') : t('manualTemperatureSave')}
              </button>
              <button
                className="secondary-button"
                type="button"
                onClick={onCancel}
                disabled={isSaving}
              >
                {t('cancel')}
              </button>
            </div>
          </form>
        </section>
      </div>
    </ModalPortal>
  );
}

function Metric({ label, value }: { label: string; value: string }) {
  return (
    <span className="metric">
      <small>{label}</small>
      <strong>{value}</strong>
    </span>
  );
}

function getTodayInputValue() {
  const today = new Date();
  today.setMinutes(today.getMinutes() - today.getTimezoneOffset());
  return today.toISOString().slice(0, 10);
}
