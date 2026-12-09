import {
  lazy,
  Suspense,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type RefObject,
} from 'react';

import type {
  BiologicalMeasurement,
  BoxLocation,
  BoxLineage,
  BoxMovement,
  BoxTemperaturePoint,
  LineageGraph,
} from '../types';
import { createTranslator, type Language } from '../i18n';
import { formatReadableUserIdentity } from '../utils/userIdentity';
import {
  getBiologicalTimelineLabels,
  type BiologicalTimelineEntry,
} from '../utils/biologicalTimeline';
import { formatDisplayDate, formatDisplayDateTime } from '../utils/dateFormat';
import PolypbaseIcon from './PolypbaseIcon';
import BoxTrackingChart, { buildLifecycleEvents } from './BoxTrackingChart';
import ModalPortal from './ModalPortal';
import { useBoxHistory } from '../hooks/useBoxHistory';
import {
  type StartingLocation,
  historyKindLabel,
  historyLocationLabel,
  historyWeekLabel,
  historyTimelineEntries,
  establishedHistoryWeek,
  historyReconstructionNote,
  isUnconfirmedHistoryTransition,
  potentialTransitionNote,
  potentialTransitionOriginWeek,
  historicalTransitionOf,
  historicalTransitionInterval,
  type HistoricalTransition,
  type HistoryAssessment,
  type HistoryCandidate,
  type HistoryEvent,
} from '../utils/boxHistory';
import BoxHistoryStatus from './BoxHistoryStatus';

const InteractiveLineageGraph = lazy(() => import('./InteractiveLineageGraph'));

export type BoxInsightTab = 'measurements' | 'movements' | 'lineage';

type BoxInsightsLabels = {
  chartEmpty: string;
  chartTitle: string;
  children: string;
  close: string;
  ephyraeFull: string;
  events: string;
  historyButton: string;
  historyAllYears: string;
  historyVisibleCount: (visible: number, total: number) => string;
  historyYearFilter: string;
  historyEnteredBy: string;
  historyHideComment: string;
  recordObservation: string;
  historyReadComment: string;
  historyShowMore: string;
  historyDate: string;
  lineageEmptyGraph: string;
  lineageLoading: string;
  retryLineage: string;
  lineageTab: string;
  measurementHistory: string;
  measurementsTab: string;
  missingReading: string;
  missingReadingRange: string;
  movementEvent: string;
  movementHistoryTitle: string;
  movementsTab: string;
  movedTo: string;
  noComment: string;
  noMeasurementHistory: string;
  noMovementHistory: string;
  oneMonth: string;
  oneYear: string;
  parents: string;
  polyps: string;
  salinityFull: string;
  sixMonths: string;
  subcultureEvent: string;
  temperature: string;
  temperatureNoData: string;
  threeMonths: string;
};

export default function BoxInsights({
  boxId,
  activeTab,
  biologicalTimeline,
  graph,
  graphError,
  isGraphLoading,
  labels,
  language,
  lineage,
  measurements,
  movements,
  temperatures,
  historicalTemperatureRefreshKey,
  locations,
  correctableMovementIds,
  correctMovementLabel,
  onCorrectMovement,
  onLoadLineageGraph,
  onOpenHistory,
  onSelectBox,
  onSelectTab,
}: {
  boxId?: number;
  activeTab: BoxInsightTab;
  biologicalTimeline?: readonly BiologicalTimelineEntry[];
  graph: LineageGraph | null;
  graphError: string | null;
  isGraphLoading: boolean;
  labels: BoxInsightsLabels;
  language: Language;
  lineage: BoxLineage;
  measurements: BiologicalMeasurement[];
  movements: BoxMovement[];
  temperatures?: BoxTemperaturePoint[];
  historicalTemperatureRefreshKey?: unknown;
  locations: BoxLocation[];
  correctableMovementIds?: readonly number[];
  correctMovementLabel?: string;
  onCorrectMovement?: (
    movementId: number,
    returnFocus: HTMLButtonElement,
  ) => void;
  onLoadLineageGraph: () => void;
  onOpenHistory: () => void;
  onSelectBox: (boxId: number, globalCode: string) => void;
  onSelectTab: (tab: BoxInsightTab) => void;
}) {
  const history = useBoxHistory(
    boxId,
    historicalTemperatureRefreshKey ?? movements,
  );
  const tabs: Array<{ id: BoxInsightTab; label: string }> = [
    { id: 'measurements', label: labels.measurementsTab },
    { id: 'movements', label: labels.movementsTab },
    { id: 'lineage', label: labels.lineageTab },
  ];

  const lifecycleEvents = useMemo(
    () => buildLifecycleEvents(lineage, movements, labels),
    [lineage, movements, labels],
  );
  const insightPanelRef = useRef<HTMLDivElement>(null);
  const [reservedPanelHeight, setReservedPanelHeight] = useState(0);
  const insightPanelStyle = reservedPanelHeight
    ? { minHeight: reservedPanelHeight }
    : undefined;

  function selectTab(tab: BoxInsightTab) {
    // All tabs share the analytical height, but long histories must not inflate the charts.
    if (activeTab !== 'movements') {
      const currentHeight =
        insightPanelRef.current?.getBoundingClientRect().height ?? 0;
      setReservedPanelHeight((height) =>
        Math.max(height, Math.ceil(currentHeight)),
      );
    }
    onSelectTab(tab);
  }

  return (
    <div className="box-insights">
      <div
        className="insight-tabs"
        role="tablist"
        aria-label={labels.chartTitle}
      >
        {tabs.map((tab) => (
          <button
            key={tab.id}
            className={activeTab === tab.id ? 'is-active' : ''}
            role="tab"
            type="button"
            aria-selected={activeTab === tab.id}
            onClick={() => selectTab(tab.id)}
          >
            {tab.label}
          </button>
        ))}
      </div>

      {activeTab === 'measurements' ? (
        <div
          ref={insightPanelRef}
          className="insight-panel"
          style={insightPanelStyle}
        >
          <BoxTrackingChart
            boxId={boxId}
            history={history}
            biologicalTimeline={biologicalTimeline}
            events={lifecycleEvents}
            labels={labels}
            language={language}
            locations={locations}
            measurements={measurements}
            temperatures={temperatures}
            historicalTemperatureRefreshKey={historicalTemperatureRefreshKey}
            onOpenHistory={onOpenHistory}
          />
        </div>
      ) : null}

      {activeTab === 'movements' ? (
        <div
          className="insight-panel insight-panel--movements"
          style={insightPanelStyle}
        >
          <div className="insight-heading">
            <h2>{labels.movementHistoryTitle}</h2>
          </div>
          <BoxHistoryStatus history={history} language={language} />
          <MovementTimeline
            events={history.events}
            candidates={history.candidates}
            assessments={history.assessments}
            historicalTransitions={history.historicalTransitions}
            locations={locations}
            startingLocation={history.startingLocation}
            loading={history.loading || history.failed}
            labels={labels}
            language={language}
            correctableMovementIds={correctableMovementIds}
            correctMovementLabel={correctMovementLabel}
            onCorrectMovement={onCorrectMovement}
          />
        </div>
      ) : null}

      {activeTab === 'lineage' ? (
        <div
          ref={insightPanelRef}
          className="insight-panel"
          style={insightPanelStyle}
        >
          <div className="insight-heading">
            <h2>{labels.lineageTab}</h2>
          </div>
          {isGraphLoading ? (
            <p className="lineage-inline-status">{labels.lineageLoading}</p>
          ) : null}
          {graphError ? (
            <div className="lineage-inline-status is-error">
              <p>{graphError}</p>
              <button type="button" onClick={onLoadLineageGraph}>
                {labels.retryLineage}
              </button>
            </div>
          ) : null}
          {graph ? (
            <Suspense
              fallback={
                <p className="lineage-inline-status">{labels.lineageLoading}</p>
              }
            >
              <InteractiveLineageGraph
                graph={graph}
                language={language}
                onSelectBox={onSelectBox}
              />
            </Suspense>
          ) : null}
          {!graph && !isGraphLoading && !graphError ? (
            <div className="lineage-preview">
              <Metric
                label={labels.parents}
                value={String(lineage.parents.length)}
              />
              <Metric
                label={labels.children}
                value={String(lineage.children.length)}
              />
              <p>{labels.lineageEmptyGraph}</p>
            </div>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}

function MovementTimeline({
  labels,
  events,
  candidates = [],
  assessments = [],
  historicalTransitions = [],
  locations,
  startingLocation,
  loading,
  language,
  correctableMovementIds,
  correctMovementLabel,
  onCorrectMovement,
}: {
  labels: BoxInsightsLabels;
  events: HistoryEvent[];
  candidates?: HistoryCandidate[];
  assessments?: HistoryAssessment[];
  historicalTransitions?: HistoricalTransition[];
  locations: BoxLocation[];
  startingLocation?: StartingLocation | null;
  loading: boolean;
  language: Language;
  correctableMovementIds?: readonly number[];
  correctMovementLabel?: string;
  onCorrectMovement?: (
    movementId: number,
    returnFocus: HTMLButtonElement,
  ) => void;
}) {
  const t = createTranslator(language);
  // The server establishes an observation anchor, not a physical placement date.
  const initial = startingLocation;
  const initialAssignments =
    initial?.represented_movement_id == null
      ? []
      : events.filter(
          (event) =>
            event.kind === 'initial_location' &&
            event.provenance === 'box_movement' &&
            event.recorded_movement_id === initial.represented_movement_id,
        );
  const initialAssignment =
    initialAssignments.length === 1 ? initialAssignments[0] : null;
  const sortedMovements = historyTimelineEntries(
    events,
    candidates,
    locations,
    assessments,
    historicalTransitions,
  )
    .filter(
      (event) =>
        !(
          event.provenance === 'lifecycle_audit' &&
          event.temporal_precision === 'unresolved' &&
          (['qualification', 'reactivation'].includes(event.kind) ||
            (event.kind === 'deactivation' && !event.from_thermal_zone))
        ),
    )
    .filter((event) => event.id !== initialAssignment?.id);

  if (!sortedMovements.length && !initial) {
    return loading ? null : (
      <p className="muted compact-text movement-empty">
        {labels.noMovementHistory}
      </p>
    );
  }

  return (
    // biome-ignore lint/a11y/noRedundantRoles: The explicit role keeps the timeline announced as a list in older screen readers.
    <ol className="movement-timeline" role="list">
      {sortedMovements.map((movement) => {
        const transition = historicalTransitionOf(movement);
        // The note below already states these weeks: no competing "date unknown" label.
        const noteStatesWeeks =
          isUnconfirmedHistoryTransition(movement) &&
          potentialTransitionOriginWeek(movement, locations) !== null;
        return (
          <li key={movement.id}>
            {movement.temporal_precision === 'exact' && movement.occurred_at ? (
              <time dateTime={movement.occurred_at}>
                {formatDisplayDateTime(movement.occurred_at)}
              </time>
            ) : // The observation weeks are the only known time of a reconstructed movement.
            transition ? (
              <span className="movement-interval">
                {historicalTransitionInterval(transition, t)}
              </span>
            ) : (
              <span>
                {noteStatesWeeks
                  ? null
                  : (
                        movement.kind === 'historical_reconstruction'
                          ? establishedHistoryWeek(movement)
                          : movement.temporal_precision === 'iso_week'
                      )
                    ? historyWeekLabel(movement, t)
                    : t('historyUnresolved')}
              </span>
            )}
            <div className="movement-detail">
              {transition ? (
                <span className="movement-event">
                  {t('historyHistoricalMovement')}
                </span>
              ) : !['qualification', 'location_evidence'].includes(
                  movement.kind,
                ) ||
                ['transition_candidate', 'transition_assessment'].includes(
                  movement.provenance,
                ) ? (
                <span className="movement-event">
                  {isUnconfirmedHistoryTransition(movement)
                    ? t('historyPotentialMovement')
                    : movement.provenance === 'transition_candidate'
                      ? t('historyCandidate')
                      : movement.provenance === 'transition_assessment'
                        ? t('historyAssessment')
                        : historyKindLabel(movement, t)}
                </span>
              ) : null}
              <strong className="movement-locations">
                {['deactivation', 'reactivation'].includes(movement.kind) ? (
                  <span>{historyLocationLabel(movement, t)}</span>
                ) : transition &&
                  !(movement.from_thermal_zone && movement.to_thermal_zone) ? (
                  <>
                    <span>{transition.from_environment_c} °C</span>{' '}
                    <span className="movement-arrow">→</span>{' '}
                    <span>{transition.to_environment_c} °C</span>
                  </>
                ) : movement.from_thermal_zone ? (
                  <>
                    <span>{movement.from_thermal_zone.name}</span>{' '}
                    <span className="movement-arrow">→</span>{' '}
                    <span>
                      {movement.to_thermal_zone?.name ??
                        t('historyNoDestination')}
                    </span>
                  </>
                ) : (
                  <>
                    <span className="movement-destination-label">
                      {labels.movedTo}
                    </span>{' '}
                    <span>
                      {movement.to_thermal_zone?.name ??
                        t('historyNoDestination')}
                    </span>
                  </>
                )}
              </strong>
              {transition || isUnconfirmedHistoryTransition(movement) ? null : [
                  'deactivation',
                  'reactivation',
                ].includes(movement.kind) &&
                !formatReadableUserIdentity(movement.actor) ? null : (
                <small>
                  {formatReadableUserIdentity(movement.actor) ||
                    t('historyActorUnknown')}
                </small>
              )}
              {transition ? null : movement.kind ===
                'historical_reconstruction' ? (
                <small>
                  <em>{historyReconstructionNote(movement, language, t)}</em>
                </small>
              ) : isUnconfirmedHistoryTransition(movement) ? (
                <small>
                  <em>{potentialTransitionNote(movement, locations, t)}</em>
                </small>
              ) : movement.temporal_precision === 'iso_week' ? (
                <small>{t('historyWeekOnly')}</small>
              ) : null}
              {movement.notes ? <p>{movement.notes}</p> : null}
              {onCorrectMovement &&
              movement.can_correct &&
              movement.recorded_movement_id != null &&
              correctableMovementIds?.includes(
                movement.recorded_movement_id,
              ) ? (
                <button
                  type="button"
                  className="secondary-button movement-correct-button"
                  onClick={(event) => {
                    const movementId = movement.recorded_movement_id;
                    if (movementId)
                      onCorrectMovement(movementId, event.currentTarget);
                  }}
                >
                  {correctMovementLabel}
                </button>
              ) : null}
            </div>
          </li>
        );
      })}
      {initial ? (
        <li>
          {initial.observed_on !== null ? (
            <time dateTime={initial.observed_on}>
              {formatDisplayDate(initial.observed_on)}
            </time>
          ) : (
            <span className="movement-interval">
              {historyWeekLabel(initial, t)}
            </span>
          )}
          <div className="movement-detail">
            <span className="movement-event">
              {t('historyStartingLocation')}
            </span>
            <strong className="movement-locations">
              <span>{initial.thermal_zone.name}</span>
            </strong>
            {initialAssignment?.notes ? <p>{initialAssignment.notes}</p> : null}
            {onCorrectMovement &&
            initialAssignment?.can_correct &&
            initialAssignment.recorded_movement_id != null &&
            correctableMovementIds?.includes(
              initialAssignment.recorded_movement_id,
            ) ? (
              <button
                type="button"
                className="secondary-button movement-correct-button"
                onClick={(event) => {
                  const movementId = initialAssignment.recorded_movement_id;
                  if (movementId)
                    onCorrectMovement(movementId, event.currentTarget);
                }}
              >
                {correctMovementLabel}
              </button>
            ) : null}
          </div>
        </li>
      ) : null}
    </ol>
  );
}

export function MeasurementHistoryModal({
  biologicalTimeline,
  boxCode,
  labels,
  language = 'fr',
  measurements,
  onClose,
}: {
  biologicalTimeline?: readonly BiologicalTimelineEntry[];
  boxCode: string;
  labels: BoxInsightsLabels;
  language?: Language;
  measurements: BiologicalMeasurement[];
  onClose: () => void;
}) {
  const dialogRef = useRef<HTMLElement>(null);
  const titleRef = useRef<HTMLHeadingElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const titleId = useId();
  const [selectedYear, setSelectedYear] = useState('all');
  const [visibleCount, setVisibleCount] = useState(24);
  const [expandedNotes, setExpandedNotes] = useState<Set<string>>(
    () => new Set(),
  );

  const sortedEntries = useMemo(
    () => buildHistoryEntries(measurements, biologicalTimeline),
    [measurements, biologicalTimeline],
  );
  const availableYears = useMemo(
    () =>
      Array.from(
        new Set<string>(
          sortedEntries.map((entry) => entry.effective_date.slice(0, 4)),
        ),
      )
        .filter(Boolean)
        .sort((left, right) => right.localeCompare(left)),
    [sortedEntries],
  );
  const filteredEntries = useMemo(
    () =>
      selectedYear === 'all'
        ? sortedEntries
        : sortedEntries.filter((entry) =>
            entry.effective_date.startsWith(selectedYear),
          ),
    [selectedYear, sortedEntries],
  );
  const visibleEntries = filteredEntries.slice(0, visibleCount);
  const remainingCount = Math.max(
    0,
    filteredEntries.length - visibleEntries.length,
  );

  useLayoutEffect(() => {
    const opener =
      document.activeElement instanceof HTMLElement
        ? document.activeElement
        : null;
    const backdrop = dialogRef.current?.parentElement;
    const background = Array.from(document.body.children).filter(
      (element): element is HTMLElement =>
        element instanceof HTMLElement && element !== backdrop,
    );
    const previousInert = background.map((element) => element.inert);
    background.forEach((element) => {
      element.inert = true;
    });
    titleRef.current?.focus({ preventScroll: true });

    return () => {
      background.forEach((element, index) => {
        element.inert = previousInert[index];
      });
      if (opener?.isConnected) opener.focus({ preventScroll: true });
    };
  }, []);

  useEffect(() => {
    function handleKeyDown(event: KeyboardEvent) {
      if (event.key === 'Escape') {
        event.preventDefault();
        onClose();
        return;
      }
      if (event.key !== 'Tab') return;
      const dialog = dialogRef.current;
      if (!dialog) return;
      const focusable = Array.from(
        dialog.querySelectorAll<HTMLElement>(
          'a[href], button:not(:disabled), input:not(:disabled), select:not(:disabled), textarea:not(:disabled), [tabindex]:not([tabindex="-1"])',
        ),
      ).filter((element) => element.getClientRects().length > 0);
      const first = focusable[0];
      const last = focusable[focusable.length - 1];
      const active = document.activeElement;
      if (!first || !last) {
        event.preventDefault();
        titleRef.current?.focus();
      } else if (
        event.shiftKey &&
        (active === first ||
          active === titleRef.current ||
          !dialog.contains(active))
      ) {
        event.preventDefault();
        last.focus();
      } else if (
        !event.shiftKey &&
        (active === last || !dialog.contains(active))
      ) {
        event.preventDefault();
        first.focus();
      }
    }

    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [onClose]);

  function selectYear(year: string) {
    setSelectedYear(year);
    setVisibleCount(24);
    if (listRef.current) listRef.current.scrollTop = 0;
  }

  function toggleNote(identity: string) {
    setExpandedNotes((current) => {
      const next = new Set(current);
      if (next.has(identity)) next.delete(identity);
      else next.add(identity);
      return next;
    });
  }

  return (
    <ModalPortal>
      {/* biome-ignore lint/a11y/noStaticElementInteractions: The backdrop is an optional pointer shortcut; the close button and Escape provide keyboard dismissal. */}
      <div className="modal-backdrop" role="presentation" onClick={onClose}>
        {/* biome-ignore lint/a11y/useKeyWithClickEvents: The section only stops pointer propagation; the close button and Escape dismiss the dialog. */}
        <section
          ref={dialogRef}
          className="history-modal measurement-history-modal"
          role="dialog"
          aria-modal="true"
          aria-labelledby={titleId}
          onClick={(event) => event.stopPropagation()}
        >
          <header className="measurement-history-heading">
            <div>
              <span className="measurement-history-box-code">{boxCode}</span>
              <h2 id={titleId} ref={titleRef} tabIndex={-1}>
                {labels.measurementHistory}
              </h2>
            </div>
            <button
              className="icon-button"
              type="button"
              aria-label={labels.close}
              onClick={onClose}
            >
              <PolypbaseIcon name="close" size={19} />
            </button>
          </header>

          <div className="measurement-history-toolbar">
            <label>
              <span>{labels.historyYearFilter}</span>
              <select
                value={selectedYear}
                onChange={(event) => selectYear(event.target.value)}
              >
                <option value="all">{labels.historyAllYears}</option>
                {availableYears.map((year) => (
                  <option key={year} value={year}>
                    {year}
                  </option>
                ))}
              </select>
            </label>
            <span role="status">
              {labels.historyVisibleCount(
                visibleEntries.length,
                filteredEntries.length,
              )}
            </span>
          </div>

          <MeasurementHistoryList
            listRef={listRef}
            expandedNotes={expandedNotes}
            labels={labels}
            language={language}
            entries={visibleEntries}
            onToggleNote={toggleNote}
          />

          {remainingCount > 0 ? (
            <footer className="measurement-history-footer">
              <button
                className="secondary-button compact-button"
                type="button"
                onClick={(event) => {
                  // The last batch removes this control; keep focus inside the reading area.
                  if (remainingCount <= 24)
                    listRef.current?.focus({ preventScroll: true });
                  else event.currentTarget.focus({ preventScroll: true });
                  setVisibleCount((current) => current + 24);
                }}
              >
                {labels.historyShowMore} ({Math.min(24, remainingCount)})
              </button>
            </footer>
          ) : null}
        </section>
      </div>
    </ModalPortal>
  );
}

type HistoryEntry = {
  identity: string;
  effective_date: string;
  timestamp: string | null;
  state_sequence?: number | null;
} & (
  | { kind: 'measurement'; measurement: BiologicalMeasurement }
  | {
      kind: 'subculture' | 'subculture_initialization';
      event: BiologicalTimelineEntry;
    }
);

function buildHistoryEntries(
  measurements: BiologicalMeasurement[],
  timeline?: readonly BiologicalTimelineEntry[],
): HistoryEntry[] {
  const entries = new Map<string, HistoryEntry>();
  measurements.forEach((measurement) => {
    const identity = `measurement:${measurement.id}`;
    entries.set(identity, {
      identity,
      kind: 'measurement',
      effective_date: measurement.measured_on,
      timestamp: measurement.created_at,
      measurement,
    });
  });
  timeline?.forEach((entry) => {
    const identity = entry.identity ?? `${entry.kind}:${entry.id}`;
    if (entry.kind === 'measurement') {
      const existing = entries.get(`measurement:${entry.id}`);
      const measurement =
        entry.measurement ??
        (existing?.kind === 'measurement' ? existing.measurement : undefined);
      if (!measurement) return;
      // Keep the original reading payload; operation snapshots never replace its counts.
      entries.delete(`measurement:${entry.id}`);
      entries.set(identity, {
        identity,
        kind: entry.kind,
        measurement,
        effective_date: measurement.measured_on,
        timestamp: measurement.created_at,
        state_sequence: entry.state_sequence,
      });
    } else {
      entries.set(identity, {
        identity,
        kind: entry.kind,
        event: entry,
        effective_date: entry.effective_date,
        timestamp: entry.timestamp ?? null,
        state_sequence: entry.state_sequence,
      });
    }
  });
  return [...entries.values()].sort(
    (left, right) =>
      right.effective_date.localeCompare(left.effective_date) ||
      (right.state_sequence ?? 0) - (left.state_sequence ?? 0) ||
      (right.timestamp ?? '').localeCompare(left.timestamp ?? ''),
  );
}

function MeasurementHistoryList({
  listRef,
  expandedNotes,
  labels,
  language,
  entries,
  onToggleNote,
}: {
  listRef: RefObject<HTMLDivElement>;
  expandedNotes: Set<string>;
  labels: BoxInsightsLabels;
  language: Language;
  entries: HistoryEntry[];
  onToggleNote: (identity: string) => void;
}) {
  const t = createTranslator(language);
  const timelineLabels = getBiologicalTimelineLabels(t);
  return (
    // biome-ignore-start lint/a11y/useSemanticElements: The history grid is a CSS grid, so its cells carry explicit roles.
    // biome-ignore-start lint/a11y/useFocusableInteractive: Keyboard users reach these rows through the focusable table container.
    // biome-ignore-start lint/a11y/noNoninteractiveTabindex: The table container is focusable for keyboard scrolling.
    // biome-ignore-start lint/a11y/noNoninteractiveElementToInteractiveRole: The row role is announced on the grid article.
    <div
      ref={listRef}
      className="measurement-history-table"
      role="table"
      tabIndex={0}
      aria-label={labels.measurementHistory}
    >
      <div className="measurement-history-columns" role="row">
        <span role="columnheader">{labels.historyDate}</span>
        <span role="columnheader">{labels.polyps}</span>
        <span role="columnheader">{labels.ephyraeFull}</span>
        <span role="columnheader">PSU</span>
        <span role="columnheader">{labels.historyEnteredBy}</span>
        <span role="columnheader">{labels.recordObservation}</span>
      </div>

      {!entries.length ? (
        <div className="measurement-history-empty">
          {labels.noMeasurementHistory}
        </div>
      ) : null}

      {entries.map((entry) => {
        const measurement =
          entry.kind === 'measurement' ? entry.measurement : null;
        const event = entry.kind === 'measurement' ? null : entry.event;
        const note = (measurement?.notes ?? event?.notes)?.trim() ?? '';
        const isLongNote = note.length > 140;
        const isExpanded = expandedNotes.has(entry.identity);
        // Ordinary records carry no type badge; only non-record events (for
        // example a subculture) are labelled.
        const typeLabel = event
          ? entry.kind === 'subculture_initialization'
            ? `${timelineLabels.subcultureEvent} — ${t('auditMetaInitialPolypCounts')}`
            : timelineLabels.subcultureEvent
          : null;
        const allocations = [...(event?.allocations ?? [])].sort(
          (left, right) => left.position - right.position,
        );

        return (
          <article
            key={entry.identity}
            className={`measurement-history-entry${event ? ' measurement-history-entry--operation' : ''}`}
            role="row"
            data-entry-kind={entry.kind}
          >
            <div className="measurement-history-date" role="cell">
              <small aria-hidden="true">{labels.historyDate}</small>
              <time dateTime={entry.effective_date}>
                {formatDisplayDate(entry.effective_date)}
              </time>
              {typeLabel ? (
                <span className="measurement-history-type">{typeLabel}</span>
              ) : null}
              {event && entry.timestamp ? (
                <time
                  className="measurement-history-timestamp"
                  dateTime={entry.timestamp}
                >
                  {formatDisplayDateTime(entry.timestamp)}
                </time>
              ) : null}
            </div>
            <div className="measurement-history-value" role="cell">
              <small aria-hidden="true">{labels.polyps}</small>
              <strong>
                {measurement
                  ? measurement.polyp_count
                  : (event?.polyp_count_after ?? '—')}
              </strong>
            </div>
            <div className="measurement-history-value" role="cell">
              <small aria-hidden="true">{labels.ephyraeFull}</small>
              <strong>{measurement ? measurement.ephyrae_count : '—'}</strong>
            </div>
            <div className="measurement-history-value" role="cell">
              <small aria-hidden="true">PSU</small>
              <strong
                className={
                  measurement?.salinity_psu == null ? 'is-missing' : ''
                }
              >
                {measurement?.salinity_psu == null
                  ? '—'
                  : formatDecimal(measurement.salinity_psu)}
              </strong>
            </div>
            <div className="measurement-history-user" role="cell">
              <small aria-hidden="true">{labels.historyEnteredBy}</small>
              <span>
                {formatReadableUserIdentity(
                  measurement
                    ? measurement.user_identity
                    : event?.user_identity,
                ) || t('historicalUser')}
              </span>
            </div>
            <div className="measurement-history-note" role="cell">
              <small aria-hidden="true">{labels.recordObservation}</small>
              {event ? (
                <dl className="measurement-history-operation-details">
                  {entry.kind === 'subculture' ? (
                    <div>
                      <dt>{timelineLabels.parentBox}</dt>
                      <dd>
                        {t('auditMetaBefore')}:{' '}
                        {event.polyp_count_before ?? '—'}
                        {' → '}
                        {t('auditMetaAfter')}: {event.polyp_count_after ?? '—'}
                      </dd>
                    </div>
                  ) : event.parent ? (
                    <div>
                      <dt>{timelineLabels.parentBox}</dt>
                      <dd>{event.parent.global_code}</dd>
                    </div>
                  ) : null}
                  <div>
                    <dt>{timelineLabels.allocatedPolyps}</dt>
                    <dd>{event.allocated_polyps ?? '—'}</dd>
                  </div>
                  {allocations.length || event.children?.length ? (
                    <div>
                      <dt>{timelineLabels.childBoxes}</dt>
                      <dd>
                        <ul>
                          {allocations.length
                            ? allocations.map((allocation) => (
                                <li key={allocation.child_box_id}>
                                  {allocation.child_global_code}:{' '}
                                  {allocation.allocated_polyps ??
                                    t('subcultureUnknown')}
                                </li>
                              ))
                            : event.children?.map((child) => (
                                <li key={child.id}>{child.global_code}</li>
                              ))}
                        </ul>
                      </dd>
                    </div>
                  ) : null}
                </dl>
              ) : null}
              <p className={isLongNote && !isExpanded ? 'is-collapsed' : ''}>
                {note || '—'}
              </p>
              {isLongNote ? (
                <button
                  type="button"
                  aria-expanded={isExpanded}
                  onClick={() => onToggleNote(entry.identity)}
                >
                  {isExpanded
                    ? labels.historyHideComment
                    : labels.historyReadComment}
                </button>
              ) : null}
            </div>
          </article>
        );
      })}
    </div>
    // biome-ignore-end lint/a11y/useSemanticElements: The history grid is a CSS grid, so its cells carry explicit roles.
    // biome-ignore-end lint/a11y/useFocusableInteractive: Keyboard users reach these rows through the focusable table container.
    // biome-ignore-end lint/a11y/noNoninteractiveTabindex: The table container is focusable for keyboard scrolling.
    // biome-ignore-end lint/a11y/noNoninteractiveElementToInteractiveRole: The row role is announced on the grid article.
  );
}

function Metric({ label, value }: { label: string; value: string }) {
  return (
    <span className="metric">
      <small>{label}</small>
      <strong>{value}</strong>
    </span>
  );
}

function formatDecimal(value: string | number) {
  const numeric = typeof value === 'number' ? value : Number.parseFloat(value);
  if (!Number.isFinite(numeric)) return String(value);
  return Number.isInteger(numeric) ? String(numeric) : numeric.toFixed(1);
}
