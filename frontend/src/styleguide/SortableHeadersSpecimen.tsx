import { type ReactNode, useState } from 'react';
import { SortableHeader, type SortOption } from '../components/SortableHeader';
import { createTranslator } from '../i18n';
import { type TableSort, sortLoadedRows } from '../utils/tableSorting';
import styles from './Styleguide.module.css';

const t = createTranslator('en');
const rows = [
  {
    code: 'DEMO-10',
    species: 'Étoile',
    createdOn: '2026-03-04',
    recordedOn: '2026-03-09',
    polyps: 12,
    ephyrae: 0,
  },
  {
    code: 'DEMO-2',
    species: 'Aurelia',
    createdOn: '2025-11-18',
    recordedOn: '2026-03-16',
    polyps: 0,
    ephyrae: 4,
  },
  {
    code: 'DEMO-4',
    species: 'Aurelia',
    createdOn: '2026-03-05',
    recordedOn: null,
    polyps: null,
    ephyrae: null,
  },
];

type Key = keyof (typeof rows)[number];
const columns: {
  label: string;
  options: [SortOption<Key>, ...SortOption<Key>[]];
}[] = [
  {
    label: t('commonBox'),
    options: [
      { key: 'code', label: t('speciesDetailCode'), kind: 'text' },
      { key: 'species', label: t('commonSpecies'), kind: 'text' },
    ],
  },
  {
    label: t('boxInventoryDates'),
    options: [
      { key: 'createdOn', label: t('createdOn'), kind: 'date' },
      { key: 'recordedOn', label: t('commonLatestRecord'), kind: 'date' },
    ],
  },
  {
    label: t('commonLatestRecord'),
    options: [
      { key: 'polyps', label: t('polypCountLabel'), kind: 'number' },
      { key: 'ephyrae', label: t('ephyraeCountLabel'), kind: 'number' },
    ],
  },
];

function Sample({
  native,
  portalHost,
}: {
  native?: boolean;
  portalHost: HTMLElement | null;
}) {
  const [sort, setSort] = useState<TableSort<Key> | null>(null);
  const sorted = sort
    ? sortLoadedRows(rows, sort.direction, [(row) => row[sort.key]], 'en')
    : rows;
  const headers = columns.map(({ label, options }) => (
    <SortableHeader<Key>
      as={native ? 'th' : 'div'}
      label={label}
      options={native || options[0].key !== 'polyps' ? options : [options[0]]}
      key={label}
      sort={sort}
      onSort={setSort}
      t={t}
      portalHost={portalHost}
    />
  ));
  function cells(
    row: (typeof rows)[number],
    cell: (value: ReactNode) => ReactNode,
  ) {
    return (
      <>
        {cell(
          <>
            {row.code}
            <br />
            {row.species}
          </>,
        )}
        {cell(
          <>
            {row.createdOn}
            <br />
            {row.recordedOn ?? '—'}
          </>,
        )}
        {cell(
          <>
            {row.polyps ?? '—'} / {row.ephyrae ?? '—'}
          </>,
        )}
      </>
    );
  }
  return (
    <div className={styles.panel}>
      <h3>{native ? 'Native table' : 'Visual grid'}</h3>
      <div className={styles.sortScroll}>
        {native ? (
          <table className={styles.sortTable} aria-label="Native table">
            <thead>
              <tr>{headers}</tr>
            </thead>
            <tbody>
              {sorted.map((row) => (
                <tr key={row.code}>
                  {cells(row, (value) => (
                    <td>{value}</td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        ) : (
          <div className={styles.sortGrid}>
            <div className={styles.sortGridRow}>{headers}</div>
            {sorted.map((row) => (
              <div className={styles.sortGridRow} key={row.code}>
                {cells(row, (value) => (
                  <div>{value}</div>
                ))}
              </div>
            ))}
          </div>
        )}
      </div>
    </div>
  );
}

export function SortableHeadersSpecimen() {
  const [portalHost, setPortalHost] = useState<HTMLDivElement | null>(null);
  return (
    <section aria-labelledby="sortable-headers">
      <h2 id="sortable-headers">Sortable headers</h2>
      <div className={styles.grid}>
        <Sample native portalHost={portalHost} />
        <Sample portalHost={portalHost} />
      </div>
      <div ref={setPortalHost} />
    </section>
  );
}
