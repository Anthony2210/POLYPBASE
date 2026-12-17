import { type CSSProperties, useState } from 'react';
import { ApiResourceCancelledError } from '../api/client';
import { getLanguageLocale, type Language, type Translator } from '../i18n';
import type { LocationsGroupingPreference, ThermalZone } from '../types';
import type { LocationBlock } from '../types/admin';
import type { TemperatureLevel } from '../utils/temperatureThresholds';
import { parseZoneTemperature } from '../utils/thermalZoneOrdering';
import FilterBar from './FilterBar';
import styles from './LocationsDirectory.module.css';
import PageLoader from './PageLoader';
import SegmentedControl from './SegmentedControl';
import { InlineError } from './states';
import TemperatureSparkline from './TemperatureSparkline';

const levelLabels = {
  normal: 'temperatureLevelNormal',
  watch: 'temperatureLevelWatch',
  out: 'temperatureLevelOut',
} as const;

const initialFilters = { search: '', block: '', level: '', occupancy: '' };
type Filters = typeof initialFilters;

function matches(zone: ThermalZone, filters: Filters) {
  const query = filters.search.trim().toLocaleLowerCase();
  if (
    query &&
    ![zone.name, zone.block?.name, ...(zone.box_codes ?? [])].some((value) =>
      value?.toLocaleLowerCase().includes(query),
    )
  )
    return false;

  if (
    filters.block &&
    filters.block !== (zone.block ? String(zone.block.id) : 'none')
  )
    return false;
  if (filters.level === 'no-reading') {
    if (zone.thermal_monitoring?.mean_temperature_c != null) return false;
  } else if (
    filters.level &&
    filters.level !== zone.thermal_monitoring?.deviation_level
  ) {
    return false;
  }
  if (filters.occupancy === 'available')
    return zone.capacity != null && zone.box_count < zone.capacity;
  if (filters.occupancy === 'full')
    return zone.capacity != null && zone.box_count >= zone.capacity;
  return true;
}

function dateMilliseconds(value?: string) {
  const timestamp = value ? Date.parse(value) : NaN;
  return Number.isFinite(timestamp) ? timestamp : null;
}

export function ZonesView({
  isLoading,
  zones,
  blocks,
  grouping,
  language,
  onGroupingChange,
  onOpenZone,
  t,
}: {
  isLoading: boolean;
  zones: ThermalZone[];
  blocks: LocationBlock[];
  grouping: LocationsGroupingPreference;
  language: Language;
  onGroupingChange: (grouping: LocationsGroupingPreference) => Promise<void>;
  onOpenZone: (id: number) => void;
  t: Translator;
}) {
  const [filters, setFilters] = useState(initialFilters);
  const [isSaving, setIsSaving] = useState(false);
  const [saveFailed, setSaveFailed] = useState(false);
  const locale = getLanguageLocale(language);
  const collator = new Intl.Collator(locale, {
    numeric: true,
    sensitivity: 'base',
  });
  const temperature = new Intl.NumberFormat(locale, {
    style: 'unit',
    unit: 'celsius',
    maximumFractionDigits: 2,
  });
  const salinity = new Intl.NumberFormat(locale, {
    minimumFractionDigits: 1,
    maximumFractionDigits: 1,
  });
  const formatTemperature = (value: number | null) =>
    value === null ? '—' : temperature.format(value);
  const blockNames = new Map(blocks.map(({ id, name }) => [String(id), name]));
  for (const { block } of zones) {
    if (block) blockNames.set(String(block.id), block.name);
  }
  const sortedBlocks = [...blockNames].sort((a, b) =>
    collator.compare(a[1], b[1]),
  );
  const visible = zones
    .filter((zone) => matches(zone, filters))
    .map((zone) => ({
      zone,
      target: parseZoneTemperature(zone.target_temperature_c),
    }))
    .sort(
      (a, b) =>
        (a.target ?? Infinity) - (b.target ?? Infinity) ||
        collator.compare(a.zone.name, b.zone.name),
    );
  const groups = new Map<string, typeof visible>();
  for (const entry of visible) {
    const key =
      grouping === 'block'
        ? String(entry.zone.block?.id ?? 'none')
        : String(entry.target ?? 'none');
    const group = groups.get(key);
    if (group) group.push(entry);
    else groups.set(key, [entry]);
  }
  const groupKeys =
    grouping === 'block'
      ? [...sortedBlocks.map(([id]) => id), 'none']
      : [...groups.keys()];

  function updateFilter(field: keyof Filters, value: string) {
    setFilters((current) => ({ ...current, [field]: value }));
  }

  async function saveGrouping(next: LocationsGroupingPreference) {
    if (next === grouping || isSaving) return;
    setIsSaving(true);
    setSaveFailed(false);
    try {
      await onGroupingChange(next);
    } catch (error) {
      if (!(error instanceof ApiResourceCancelledError)) setSaveFailed(true);
    } finally {
      setIsSaving(false);
    }
  }

  return (
    <section className="zone-overview-shell">
      {isLoading ? (
        <PageLoader variant="zones" label={t('zonesTitle')} />
      ) : (
        <div className="zone-overview">
          <FilterBar
            ariaLabel={t('zonesFilters')}
            title={t('overviewRefineList')}
            shown={visible.length}
            total={zones.length}
            showingLabel={t('zonesShowing')}
            resetLabel={t('overviewResetFilters')}
            resetDisabled={!Object.values(filters).some(Boolean)}
            onReset={() => setFilters(initialFilters)}
            fieldsClassName={styles.fields}
          >
            <label>
              <span>{t('commonSearch')}</span>
              <input
                type="search"
                value={filters.search}
                placeholder={t('zonesSearchPlaceholder')}
                onChange={(event) => updateFilter('search', event.target.value)}
              />
            </label>
            <label>
              <span>{t('zonesFilterBlock')}</span>
              <select
                value={filters.block}
                onChange={(event) => updateFilter('block', event.target.value)}
              >
                <option value="">{t('zonesFilterAllBlocks')}</option>
                {sortedBlocks.map(([id, name]) => (
                  <option key={id} value={id}>
                    {name}
                  </option>
                ))}
                <option value="none">{t('adminLabNoBlock')}</option>
              </select>
            </label>
            <label>
              <span>{t('zonesFilterTemperatureLevel')}</span>
              <select
                value={filters.level}
                onChange={(event) => updateFilter('level', event.target.value)}
              >
                <option value="">{t('zonesFilterAllLevels')}</option>
                {(Object.keys(levelLabels) as TemperatureLevel[]).map(
                  (level) => (
                    <option key={level} value={level}>
                      {t(levelLabels[level])}
                    </option>
                  ),
                )}
                <option value="no-reading">{t('zonesFilterNoReading')}</option>
              </select>
            </label>
            <label>
              <span>{t('zoneOccupancy')}</span>
              <select
                value={filters.occupancy}
                onChange={(event) =>
                  updateFilter('occupancy', event.target.value)
                }
              >
                <option value="">{t('zoneFilterAll')}</option>
                <option value="available">
                  {t('zonesFilterOccupancyAvailable')}
                </option>
                <option value="full">{t('zonesFilterOccupancyFull')}</option>
              </select>
            </label>
            <div className={styles.groupControl}>
              <span aria-hidden="true">{t('zonesGroupBy')}</span>
              <SegmentedControl
                label={t('zonesGroupBy')}
                options={[
                  { value: 'block', label: t('zonesFilterBlock') },
                  { value: 'temperature', label: t('temperature') },
                ]}
                value={grouping}
                disabled={isSaving}
                onChange={(next) => void saveGrouping(next)}
              />
            </div>
          </FilterBar>
          {saveFailed && (
            <InlineError
              title={t('zonesGroupBy')}
              message={t('zonesGroupingSaveError')}
              compact
            />
          )}
          {visible.length === 0 && (
            <p className="muted compact-text">
              {t(zones.length ? 'zonesFilterEmpty' : 'zonesEmpty')}
            </p>
          )}
          {groupKeys.map((key) => {
            const entries = groups.get(key);
            if (!entries) return null;
            const title =
              grouping === 'block'
                ? (blockNames.get(key) ?? t('adminLabNoBlock'))
                : entries[0].target === null
                  ? t('zonesNoTargetTemperature')
                  : formatTemperature(entries[0].target);
            return (
              <section key={`${grouping}:${key}`}>
                <h2 className="overview-group-heading">
                  {title} ({entries.length})
                </h2>
                <div className={styles.grid}>
                  {entries.map(({ zone, target }) => (
                    <LocationCard
                      key={zone.id}
                      zone={zone}
                      target={target}
                      onOpenZone={onOpenZone}
                      formatTemperature={formatTemperature}
                      salinity={salinity}
                      t={t}
                    />
                  ))}
                </div>
              </section>
            );
          })}
        </div>
      )}
    </section>
  );
}

function LocationCard({
  zone,
  target,
  onOpenZone,
  formatTemperature,
  salinity,
  t,
}: {
  zone: ThermalZone;
  target: number | null;
  onOpenZone: (id: number) => void;
  formatTemperature: (value: number | null) => string;
  salinity: Intl.NumberFormat;
  t: Translator;
}) {
  const monitoring = zone.thermal_monitoring;
  const mean = monitoring?.mean_temperature_c ?? null;
  const level = monitoring?.deviation_level ?? null;
  const measuredSalinity = parseZoneTemperature(
    zone.latest_salinity?.salinity_psu,
  );
  const { capacity, box_count: used } = zone;
  const percentage =
    capacity != null && capacity > 0
      ? Math.min(100, (used / capacity) * 100)
      : 0;
  return (
    <article
      className={`zone-card ${mean === null ? 'is-missing' : 'is-recorded'}`}
    >
      <button
        className="zone-card-body"
        type="button"
        onClick={() => onOpenZone(zone.id)}
      >
        <span className="zone-card-heading">
          <span>
            <strong>{zone.name}</strong>
            <small>{zone.organization.name}</small>
          </span>
          <span className="zone-card-arrow" aria-hidden="true" />
        </span>
        <TemperatureSparkline
          series={monitoring?.series ?? []}
          target={target}
          level={level}
          windowStartMs={dateMilliseconds(monitoring?.window_start)}
          windowEndMs={dateMilliseconds(monitoring?.window_end)}
        />
        {level && <span className="sr-only">{t(levelLabels[level])}</span>}
        <span className="zone-card-readings">
          <span className="zone-card-reading is-primary">
            <small>{t('zonesMeanTemperature4h')}</small>
            <strong>{formatTemperature(mean)}</strong>
          </span>
          <span className="zone-card-reading">
            <small>{t('targetTemperature')}</small>
            <strong>{formatTemperature(target)}</strong>
          </span>
        </span>
        <span className="zone-card-facts">
          <span className="zone-card-fact">
            <small>{t('zoneSalinity')}</small>
            <strong>
              {measuredSalinity === null
                ? '—'
                : `${salinity.format(measuredSalinity)} PSU`}
            </strong>
          </span>
          <span className="zone-card-fact">
            <span className="zone-card-fact-heading">
              <small>{t('zoneOccupancy')}</small>
              <strong className="zone-occupancy">
                {used} / {capacity ?? '—'}
              </strong>
            </span>
            <span
              className="zone-card-capacity-track"
              style={{ '--zone-occupancy': `${percentage}%` } as CSSProperties}
              aria-hidden="true"
            >
              <span />
            </span>
          </span>
        </span>
      </button>
    </article>
  );
}
