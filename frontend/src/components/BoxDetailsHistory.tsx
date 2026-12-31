import { MessageSquareText } from 'lucide-react';
import {
  useMemo,
  useRef,
  useState,
  type MouseEvent,
  type ReactNode,
} from 'react';
import type { BoxHistoryState } from '../hooks/useBoxHistory';
import { useIsPhoneLayout } from '../hooks/useIsPhoneLayout';

import {
  createTranslator,
  getLanguageLocale,
  selectPluralForm,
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
import type { InactiveStatusRepairEvent } from '../utils/inactiveStatusRepair';
import {
  formatDayRange,
  placeMissedWeeks,
  type MissedWeekGap,
  type MissingWeek,
} from '../utils/missedEntries';
import styles from './BoxDetailsHistory.module.css';
import FilterBar from './FilterBar';
import { RowActionMenu, type RowActionMenuItem } from './RowActionMenu';
import { EmptyState, InlineError, LoadingState } from './states';
import { TextPopover } from './TextPopover';

const PAGE_SIZE = 24;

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
type RemoveMovement = (
  movementId: number,
  returnFocus: HTMLButtonElement,
) => void;
type RepairStatus = (
  event: InactiveStatusRepairEvent,
  returnFocus: HTMLButtonElement,
) => void;
export type MissedEntryKind = 'record' | 'move';
type AddMissedRecord = (
  weeks: readonly string[],
  returnFocus: HTMLButtonElement,
) => void;
type AddMissedEntry = (
  kind: MissedEntryKind,
  returnFocus: HTMLButtonElement,
) => void;

export default function BoxDetailsHistory({
  history,
  incoming,
  language,
  locations,
  measurements,
  timeline,
  correctableMovementIds,
  onCorrectMovement,
  onRemoveMovement,
  repairs,
  onRepairStatus,
  missedWeeks,
  onAddMissedRecord,
  missedEntryKinds,
  onAddMissedEntry,
  onSelectBox,
}: {
  history: BoxHistoryState;
  incoming?: readonly IncomingSubculture[];
  language: Language;
  locations: BoxLocation[];
  measurements: BiologicalMeasurement[];
  timeline?: readonly BiologicalTimelineEntry[];
  correctableMovementIds?: readonly number[];
  onCorrectMovement?: CorrectMovement;
  /** Offered to Admins on desktop only; the server previews and decides. */
  onRemoveMovement?: RemoveMovement;
  /** Repairs the server lists now; only an Admin on desktop receives them. */
  repairs?: readonly InactiveStatusRepairEvent[];
  onRepairStatus?: RepairStatus;
  /** Weeks without a record this user may fill here, as the server answers. */
  missedWeeks?: readonly MissingWeek[];
  onAddMissedRecord?: AddMissedRecord;
  /** What "Ajouter un oubli" offers; absent or empty hides it. */
  missedEntryKinds?: readonly MissedEntryKind[];
  onAddMissedEntry?: AddMissedEntry;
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

  const phone = useIsPhoneLayout();
  const [search, setSearch] = useState('');
  const [eventKind, setEventKind] = useState('');
  const [author, setAuthor] = useState('');
  const [year, setYear] = useState('');
  const [limit, setLimit] = useState(PAGE_SIZE);
  const repairsByAudit = useMemo(
    () =>
      new Map(
        onRepairStatus
          ? (repairs ?? []).map((event) => [event.audit_id, event])
          : [],
      ),
    [repairs, onRepairStatus],
  );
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
        repairs: repairsByAudit,
      }),
    [
      measurements,
      timeline,
      incoming,
      history,
      locations,
      language,
      t,
      repairsByAudit,
    ],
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
    const searchable = normalizeSearch([row.note, ...row.searchable].join(' '));
    return searchTokens.every((token) => searchable.includes(token));
  });
  // Missing weeks sit at their place in time, and only while nothing hides
  // a record: a search or a filter would leave them without their neighbours.
  const filtering = Boolean(searchTokens.length || eventKind || author || year);
  const items =
    !filtering && onAddMissedRecord && missedWeeks?.length
      ? placeMissedWeeks(matching, missedWeeks)
      : matching.map((row) => ({ kind: 'row' as const, row }));
  const visibleItems = items.slice(0, limit);
  const visible = visibleItems.flatMap((item) =>
    item.kind === 'row' ? [item.row] : [],
  );
  const remaining = Math.min(PAGE_SIZE, items.length - visibleItems.length);
  const addEntryRef = useRef<HTMLButtonElement>(null);
  const entryKinds = onAddMissedEntry ? (missedEntryKinds ?? []) : [];
  const hasVisibleEstimate = visible.some(
    (row) =>
      row.kind === 'record' &&
      ((row.record.polyp_count != null &&
        row.record.polyp_count_estimated === true) ||
        (row.record.ephyrae_count != null &&
          row.record.ephyrae_count_estimated === true)),
  );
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
    <div className={styles.history} data-layout={phone ? 'phone' : 'wide'}>
      <FilterBar
        ariaLabel={t('overviewRefineList')}
        title={t('overviewRefineList')}
        shown={visible.length}
        total={rows.length}
        showingLabel={t('zonesShowing')}
        fieldsClassName={styles.fields}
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
        <label className={styles.eventFilter}>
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
        {onAddMissedEntry && entryKinds.length === 1 ? (
          <div className={styles.missedEntry}>
            <button
              type="button"
              className="secondary-button"
              onClick={(event) =>
                onAddMissedEntry(entryKinds[0], event.currentTarget)
              }
            >
              {t('missedEntryAdd')}
            </button>
          </div>
        ) : onAddMissedEntry && entryKinds.length > 1 ? (
          <div className={styles.missedEntry}>
            <RowActionMenu
              ariaLabel={t('missedEntryAdd')}
              actions={entryKinds.map((kind) => ({
                action: kind,
                label: t(
                  kind === 'record'
                    ? 'auditObjectMeasurement'
                    : 'movementEvent',
                ),
              }))}
              trigger={{
                className: 'secondary-button',
                content: t('missedEntryAdd'),
              }}
              triggerRef={addEntryRef}
              onAction={(kind) => {
                if (addEntryRef.current)
                  onAddMissedEntry(kind, addEntryRef.current);
              }}
            />
          </div>
        ) : null}
      </FilterBar>
      <LoadingState
        isLoading={history.loading}
        label={t('boxDetailsMovesLoading')}
      />
      {history.failed ? (
        <InlineError
          compact
          title={t('boxDetailsMovesFailedTitle')}
          message={t('boxDetailsMovesFailed')}
          onRetry={history.retry}
          retryLabel={t('reloadAction')}
        />
      ) : null}
      {/* biome-ignore-start lint/a11y/useSemanticElements: Grid cells reflow into a compact layout on phones. */}
      {/* biome-ignore-start lint/a11y/useFocusableInteractive: Headers and rows are static; only the controls inside them enter the tab order. */}
      <div
        role="table"
        aria-label={t('boxDetailsHistoryLabel')}
        aria-colcount={7}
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
          <span role="columnheader" className={styles.actions}>
            <span className="sr-only">{t('boxInventoryActions')}</span>
          </span>
        </div>
        {visibleItems.map((item) => {
          if (item.kind === 'gap')
            return onAddMissedRecord ? (
              <MissedWeeksRow
                key={`gap:${item.gap.start}`}
                gap={item.gap}
                t={t}
                onAdd={onAddMissedRecord}
              />
            ) : null;
          const { row } = item;
          return (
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
              onRemove={
                row.kind === 'move' && row.removalId != null
                  ? onRemoveMovement
                  : undefined
              }
              repair={
                row.kind === 'move' && row.repairAuditId != null
                  ? repairsByAudit.get(row.repairAuditId)
                  : undefined
              }
              onRepair={onRepairStatus}
            />
          );
        })}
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
      {hasVisibleEstimate ? (
        <p className={styles.legend}>* {t('measurementEstimation')}</p>
      ) : null}
      {visible.length < matching.length ? (
        <button
          type="button"
          className={`secondary-button ${styles.more}`}
          onClick={() => setLimit((value) => value + PAGE_SIZE)}
        >
          {selectPluralForm(language, remaining, {
            one: t('boxDetailsShowMoreSingular').replace(
              '{count}',
              String(remaining),
            ),
            other: t('boxDetailsShowMore').replace(
              '{count}',
              String(remaining),
            ),
          })}
        </button>
      ) : null}
    </div>
  );
}

const numberColumns = [styles.polyps, styles.ephyrae, styles.salinity];

/** Consecutive weeks without a record, quiet, with the action that fills them. */
function MissedWeeksRow({
  gap,
  t,
  onAdd,
}: {
  gap: MissedWeekGap;
  t: Translator;
  onAdd: AddMissedRecord;
}) {
  const range = formatDayRange(gap.start, gap.end);
  const label =
    gap.weeks.length === 1
      ? t('missedWeekNone')
      : t('missedWeeksCount').replace('{count}', String(gap.weeks.length));
  return (
    // biome-ignore-start lint/a11y/useSemanticElements: Cells follow the surrounding responsive history grid.
    // biome-ignore-start lint/a11y/useFocusableInteractive: Only the button inside the static row enters the tab order.
    <div role="row" className={styles.row} data-kind="gap">
      <div role="cell" className={styles.date}>
        {t('missedWeeksRange')
          .replace('{start}', range.start)
          .replace('{end}', range.end)}
      </div>
      <div role="cell" aria-colspan={4} className={styles.gapLabel}>
        {label}
      </div>
      <div
        role="cell"
        aria-colindex={6}
        aria-colspan={2}
        className={styles.gapAction}
      >
        <button
          type="button"
          className="text-button"
          aria-label={t('missedWeekAddLabel')
            .replace('{start}', formatDisplayDate(gap.start))
            .replace('{end}', formatDisplayDate(gap.end))}
          onClick={(event) => onAdd(gap.weeks, event.currentTarget)}
        >
          {t('missedWeekAdd')}
        </button>
      </div>
    </div>
    // biome-ignore-end lint/a11y/useFocusableInteractive: See the missing weeks row above.
    // biome-ignore-end lint/a11y/useSemanticElements: See the missing weeks row above.
  );
}

function HistoryRow({
  row,
  counts,
  salinityFormat,
  t,
  onSelectBox,
  onCorrect,
  onRemove,
  repair,
  onRepair,
}: {
  row: BoxDetailsRow;
  counts: string[];
  salinityFormat: Intl.NumberFormat;
  t: Translator;
  onSelectBox: OpenBox;
  onCorrect?: CorrectMovement;
  onRemove?: RemoveMovement;
  repair?: InactiveStatusRepairEvent;
  onRepair?: RepairStatus;
}) {
  const trigger = useRef<HTMLButtonElement>(null);
  const note = row.note.trim();

  const record = row.kind === 'record' ? row.record : null;
  const actions: RowActionMenuItem<'correct' | 'remove' | 'repair'>[] = [
    ...(row.kind === 'move' && row.correctionId != null && onCorrect
      ? [{ action: 'correct' as const, label: t('boxDetailsCorrectMove') }]
      : []),
    ...(row.kind === 'move' && row.removalId != null && onRemove
      ? [
          {
            action: 'remove' as const,
            label: t('movementRemovalAction'),
            danger: true,
          },
        ]
      : []),
    ...(repair && onRepair
      ? [{ action: 'repair' as const, label: t('boxLifecycleRepairAction') }]
      : []),
  ];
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
      {!record ? (
        <span className={styles.phoneEvent} aria-hidden="true">
          <span className={styles.record}>
            {row.kind === 'move'
              ? isLifecycleTitle(row)
                ? row.eventLabel
                : t('movementEvent')
              : row.kind === 'subculture'
                ? t('subcultureEvent')
                : null}
          </span>
        </span>
      ) : null}
      {record ? (
        <>
          <div role="cell" className={styles.event}>
            <span className={styles.record}>{t('auditObjectMeasurement')}</span>
          </div>
          {[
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
          ))}
        </>
      ) : (
        <div
          role="cell"
          aria-colspan={4}
          aria-label={
            row.kind === 'move'
              ? movementAccessibleLabel(row, t)
              : row.kind === 'subculture'
                ? subcultureAccessibleLabel(row, t)
                : ''
          }
          className={styles.summary}
        >
          {row.kind === 'move' ? (
            <MovementSummary row={row} t={t} />
          ) : row.kind === 'subculture' ? (
            <SubcultureSummary row={row} t={t} onSelectBox={onSelectBox} />
          ) : null}
        </div>
      )}
      <div role="cell" aria-colindex={6} className={styles.author}>
        {row.author || missing}
      </div>
      <div role="cell" aria-colindex={7} className={styles.actions}>
        <span className={styles.actionSlot}>
          {note ? (
            <TextPopover
              label={t('observation')}
              closeLabel={t('close')}
              text={note}
              icon={<MessageSquareText size={16} aria-hidden="true" />}
            />
          ) : null}
        </span>
        <span className={styles.actionSlot}>
          {actions.length ? (
            <RowActionMenu
              compact
              ariaLabel={t('boxHeaderMoreActions')}
              actions={actions}
              triggerRef={trigger}
              onAction={(action) => {
                if (!trigger.current) return;
                if (action === 'repair' && repair && onRepair)
                  onRepair(repair, trigger.current);
                else if (
                  action === 'remove' &&
                  onRemove &&
                  row.kind === 'move' &&
                  row.removalId != null
                )
                  onRemove(row.removalId, trigger.current);
                else if (
                  action === 'correct' &&
                  onCorrect &&
                  row.kind === 'move' &&
                  row.correctionId != null
                )
                  onCorrect(row.correctionId, trigger.current);
              }}
            />
          ) : null}
        </span>
      </div>
    </div>
    // biome-ignore-end lint/a11y/useFocusableInteractive: See the history row above.
    // biome-ignore-end lint/a11y/useSemanticElements: See the history row above.
  );
}

/** Lifecycle rows name their event instead of the generic movement word. */
function isLifecycleTitle(row: Extract<BoxDetailsRow, { kind: 'move' }>) {
  return (
    row.eventKind === 'deactivation' ||
    row.eventKind === 'reactivation' ||
    (row.eventKind === 'qualification' && row.repairAuditId != null)
  );
}

function movementAccessibleLabel(
  row: Extract<BoxDetailsRow, { kind: 'move' }>,
  t: Translator,
) {
  const eventWord = t('movementEvent');
  const lifecycle = isLifecycleTitle(row);
  const title = lifecycle ? row.eventLabel : eventWord;
  const specific =
    !lifecycle && row.eventLabel !== eventWord ? `${row.eventLabel} ` : '';
  let summary: string;

  if (row.observationAnchor) {
    summary = `${title} ${specific}${row.to ?? missing}`;
  } else if (row.eventKind === 'deactivation') {
    summary = `${title} ${specific}${
      row.from ? t('historyLocationExit').replace('{zone}', row.from) : missing
    }`;
  } else if (row.eventKind === 'reactivation') {
    summary = `${title} ${specific}${
      row.to ? t('historyLocationEntry').replace('{zone}', row.to) : missing
    }`;
  } else if (row.from) {
    summary = `${title} ${specific}${row.from} → ${row.to ?? missing}`;
  } else if (row.to) {
    const key =
      row.eventKind === 'initial_location'
        ? 'boxDetailsPlacedIn'
        : 'boxDetailsMovedTo';
    summary = `${title} ${specific}${t(key).replace('{destination}', row.to)}`;
  } else {
    summary = `${title} ${specific}${missing}`;
  }

  return row.context ? `${summary} ${row.context}` : summary;
}

function subcultureAccessibleLabel(
  row: Extract<BoxDetailsRow, { kind: 'subculture' }>,
  t: Translator,
) {
  const eventName = t('subcultureEvent');
  if (!row.targets.length) return `${eventName} ${missing}`;

  const template = t(
    row.direction === 'incoming'
      ? 'boxDetailsSubcultureFromDetails'
      : 'boxDetailsSubcultureTo',
  );
  const details = row.targets.map(({ code, count }) =>
    template
      .replace('{count}', String(count ?? missing))
      .replace('{box}', code),
  );

  return `${eventName} ${details.join(' ')}`;
}

function MovementSummary({
  row,
  t,
}: {
  row: Extract<BoxDetailsRow, { kind: 'move' }>;
  t: Translator;
}) {
  const eventWord = t('movementEvent');
  const lifecycle = isLifecycleTitle(row);
  const title = lifecycle ? row.eventLabel : eventWord;
  const specificLabel =
    !lifecycle && row.eventLabel !== eventWord ? row.eventLabel : null;
  let details: ReactNode;

  if (row.observationAnchor) {
    details = row.to ?? missing;
  } else if (row.eventKind === 'deactivation') {
    details = row.from
      ? t('historyLocationExit').replace('{zone}', row.from)
      : missing;
  } else if (row.eventKind === 'reactivation') {
    details = row.to
      ? t('historyLocationEntry').replace('{zone}', row.to)
      : missing;
  } else if (row.from) {
    details = (
      <>
        {row.from} → {row.to ? <strong>{row.to}</strong> : missing}
      </>
    );
  } else if (row.to) {
    const key =
      row.eventKind === 'initial_location'
        ? 'boxDetailsPlacedIn'
        : 'boxDetailsMovedTo';
    const [prefix = '', suffix = ''] = t(key).split('{destination}');
    details = (
      <>
        {prefix}
        <strong>{row.to}</strong>
        {suffix}
      </>
    );
  } else {
    details = missing;
  }

  return (
    <>
      <strong className={styles.summaryEvent}>{title}</strong>
      <span className={styles.summaryDetails}>
        {specificLabel ? `${specificLabel} ` : null}
        {details}
      </span>
      {row.context ? (
        <small className={styles.context}>{row.context}</small>
      ) : null}
    </>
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
  const detailsTemplate = t(
    row.direction === 'incoming'
      ? 'boxDetailsSubcultureFromDetails'
      : 'boxDetailsSubcultureTo',
  );
  const eventName = t('subcultureEvent');

  if (!row.targets.length)
    return (
      <>
        <strong className={styles.summaryEvent}>{eventName}</strong>
        <span className={styles.summaryDetails}>{missing}</span>
      </>
    );

  return (
    <>
      <strong className={styles.summaryEvent}>{eventName}</strong>
      <span className={styles.summaryDetails}>
        {row.targets.map(({ id, code, count }, index) => {
          const [before, after = ''] = detailsTemplate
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
            <span key={id}>
              {index > 0 ? <br /> : null}
              {before}
              <a href={`/boxes/${encodeURIComponent(code)}`} onClick={open}>
                {code}
              </a>
              {after}
            </span>
          );
        })}
      </span>
    </>
  );
}

function displayCount(value: number | null, estimated: boolean | null) {
  return value == null ? missing : `${value}${estimated === true ? '*' : ''}`;
}
