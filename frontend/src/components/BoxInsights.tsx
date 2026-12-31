import historyStyles from './BoxHistoryStatus.module.css';
import styles from './BoxInsights.module.css';
import {
  lazy,
  Suspense,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent,
} from 'react';

import type {
  BiologicalMeasurement,
  BoxLocation,
  BoxLineage,
  BoxMovement,
  BoxTemperaturePoint,
  IncomingSubculture,
  LineageGraph,
} from '../types';
import { createTranslator, type Language, type Translator } from '../i18n';
import type { BiologicalTimelineEntry } from '../utils/biologicalTimeline';
import type { InactiveStatusRepairEvent } from '../utils/inactiveStatusRepair';

import type { getBoxInsightsLabels } from '../utils/presentationLabels';
import { useBoxHistory } from '../hooks/useBoxHistory';
import type { BoxModificationsState } from '../hooks/useBoxModifications';
import navStyles from './AdminSectionNav.module.css';
import BoxDetailsHistory, { type MissedEntryKind } from './BoxDetailsHistory';
import type { MissingWeek } from '../utils/missedEntries';
import BoxModificationsPanel from './BoxModificationsPanel';
import BoxTrackingChart, { buildLifecycleEvents } from './BoxTrackingChart';
import PolypbaseIcon from './PolypbaseIcon';
import { RowActionMenu } from './RowActionMenu';

const FamilyTimeline = lazy(() => import('./FamilyTimeline'));
const baseTabOrder = ['chart', 'details', 'lineage'] as const;
const fullTabOrder = [...baseTabOrder, 'modifications'] as const;
export type BoxInsightTab = (typeof fullTabOrder)[number];

export default function BoxInsights({
  boxId,
  activeTab,
  biologicalTimeline,
  incomingSubcultures,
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
  modifications,
  showModificationsTab = false,
  onCorrectMovement,
  onRemoveMovement,
  inactiveStatusRepairs,
  onRepairInactiveStatus,
  missedWeeks,
  onAddMissedRecord,
  missedEntryKinds,
  onAddMissedEntry,
  onLoadLineageGraph,
  onOpenZone,
  onSelectBox,
  onSelectTab,
  t,
}: {
  boxId?: number;
  activeTab: BoxInsightTab;
  biologicalTimeline?: readonly BiologicalTimelineEntry[];
  incomingSubcultures?: readonly IncomingSubculture[];
  graph: LineageGraph | null;
  graphError: string | null;
  isGraphLoading: boolean;
  labels: ReturnType<typeof getBoxInsightsLabels>;
  language: Language;
  lineage: BoxLineage;
  measurements: BiologicalMeasurement[];
  movements: BoxMovement[];
  temperatures?: BoxTemperaturePoint[];
  historicalTemperatureRefreshKey?: unknown;
  locations: BoxLocation[];
  correctableMovementIds?: readonly number[];
  modifications?: BoxModificationsState;
  showModificationsTab?: boolean;
  onCorrectMovement?: (
    movementId: number,
    returnFocus: HTMLButtonElement,
  ) => void;
  onRemoveMovement?: (
    movementId: number,
    returnFocus: HTMLButtonElement,
  ) => void;
  inactiveStatusRepairs?: readonly InactiveStatusRepairEvent[];
  onRepairInactiveStatus?: (
    event: InactiveStatusRepairEvent,
    returnFocus: HTMLButtonElement,
  ) => void;
  missedWeeks?: readonly MissingWeek[];
  onAddMissedRecord?: (
    weeks: readonly string[],
    returnFocus: HTMLButtonElement,
  ) => void;
  missedEntryKinds?: readonly MissedEntryKind[];
  onAddMissedEntry?: (
    kind: MissedEntryKind,
    returnFocus: HTMLButtonElement,
  ) => void;
  onLoadLineageGraph: () => void;
  onOpenZone?: (zoneId: number) => void;
  onSelectBox: (boxId: number, globalCode: string) => void;
  onSelectTab: (tab: BoxInsightTab) => void;
  t?: Translator;
}) {
  const translator = useMemo(
    () => t ?? createTranslator(language),
    [language, t],
  );
  const history = useBoxHistory(
    boxId,
    historicalTemperatureRefreshKey ?? movements,
  );
  const visibleTabs: readonly BoxInsightTab[] = showModificationsTab
    ? fullTabOrder
    : baseTabOrder;
  const effectiveActiveTab: BoxInsightTab =
    activeTab === 'modifications' && !showModificationsTab
      ? 'chart'
      : activeTab;
  const labelsByTab: Record<BoxInsightTab, string> = {
    chart: labels.chartTab,
    details: labels.detailsTab,
    lineage: labels.lineageTab,
    modifications: translator('auditJournalTitle'),
  };
  // Adding a missed entry belongs to the Details list, so it shows with it.
  const addKinds =
    effectiveActiveTab === 'details' ? (missedEntryKinds ?? []) : [];
  const id = useId();
  const moveFocusToChartRef = useRef(false);
  moveFocusToChartRef.current =
    !showModificationsTab &&
    document.activeElement ===
      document.getElementById(`${id}-modifications-tab`);
  useLayoutEffect(() => {
    if (!showModificationsTab && moveFocusToChartRef.current) {
      document.getElementById(`${id}-chart-tab`)?.focus();
      moveFocusToChartRef.current = false;
    }
  }, [id, showModificationsTab]);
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
    // Long histories and modification lists must not inflate the chart when switching back.
    if (
      effectiveActiveTab !== 'details' &&
      effectiveActiveTab !== 'modifications'
    ) {
      const currentHeight =
        insightPanelRef.current?.getBoundingClientRect().height ?? 0;
      setReservedPanelHeight((height) =>
        Math.max(height, Math.ceil(currentHeight)),
      );
    }
    onSelectTab(tab);
  }

  function navigateTabs(
    event: KeyboardEvent<HTMLButtonElement>,
    index: number,
  ) {
    const next =
      event.key === 'Home'
        ? 0
        : event.key === 'End'
          ? visibleTabs.length - 1
          : event.key === 'ArrowLeft'
            ? (index - 1 + visibleTabs.length) % visibleTabs.length
            : event.key === 'ArrowRight'
              ? (index + 1) % visibleTabs.length
              : null;
    if (next == null) return;
    event.preventDefault();
    const tab = visibleTabs[next];
    selectTab(tab);
    document.getElementById(`${id}-${tab}-tab`)?.focus();
  }

  return (
    <div className={`box-insights ${navStyles.workspace} ${styles.root}`}>
      <div className={styles.tabBar}>
        <div className={styles.tabLine}>
          <div
            className={`${navStyles.links} ${styles.tabs}`}
            role="tablist"
            aria-label={labels.chartTitle}
          >
            {visibleTabs.map((tab, index) => (
              <button
                key={tab}
                id={`${id}-${tab}-tab`}
                className={navStyles.link}
                role="tab"
                type="button"
                aria-controls={`${id}-${tab}-panel`}
                aria-selected={effectiveActiveTab === tab}
                tabIndex={effectiveActiveTab === tab ? 0 : -1}
                onClick={() => selectTab(tab)}
                onKeyDown={(event) => navigateTabs(event, index)}
              >
                {labelsByTab[tab]}
              </button>
            ))}
          </div>
          {addKinds.length && onAddMissedEntry ? (
            <div className={styles.tabAction}>
              <MissedEntryAdd
                kinds={addKinds}
                onAdd={onAddMissedEntry}
                t={translator}
              />
            </div>
          ) : null}
        </div>
      </div>
      {visibleTabs
        .filter((tab) => tab !== effectiveActiveTab)
        .map((tab) => (
          <div
            key={tab}
            id={`${id}-${tab}-panel`}
            role="tabpanel"
            aria-labelledby={`${id}-${tab}-tab`}
            hidden
          />
        ))}

      {effectiveActiveTab === 'chart' ? (
        <div
          id={`${id}-chart-panel`}
          ref={insightPanelRef}
          role="tabpanel"
          aria-labelledby={`${id}-chart-tab`}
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
          />
        </div>
      ) : null}

      {effectiveActiveTab === 'details' ? (
        <div
          id={`${id}-details-panel`}
          role="tabpanel"
          aria-labelledby={`${id}-details-tab`}
        >
          <BoxDetailsHistory
            key={boxId}
            history={history}
            incoming={incomingSubcultures}
            language={language}
            locations={locations}
            measurements={measurements}
            timeline={biologicalTimeline}
            correctableMovementIds={correctableMovementIds}
            onCorrectMovement={onCorrectMovement}
            onRemoveMovement={onRemoveMovement}
            repairs={inactiveStatusRepairs}
            onRepairStatus={onRepairInactiveStatus}
            missedWeeks={missedWeeks}
            onAddMissedRecord={onAddMissedRecord}
            onSelectBox={onSelectBox}
          />
        </div>
      ) : null}

      {effectiveActiveTab === 'lineage' ? (
        <div
          id={`${id}-lineage-panel`}
          ref={insightPanelRef}
          role="tabpanel"
          aria-labelledby={`${id}-lineage-tab`}
          className="insight-panel"
          style={insightPanelStyle}
        >
          <div className="insight-heading">
            <h2>{labels.lineageTab}</h2>
          </div>
          {isGraphLoading ? (
            <p className={historyStyles.status}>{labels.lineageLoading}</p>
          ) : null}
          {graphError ? (
            <div className={`${historyStyles.status} is-error`}>
              <p>{graphError}</p>
              <button type="button" onClick={onLoadLineageGraph}>
                {labels.retryLineage}
              </button>
            </div>
          ) : null}
          {graph ? (
            <Suspense
              fallback={
                <p className={historyStyles.status}>{labels.lineageLoading}</p>
              }
            >
              <FamilyTimeline
                key={graph.root_box_id}
                graph={graph}
                language={language}
                t={translator}
                onSelectBox={onSelectBox}
                onOpenZone={onOpenZone}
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

      {effectiveActiveTab === 'modifications' && modifications ? (
        <div
          id={`${id}-modifications-panel`}
          role="tabpanel"
          aria-labelledby={`${id}-modifications-tab`}
        >
          <BoxModificationsPanel modifications={modifications} t={translator} />
        </div>
      ) : null}
    </div>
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

/**
 * "Ajouter" on the tab line: one possible kind opens its dialog directly and
 * names it; two open a menu. It sits outside the tablist.
 */
function MissedEntryAdd({
  kinds,
  onAdd,
  t,
}: {
  kinds: readonly MissedEntryKind[];
  onAdd: (kind: MissedEntryKind, returnFocus: HTMLButtonElement) => void;
  t: Translator;
}) {
  const triggerRef = useRef<HTMLButtonElement>(null);
  const content = (
    <>
      <PolypbaseIcon name="plus" size={16} />
      {t('missedWeekAdd')}
    </>
  );
  const className = `secondary-button button-icon-label ${styles.addButton}`;
  if (kinds.length === 1) {
    const [kind] = kinds;
    return (
      <button
        type="button"
        className={className}
        aria-label={t(
          kind === 'record' ? 'missedRecordTitle' : 'missedMovementTitle',
        )}
        onClick={(event) => onAdd(kind, event.currentTarget)}
      >
        {content}
      </button>
    );
  }
  return (
    <RowActionMenu
      ariaLabel={t('missedEntryAdd')}
      actions={kinds.map((kind) => ({
        action: kind,
        label: t(kind === 'record' ? 'missedEntryRecord' : 'missedEntryMove'),
      }))}
      trigger={{ className, content }}
      triggerRef={triggerRef}
      onAction={(kind) => {
        if (triggerRef.current) onAdd(kind, triggerRef.current);
      }}
    />
  );
}
