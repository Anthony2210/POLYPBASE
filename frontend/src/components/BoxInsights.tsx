import {
  lazy,
  Suspense,
  useId,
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
import type { Language } from '../i18n';
import type { BiologicalTimelineEntry } from '../utils/biologicalTimeline';

import type { getBoxInsightsLabels } from '../utils/presentationLabels';
import { useBoxHistory } from '../hooks/useBoxHistory';
import navStyles from './AdminSectionNav.module.css';
import BoxDetailsHistory from './BoxDetailsHistory';
import BoxTrackingChart, { buildLifecycleEvents } from './BoxTrackingChart';

const InteractiveLineageGraph = lazy(() => import('./InteractiveLineageGraph'));
const tabOrder = ['chart', 'details', 'lineage'] as const;
export type BoxInsightTab = (typeof tabOrder)[number];

export default function BoxInsights({
  boxId,
  boxCode,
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
  onCorrectMovement,
  onLoadLineageGraph,
  onSelectBox,
  onSelectTab,
}: {
  boxId?: number;
  boxCode: string;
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
  onCorrectMovement?: (
    movementId: number,
    returnFocus: HTMLButtonElement,
  ) => void;
  onLoadLineageGraph: () => void;
  onSelectBox: (boxId: number, globalCode: string) => void;
  onSelectTab: (tab: BoxInsightTab) => void;
}) {
  const history = useBoxHistory(
    boxId,
    historicalTemperatureRefreshKey ?? movements,
  );
  const labelsByTab = {
    chart: labels.chartTab,
    details: labels.detailsTab,
    lineage: labels.lineageTab,
  };
  const id = useId();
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
    // Long histories must not inflate the chart when switching back.
    if (activeTab !== 'details') {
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
          ? tabOrder.length - 1
          : event.key === 'ArrowLeft'
            ? (index - 1 + tabOrder.length) % tabOrder.length
            : event.key === 'ArrowRight'
              ? (index + 1) % tabOrder.length
              : null;
    if (next == null) return;
    event.preventDefault();
    const tab = tabOrder[next];
    selectTab(tab);
    document.getElementById(`${id}-${tab}-tab`)?.focus();
  }

  return (
    <div className={`box-insights ${navStyles.workspace}`}>
      <div
        className={navStyles.links}
        role="tablist"
        aria-label={labels.chartTitle}
      >
        {tabOrder.map((tab, index) => (
          <button
            key={tab}
            id={`${id}-${tab}-tab`}
            className={navStyles.link}
            role="tab"
            type="button"
            aria-controls={`${id}-${tab}-panel`}
            aria-selected={activeTab === tab}
            tabIndex={activeTab === tab ? 0 : -1}
            onClick={() => selectTab(tab)}
            onKeyDown={(event) => navigateTabs(event, index)}
          >
            {labelsByTab[tab]}
          </button>
        ))}
      </div>
      {tabOrder
        .filter((tab) => tab !== activeTab)
        .map((tab) => (
          <div
            key={tab}
            id={`${id}-${tab}-panel`}
            role="tabpanel"
            aria-labelledby={`${id}-${tab}-tab`}
            hidden
          />
        ))}

      {activeTab === 'chart' ? (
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

      {activeTab === 'details' ? (
        <div
          id={`${id}-details-panel`}
          role="tabpanel"
          aria-labelledby={`${id}-details-tab`}
        >
          <BoxDetailsHistory
            key={boxId}
            boxCode={boxCode}
            history={history}
            incoming={incomingSubcultures}
            language={language}
            locations={locations}
            measurements={measurements}
            timeline={biologicalTimeline}
            correctableMovementIds={correctableMovementIds}
            onCorrectMovement={onCorrectMovement}
            onSelectBox={onSelectBox}
          />
        </div>
      ) : null}

      {activeTab === 'lineage' ? (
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

function Metric({ label, value }: { label: string; value: string }) {
  return (
    <span className="metric">
      <small>{label}</small>
      <strong>{value}</strong>
    </span>
  );
}
