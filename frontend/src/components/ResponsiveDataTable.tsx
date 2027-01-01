import type { Key, ReactNode } from 'react';
import { useIsPhoneLayout } from '../hooks/useIsPhoneLayout';
import type { Translator } from '../i18n';
import type { TableSort } from '../utils/tableSorting';
import styles from './ResponsiveDataTable.module.css';
import { SortableHeader, type SortOption } from './SortableHeader';

export type DataTableColumn<Row, SortKey extends string> = {
  label: string;
  options: readonly [SortOption<SortKey>, ...SortOption<SortKey>[]];
  render: (row: Row) => ReactNode;
};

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
    // biome-ignore-start lint/a11y/useFocusableInteractive: Only sort buttons and controls inside cells enter the tab order.
    <div
      role="table"
      aria-label={label}
      className={styles.table}
      data-layout={phone ? 'cards' : 'table'}
      style={{ gridTemplateColumns: phone ? undefined : tracks }}
    >
      <div role="row" className={`${styles.row} ${styles.heading}`}>
        {columns.map(({ label, options }) => (
          <SortableHeader
            key={options[0].key}
            as="columnheader"
            label={label}
            options={options}
            sort={sort}
            onSort={onSort}
            t={t}
          />
        ))}
      </div>
      {rows.map((row) => (
        <div role="row" key={rowKey(row)} className={styles.row}>
          {columns.map(({ label, options, render }, index) => (
            <div role={index === 0 ? 'rowheader' : 'cell'} key={options[0].key}>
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
    // biome-ignore-end lint/a11y/useFocusableInteractive: End of the static table.
    // biome-ignore-end lint/a11y/useSemanticElements: End of the responsive grid.
  );
}
