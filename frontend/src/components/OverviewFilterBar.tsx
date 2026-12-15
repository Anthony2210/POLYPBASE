import type { ReactNode } from 'react';
import type { Translator } from '../i18n';
import FilterBar from './FilterBar';
import type { OverviewGrouping } from './overviewPlanning';

export type OverviewSortOrder = 'oldest' | 'newest';

export default function OverviewFilterBar({
  children,
  shown,
  total,
  onReset,
  includeLocation = false,
  t,
}: {
  children: ReactNode;
  shown: number;
  total: number;
  onReset?: () => void;
  includeLocation?: boolean;
  t: Translator;
}) {
  return (
    <FilterBar
      ariaLabel={t('overviewFilters')}
      title={t('overviewRefineList')}
      shown={shown}
      total={total}
      showingLabel={t('overviewShowing')}
      onReset={onReset}
      resetLabel={t('overviewResetFilters')}
      className={
        includeLocation
          ? 'overview-filters overview-filters-priority overview-filters-with-location'
          : 'overview-filters overview-filters-priority'
      }
      headerClassName="overview-filters-header"
      fieldsClassName="overview-filter-fields"
    >
      {children}
    </FilterBar>
  );
}

export function OverviewSearchField({
  query,
  onChange,
  t,
}: {
  query: string;
  onChange: (value: string) => void;
  t: Translator;
}) {
  return (
    <label>
      <span>{t('commonSearch')}</span>
      <input
        type="search"
        placeholder={t('overviewSearchPlaceholder')}
        value={query}
        onChange={(event) => onChange(event.target.value)}
      />
    </label>
  );
}

export function OverviewGroupField({
  grouping,
  onChange,
  t,
}: {
  grouping: OverviewGrouping;
  onChange: (value: OverviewGrouping) => void;
  t: Translator;
}) {
  return (
    <label>
      <span>{t('overviewGroupBy')}</span>
      <select
        value={grouping}
        onChange={(event) => onChange(event.target.value as OverviewGrouping)}
      >
        <option value="weekday">{t('overviewByWeekday')}</option>
        <option value="location">{t('overviewByZone')}</option>
        <option value="species">{t('overviewBySpecies')}</option>
        <option value="none">{t('overviewNoGrouping')}</option>
      </select>
    </label>
  );
}

export function OverviewSortField({
  sort,
  onChange,
  t,
}: {
  sort: OverviewSortOrder;
  onChange: (order: OverviewSortOrder) => void;
  t: Translator;
}) {
  return (
    <div className="overview-sort-control">
      <span>{t('overviewSort')}</span>
      <div className="overview-sort-buttons">
        <button
          type="button"
          className={sort === 'oldest' ? 'is-active' : ''}
          aria-pressed={sort === 'oldest'}
          onClick={() => onChange('oldest')}
        >
          {t('overviewSortOldest')}
        </button>
        <button
          type="button"
          className={sort === 'newest' ? 'is-active' : ''}
          aria-pressed={sort === 'newest'}
          onClick={() => onChange('newest')}
        >
          {t('overviewSortNewest')}
        </button>
      </div>
    </div>
  );
}
