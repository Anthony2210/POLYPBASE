import { ArrowDown, ArrowUp } from 'lucide-react';
import { type Key, type ReactNode, useId } from 'react';
import { useIsPhoneLayout } from '../hooks/useIsPhoneLayout';
import type { Translator } from '../i18n';
import { nextTableSort, type TableSort } from '../utils/tableSorting';
import styles from './ResponsiveDataTable.module.css';
import { SortableHeader, type SortOption } from './SortableHeader';

export type DataTableColumn<Row, SortKey extends string> = {
  label: string;
  options: readonly [SortOption<SortKey>, ...SortOption<SortKey>[]];
  render: (row: Row) => ReactNode;
};

function MobileSort<SortKey extends string>({
  options,
  sort,
  onSort,
  t,
}: {
  options: readonly SortOption<SortKey>[];
  sort: TableSort<SortKey>;
  onSort: (sort: TableSort<SortKey>) => void;
  t: Translator;
}) {
  const id = useId();
  const ascending = sort.direction === 'ascending';
  const Icon = ascending ? ArrowUp : ArrowDown;
  return (
    <div className={styles.mobileSort}>
      <label htmlFor={id}>{t('commonSortBy')}</label>
      <select
        id={id}
        value={sort.key}
        onChange={(event) => {
          const option = options.find(({ key }) => key === event.target.value);
          if (option) onSort(nextTableSort(sort, option.key, option.kind));
        }}
      >
        {options.map(({ key, label }) => (
          <option value={key} key={key}>
            {label}
          </option>
        ))}
      </select>
      <button
        type="button"
        className={`secondary-button ${styles.reverse}`}
        aria-label={t(
          ascending
            ? 'commonSortSwitchDescending'
            : 'commonSortSwitchAscending',
        )}
        onClick={() =>
          onSort({
            key: sort.key,
            direction: ascending ? 'descending' : 'ascending',
          })
        }
      >
        <Icon size={16} aria-hidden="true" />
      </button>
    </div>
  );
}

/** On phones the leading cell spans the card, and remaining cells pair up below it. */
export function ResponsiveDataTable<Row, SortKey extends string>({
  label,
  columns,
  rows,
  rowKey,
  tracks,
  sort,
  onSort,
  t,
}: {
  label: string;
  columns: readonly DataTableColumn<Row, SortKey>[];
  rows: readonly Row[];
  rowKey: (row: Row) => Key;
  tracks: string;
  sort: TableSort<SortKey>;
  onSort: (sort: TableSort<SortKey>) => void;
  t: Translator;
}) {
  const phone = useIsPhoneLayout();
  return (
    // biome-ignore-start lint/a11y/useSemanticElements: Grid tracks reflow the same accessible rows into cards on phones.
    // biome-ignore-start lint/a11y/useFocusableInteractive: Only sort controls and links inside cells enter the tab order.
    <div className={styles.frame}>
      {phone && (
        <MobileSort
          options={columns.flatMap(({ options }) => options)}
          sort={sort}
          onSort={onSort}
          t={t}
        />
      )}
      <div
        role="table"
        aria-label={label}
        className={styles.table}
        data-layout={phone ? 'cards' : 'table'}
        style={{ gridTemplateColumns: phone ? undefined : tracks }}
      >
        <div
          role="row"
          className={phone ? 'sr-only' : `${styles.row} ${styles.heading}`}
        >
          {columns.map(({ label, options }) =>
            phone ? (
              <div
                role="columnheader"
                key={options[0].key}
                aria-sort={
                  options.some(({ key }) => key === sort.key)
                    ? sort.direction
                    : undefined
                }
              >
                {label}
              </div>
            ) : (
              <SortableHeader
                key={options[0].key}
                as="columnheader"
                label={label}
                options={options}
                sort={sort}
                onSort={onSort}
                t={t}
              />
            ),
          )}
        </div>
        {rows.map((row) => (
          <div role="row" key={rowKey(row)} className={styles.row}>
            {columns.map(({ label, options, render }, index) => (
              <div
                role={index === 0 ? 'rowheader' : 'cell'}
                key={options[0].key}
              >
                {phone && index !== 0 && (
                  <small className={styles.cardLabel} aria-hidden="true">
                    {label}
                  </small>
                )}
                {render(row)}
              </div>
            ))}
          </div>
        ))}
      </div>
    </div>
    // biome-ignore-end lint/a11y/useFocusableInteractive: End of the static table.
    // biome-ignore-end lint/a11y/useSemanticElements: End of the responsive grid.
  );
}
