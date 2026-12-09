import type { ReactNode } from 'react';
import type { Translator } from '../i18n';
import type { OverviewGrouping } from './overviewPlanning';
import PolypbaseIcon from './PolypbaseIcon';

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
    <section
      className={
        includeLocation
          ? 'overview-filters overview-filters-priority overview-filters-with-location'
          : 'overview-filters overview-filters-priority'
      }
      aria-label={t('overviewFilters')}
    >
      <header className="overview-filters-header">
        <div>
          <strong>{t('overviewRefineList')}</strong>
          <span>
            <b>{shown}</b>/{total} {t('overviewShowing')}
          </span>
        </div>
        {onReset && (
          <button type="button" onClick={onReset}>
            <span className="button-icon-label">
              <PolypbaseIcon name="reset-filter" size={15} />
              {t('overviewResetFilters')}
            </span>
          </button>
        )}
      </header>
      <div className="overview-filter-fields">{children}</div>
    </section>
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
      <span>{t('commonBoxSearch')}</span>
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
