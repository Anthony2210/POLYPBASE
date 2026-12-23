import { useState } from 'react';
import { ApiResourceCancelledError } from '../api/client';
import { useIsDesktopApp } from '../hooks/useIsDesktopApp';
import { getLanguageLocale, type Language, type Translator } from '../i18n';
import type { LocationsGroupingPreference, ThermalZone } from '../types';
import type { LocationBlock } from '../types/admin';
import { createOneDecimalFormatter } from '../utils/environmentFormat';
import {
  TEMPERATURE_LEVEL_KEYS,
  type TemperatureLevel,
} from '../utils/temperatureThresholds';
import { parseZoneTemperature } from '../utils/thermalZoneOrdering';
import FilterBar from './FilterBar';
import GroupHeading from './GroupHeading';
import LocationCard from './LocationCard';
import locationPage from './LocationPage.module.css';
import styles from './LocationsDirectory.module.css';
import PageLoader from './PageLoader';
import SegmentedControl from './SegmentedControl';
import { InlineError } from './states';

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
  const isDesktop = useIsDesktopApp();
  const locale = getLanguageLocale(language);
  const collator = new Intl.Collator(locale, {
    numeric: true,
    sensitivity: 'base',
  });
  const number = createOneDecimalFormatter(locale);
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
        <div className={`zone-overview ${locationPage.root}`}>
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
                {(
                  Object.keys(TEMPERATURE_LEVEL_KEYS) as TemperatureLevel[]
                ).map((level) => (
                  <option key={level} value={level}>
                    {t(TEMPERATURE_LEVEL_KEYS[level])}
                  </option>
                ))}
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
                  : `${number.format(entries[0].target)} °C`;
            return (
              <section key={`${grouping}:${key}`}>
                <GroupHeading>
                  {title} ({entries.length})
                </GroupHeading>
                <div
                  className={
                    isDesktop
                      ? `${styles.grid} ${styles.desktopGrid}`
                      : styles.grid
                  }
                >
                  {entries.map(({ zone, target }) => (
                    <LocationCard
                      key={zone.id}
                      zone={zone}
                      target={target}
                      onOpenZone={onOpenZone}
                      number={number}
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
