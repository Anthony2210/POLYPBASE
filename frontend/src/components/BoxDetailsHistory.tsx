import { useMemo, useRef, useState, type MouseEvent } from 'react';
import type { BoxHistoryState } from '../hooks/useBoxHistory';
import { useIsPhoneLayout } from '../hooks/useIsPhoneLayout';
import { useIsTabletLayout } from '../hooks/useIsTabletLayout';
import {
  createTranslator,
  getLanguageLocale,
  type Language,
  type Translator,
} from '../i18n';
import type {
  BiologicalMeasurement,
  BoxLocation,
  IncomingSubculture,
} from '../types';
import type { BiologicalTimelineEntry } from '../utils/biologicalTimeline';
import {
  buildBoxDetailsRows,
  type BoxDetailsRow,
} from '../utils/boxDetailsHistory';
import { formatDisplayDate, formatDisplayDateTime } from '../utils/dateFormat';
import styles from './BoxDetailsHistory.module.css';
import FilterBar from './FilterBar';
import { RowActionMenu } from './RowActionMenu';
import { EmptyState, InlineError, LoadingState } from './states';

const PAGE_SIZE = 24;
const NOTE_LIMIT = 140;
const missing = '—';
const kinds = ['record', 'move', 'subculture'] as const;
const normalizeSearch = (value: string) =>
  value
    .normalize('NFD')
    .replace(/\p{Diacritic}/gu, '')
    .toLocaleLowerCase();

type OpenBox = (boxId: number, globalCode: string) => void;
type CorrectMovement = (
  movementId: number,
  returnFocus: HTMLButtonElement,
) => void;

export default function BoxDetailsHistory({
  boxCode,
  history,
  incoming,
  language,
  locations,
  measurements,
  timeline,
  correctableMovementIds,
  onCorrectMovement,
  onSelectBox,
}: {
  boxCode: string;
  history: BoxHistoryState;
  incoming?: readonly IncomingSubculture[];
  language: Language;
  locations: BoxLocation[];
  measurements: BiologicalMeasurement[];
  timeline?: readonly BiologicalTimelineEntry[];
  correctableMovementIds?: readonly number[];
  onCorrectMovement?: CorrectMovement;
  onSelectBox: OpenBox;
}) {
  const t = useMemo(() => createTranslator(language), [language]);
  const salinityFormat = useMemo(
    () =>
      new Intl.NumberFormat(getLanguageLocale(language), {
        minimumFractionDigits: 1,
        maximumFractionDigits: 1,
      }),
    [language],
  );
  const tablet = useIsTabletLayout();
  const phone = useIsPhoneLayout();
  const [search, setSearch] = useState('');
  const [eventKind, setEventKind] = useState('');
  const [author, setAuthor] = useState('');
  const [year, setYear] = useState('');
  const [limit, setLimit] = useState(PAGE_SIZE);
  const rows = useMemo(
    () =>
      buildBoxDetailsRows({
        measurements,
        timeline,
        incoming,
        history,
        locations,
        language,
        t,
      }),
    [measurements, timeline, incoming, history, locations, language, t],
  );
  const authors = [
    ...new Set(rows.map((row) => row.author).filter(Boolean)),
  ].sort((a, b) => a.localeCompare(b, language));
  const years = [...new Set(rows.flatMap((row) => row.years))].sort((a, b) =>
    b.localeCompare(a),
  );
  const searchTokens = normalizeSearch(search)
    .trim()
    .split(/\s+/)
    .filter(Boolean);
  const matching = rows.filter((row) => {
    if (
      (eventKind && row.kind !== eventKind) ||
      (author && row.author !== author) ||
      (year && !row.years.includes(year))
    )
      return false;
    if (!searchTokens.length) return true;
    const searchable = normalizeSearch(
      [boxCode, row.note, ...row.searchable].join(' '),
    );
    return searchTokens.every((token) => searchable.includes(token));
  });
  const visible = matching.slice(0, limit);
  const pending = history.loading || history.failed;
  const counts = [
    t('polypCountLabel'),
    t('ephyraeCountLabel'),
    t('commonSalinityPsu'),
  ];
  const eventOptions = [
    t('commonRecordsAuditLabel'),
    t('movementLegend'),
    t('auditFamilySubcultures'),
  ];

  function updateFilter(set: (value: string) => void, value: string) {
    set(value);
    setLimit(PAGE_SIZE);
  }

  return (
    <div
      className={styles.history}
      data-layout={phone ? 'phone' : tablet ? 'tablet' : 'desktop'}
    >
      <FilterBar
        ariaLabel={t('overviewRefineList')}
        title={t('overviewRefineList')}
        shown={visible.length}
        total={rows.length}
        showingLabel={t('zonesShowing')}
        fieldsClassName={styles.fields}
        headerAside={<span>* {t('measurementEstimation')}</span>}
      >
        <label className={styles.search}>
          {t('commonSearch')}
          <input
            type="search"
            value={search}
            placeholder={t('boxDetailsSearchPlaceholder')}
            onChange={(event) => updateFilter(setSearch, event.target.value)}
          />
        </label>
        <label>
          {t('boxDetailsEvent')}
          <select
            value={eventKind}
            onChange={(event) => updateFilter(setEventKind, event.target.value)}
          >
            <option value="">{t('boxDetailsAllEvents')}</option>
            {kinds.map((kind, index) => (
              <option key={kind} value={kind}>
                {eventOptions[index]}
              </option>
            ))}
          </select>
        </label>
        <label>
          {t('historyEnteredBy')}
          <select
            value={author}
            onChange={(event) => updateFilter(setAuthor, event.target.value)}
          >
            <option value="">{t('boxDetailsAllAuthors')}</option>
            {authors.map((name) => (
              <option key={name}>{name}</option>
            ))}
          </select>
        </label>
        <label>
          {t('historyYearFilter')}
          <select
            value={year}
            onChange={(event) => updateFilter(setYear, event.target.value)}
          >
            <option value="">{t('commonAllYears')}</option>
            {years.map((option) => (
              <option key={option}>{option}</option>
            ))}
          </select>
        </label>
      </FilterBar>
      <LoadingState
        isLoading={history.loading}
        label={t('boxDetailsMovesLoading')}
      />
      {history.failed ? (
        <InlineError
          compact
          title={t('movementLegend')}
          message={t('boxDetailsMovesFailed')}
          onRetry={history.retry}
          retryLabel={t('reloadAction')}
        />
      ) : null}
      {/* biome-ignore-start lint/a11y/useSemanticElements: Grid cells keep one observation per row, reflowed at smaller sizes. */}
      {/* biome-ignore-start lint/a11y/useFocusableInteractive: Headers and rows are static; only the controls inside them enter the tab order. */}
      <div
        role="table"
        aria-label={t('boxDetailsHistoryLabel')}
        aria-colcount={8}
        className={styles.table}
      >
        <div role="row" className={`${styles.row} ${styles.heading}`}>
          <span role="columnheader" className={styles.date}>
            {t('commonDate')}
          </span>
          <span role="columnheader" className={styles.event}>
            {t('boxDetailsEvent')}
          </span>
          {counts.map((label, index) => (
            <span
              key={label}
              role="columnheader"
              className={`${styles.number} ${numberColumns[index]}`}
            >
              {label}
            </span>
          ))}
          <span role="columnheader" className={styles.author}>
            {t('historyEnteredBy')}
          </span>
          <span role="columnheader" className={styles.note}>
            {t('observation')}
          </span>
          <span role="columnheader" className={styles.actions}>
            <span className="sr-only">{t('boxHeaderMoreActions')}</span>
          </span>
        </div>
        {visible.map((row) => (
          <HistoryRow
            key={row.id}
            row={row}
            counts={counts}
            salinityFormat={salinityFormat}
            t={t}
            onSelectBox={onSelectBox}
            onCorrect={
              row.kind === 'move' &&
              row.correctionId != null &&
              correctableMovementIds?.includes(row.correctionId)
                ? onCorrectMovement
                : undefined
            }
          />
        ))}
      </div>
      {/* biome-ignore-end lint/a11y/useFocusableInteractive: See the history table above. */}
      {/* biome-ignore-end lint/a11y/useSemanticElements: See the history table above. */}
      {!visible.length && (!pending || rows.length > 0) ? (
        <EmptyState
          compact
          variant={rows.length ? 'filtered' : 'empty'}
          title={t(rows.length ? 'boxDetailsNoMatch' : 'boxDetailsEmpty')}
        />
      ) : null}
      {visible.length < matching.length ? (
        <button
          type="button"
          className={`secondary-button ${styles.more}`}
          onClick={() => setLimit((value) => value + PAGE_SIZE)}
        >
          {t('boxDetailsShowMore').replace(
            '{count}',
            String(Math.min(PAGE_SIZE, matching.length - visible.length)),
          )}
        </button>
      ) : null}
    </div>
  );
}

const numberColumns = [styles.polyps, styles.ephyrae, styles.salinity];

function HistoryRow({
  row,
  counts,
  salinityFormat,
  t,
  onSelectBox,
  onCorrect,
}: {
  row: BoxDetailsRow;
  counts: string[];
  salinityFormat: Intl.NumberFormat;
  t: Translator;
  onSelectBox: OpenBox;
  onCorrect?: CorrectMovement;
}) {
  const [expanded, setExpanded] = useState(false);
  const trigger = useRef<HTMLButtonElement>(null);
  const note = row.note.trim();
  const isLong = note.length > NOTE_LIMIT;
  const record = row.kind === 'record' ? row.record : null;
  const salinityValue = record?.salinity_psu?.trim();
  const salinity =
    salinityValue && Number.isFinite(Number(salinityValue))
      ? salinityFormat.format(Number(salinityValue))
      : missing;

  return (
    // biome-ignore-start lint/a11y/useSemanticElements: Cells follow the surrounding responsive history grid.
    // biome-ignore-start lint/a11y/useFocusableInteractive: Only controls inside the static row enter the tab order.
    <div role="row" className={styles.row} data-kind={row.kind}>
      <div role="cell" className={styles.date}>
        {row.dateTime ? (
          <time dateTime={row.dateTime}>
            {row.dateTime.includes('T')
              ? formatDisplayDateTime(row.dateTime)
              : formatDisplayDate(row.dateTime)}
          </time>
        ) : (
          row.dateLabel
        )}
      </div>
      <div role="cell" className={styles.event}>
        {row.kind === 'record' ? (
          <span className={styles.record}>{t('auditObjectMeasurement')}</span>
        ) : row.kind === 'move' ? (
          <strong>{row.eventLabel}</strong>
        ) : (
          <strong>{t('subcultureEvent')}</strong>
        )}
      </div>
      {record ? (
        [
          displayCount(record.polyp_count, record.polyp_count_estimated),
          displayCount(record.ephyrae_count, record.ephyrae_count_estimated),
          salinity,
        ].map((value, index) => (
          <div
            role="cell"
            key={counts[index]}
            className={`${styles.number} ${numberColumns[index]}`}
          >
            <span className={styles.mobileLabel} aria-hidden="true">
              {counts[index]}
            </span>
            <strong>{value}</strong>
          </div>
        ))
      ) : (
        <div role="cell" aria-colspan={3} className={styles.summary}>
          {row.kind === 'move' ? (
            <MovementPath from={row.from} to={row.to} t={t} />
          ) : row.kind === 'subculture' ? (
            <SubcultureSummary row={row} t={t} onSelectBox={onSelectBox} />
          ) : null}
        </div>
      )}
      <div role="cell" aria-colindex={6} className={styles.author}>
        {row.author || missing}
      </div>
      <div role="cell" aria-colindex={7} className={styles.note}>
        <span className={styles.mobileLabel} aria-hidden="true">
          {t('observation')}
        </span>
        {note ? (
          <p>
            {isLong && !expanded
              ? `${note.slice(0, NOTE_LIMIT).trimEnd()}…`
              : note}
          </p>
        ) : row.kind !== 'move' || !row.context ? (
          missing
        ) : null}
        {isLong ? (
          <button
            className={styles.disclosure}
            type="button"
            aria-expanded={expanded}
            onClick={() => setExpanded(!expanded)}
          >
            {t(expanded ? 'historyHideComment' : 'boxDetailsReadMore')}
          </button>
        ) : null}
        {row.kind === 'move' && row.context ? (
          <small>{row.context}</small>
        ) : null}
      </div>
      <div role="cell" aria-colindex={8} className={styles.actions}>
        {row.kind === 'move' && row.correctionId != null && onCorrect ? (
          <RowActionMenu
            compact
            ariaLabel={t('boxHeaderMoreActions')}
            actions={[{ action: 'correct', label: t('boxDetailsCorrectMove') }]}
            triggerRef={trigger}
            onAction={() => {
              if (trigger.current && row.correctionId != null)
                onCorrect(row.correctionId, trigger.current);
            }}
          />
        ) : null}
      </div>
    </div>
    // biome-ignore-end lint/a11y/useFocusableInteractive: See the history row above.
    // biome-ignore-end lint/a11y/useSemanticElements: See the history row above.
  );
}

function SubcultureSummary({
  row,
  t,
  onSelectBox,
}: {
  row: Extract<BoxDetailsRow, { kind: 'subculture' }>;
  t: Translator;
  onSelectBox: OpenBox;
}) {
  if (!row.targets.length) return missing;
  const template = t(
    row.direction === 'incoming'
      ? 'boxDetailsSubcultureFrom'
      : 'boxDetailsSubcultureTo',
  );
  return row.targets.map(({ id, code, count }) => {
    const [before, after] = template
      .replace('{count}', String(count ?? missing))
      .split('{box}');
    function open(event: MouseEvent<HTMLAnchorElement>) {
      if (
        event.button !== 0 ||
        event.ctrlKey ||
        event.metaKey ||
        event.shiftKey ||
        event.altKey
      )
        return;
      event.preventDefault();
      onSelectBox(id, code);
    }
    return (
      <div key={id}>
        {before}
        <a href={`/boxes/${encodeURIComponent(code)}`} onClick={open}>
          {code}
        </a>
        {after}
      </div>
    );
  });
}

function displayCount(value: number | null, estimated: boolean | null) {
  return value == null ? missing : `${value}${estimated === true ? '*' : ''}`;
}

function MovementPath({
  from,
  to,
  t,
}: {
  from?: string;
  to?: string;
  t: Translator;
}) {
  if (from)
    return (
      <>
        {from} → {to ? <strong>{to}</strong> : missing}
      </>
    );
  if (!to) return missing;
  const [before, after] = t('boxDetailsPlacedIn').split('{destination}');
  return (
    <>
      {before}
      <strong>{to}</strong>
      {after}
    </>
  );
}
