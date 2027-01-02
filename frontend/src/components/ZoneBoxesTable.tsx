import { useMemo, useState } from 'react';
import type { Language, Translator } from '../i18n';
import type { BoxItem } from '../types';
import { formatDisplayDate } from '../utils/dateFormat';
import { sortLoadedRows, type TableSort } from '../utils/tableSorting';
import BoxTrackingPreview from './BoxTrackingPreview';
import {
  type DataTableColumn,
  ResponsiveDataTable,
} from './ResponsiveDataTable';
import styles from './ZoneBoxesTable.module.css';

type SortKey = 'code' | 'species' | 'polyps' | 'ephyrae' | 'since' | 'latest';

const missing = '—';
const code = (box: BoxItem) => box.global_code;
const species = (box: BoxItem) => box.species.scientific_name;
const polyps = (box: BoxItem) => box.current_polyp_state.polyp_count;
const ephyrae = (box: BoxItem) => box.latest_measurement?.ephyrae_count;
const since = (box: BoxItem) => box.current_location_started_at;
const latest = (box: BoxItem) => box.latest_measurement?.measured_on;

const timestamp = (value: string | null | undefined) =>
  value ? Date.parse(value) : NaN;
const sortValues = {
  code,
  species,
  polyps,
  ephyrae,
  since: (box: BoxItem) => timestamp(since(box)),
  latest: (box: BoxItem) => timestamp(latest(box)),
};

function BoxDate({ value }: { value?: string | null }) {
  return value && Number.isFinite(timestamp(value)) ? (
    <time className={styles.date} dateTime={value}>
      {formatDisplayDate(value)}
    </time>
  ) : (
    missing
  );
}

function BoxCount({
  value,
  estimated,
  series,
  t,
}: {
  value: number | null | undefined;
  estimated?: boolean | null;
  series: 'polyps' | 'ephyrae';
  t: Translator;
}) {
  return (
    <strong className={styles[series]}>
      {value ?? missing}
      {value != null && estimated === true && (
        <>
          <span aria-hidden="true" title={t('measurementEstimation')}>
            *
          </span>
          <span className="sr-only"> {t('measurementEstimation')}</span>
        </>
      )}
    </strong>
  );
}

export default function ZoneBoxesTable({
  boxes,
  language,
  onOpenBox,
  t,
}: {
  boxes: readonly BoxItem[];
  language: Language;
  onOpenBox: (id: number) => void;
  t: Translator;
}) {
  const [sort, setSort] = useState<TableSort<SortKey>>({
    key: 'species',
    direction: 'ascending',
  });
  const rows = useMemo(() => {
    // Keep ties in the default order, even when reversing a column.
    const ordered = sortLoadedRows(
      boxes,
      'ascending',
      [species, code],
      language,
    );
    if (sort.key === 'species' && sort.direction === 'ascending')
      return ordered;
    return sortLoadedRows(
      ordered,
      sort.direction,
      [sortValues[sort.key]],
      language,
    );
  }, [boxes, language, sort]);

  const columns: DataTableColumn<BoxItem, SortKey>[] = [
    {
      label: t('commonBox'),
      options: [
        { key: 'code', label: t('speciesDetailCode'), kind: 'text' },
        { key: 'species', label: t('commonSpecies'), kind: 'text' },
      ],
      render: (box) => (
        <div className={styles.identity}>
          <BoxTrackingPreview
            boxId={box.id}
            code={code(box)}
            speciesName={species(box)}
            linkClassName={styles.code}
            language={language}
            onOpenBox={(id) => onOpenBox(id)}
            t={t}
          />
          <small className={styles.species}>{species(box)}</small>
        </div>
      ),
    },
    {
      label: t('polyps'),
      options: [{ key: 'polyps', label: t('polyps'), kind: 'number' }],
      render: (box) => {
        const source = box.current_polyp_state.source;
        const measurement = box.latest_measurement;
        return (
          <BoxCount
            value={polyps(box)}
            estimated={
              source?.kind === 'measurement' && source.id === measurement?.id
                ? measurement.polyp_count_estimated
                : undefined
            }
            series="polyps"
            t={t}
          />
        );
      },
    },
    {
      label: t('ephyraeFull'),
      options: [{ key: 'ephyrae', label: t('ephyraeFull'), kind: 'number' }],
      render: (box) => (
        <BoxCount
          value={ephyrae(box)}
          estimated={box.latest_measurement?.ephyrae_count_estimated}
          series="ephyrae"
          t={t}
        />
      ),
    },
    {
      label: t('zoneCurrentStaySince'),
      options: [
        { key: 'since', label: t('zoneCurrentStaySince'), kind: 'date' },
      ],
      render: (box) => <BoxDate value={since(box)} />,
    },
    {
      label: t('commonLatestRecord'),
      options: [
        { key: 'latest', label: t('commonLatestRecord'), kind: 'date' },
      ],
      render: (box) => <BoxDate value={latest(box)} />,
    },
  ];
  return (
    <ResponsiveDataTable
      label={t('zoneBoxesDirectoryTitle')}
      columns={columns}
      rows={rows}
      rowKey={(box) => box.id}
      tracks="minmax(0, 30fr) repeat(2, minmax(0, 14fr)) repeat(2, minmax(0, 21fr))"
      sort={sort}
      onSort={setSort}
      t={t}
    />
  );
}
