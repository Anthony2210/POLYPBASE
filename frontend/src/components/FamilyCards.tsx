import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';

import type { Language, TranslationKey, Translator } from '../i18n';
import type { FamilyChartsState } from '../hooks/useFamilyCharts';
import { addChartMonths, toChartDateString } from '../utils/chartWindow';
import { formatDisplayDate } from '../utils/dateFormat';
import { followEntityLink } from '../utils/entityLink';
import { buildFamilyCardChart } from '../utils/familyCharts';
import type {
  FamilyEntry,
  FamilyKin,
  FamilySubculture,
} from '../utils/familyTimeline';
import { overviewChartLabels } from '../utils/overviewChartLabels';
import { fillTemplate } from '../utils/template';
import BiologicalTrendChart, {
  type TrendSeriesVisibility,
} from './BiologicalTrendChart';
import trendStyles from './BiologicalTrendChart.module.css';
import ChartWindowControls from './ChartWindowControls';
import overviewStyles from './OverviewView.module.css';
import styles from './FamilyTimeline.module.css';
import { InlineError, LoadingState } from './states';

export const KIN_LABELS: Record<FamilyKin, TranslationKey> = {
  mother: 'familyMother',
  current: 'familyCurrentBox',
  sister: 'familySister',
  daughter: 'familyDaughter',
  ancestor: 'familyAncestor',
  descendant: 'familyDescendant',
  relative: 'familyRelative',
};
const PHONE_CHART_HEIGHT = 200;
const PHONE_TEMPERATURE_TICK_STEP = 10;

type Pick = { subculture: FamilySubculture };

/** Grey header line: how the box joined the family, then when it stopped. */
export function familyOriginLines(entry: FamilyEntry, t: Translator) {
  const lines: string[] = [];
  const { origin, node } = entry;
  if (origin.kind === 'transplant') {
    const date = formatDisplayDate(origin.date);
    lines.push(
      origin.allocatedPolyps == null
        ? fillTemplate(t('familyTransplantedOn'), { date })
        : origin.allocatedPolyps === 1
          ? fillTemplate(t('familyReceivedOne'), { date })
          : fillTemplate(t('familyReceivedMany'), {
              count: String(origin.allocatedPolyps),
              date,
            }),
    );
  } else if (origin.kind === 'recovered') {
    lines.push(t('familyRecoveredLink'));
  } else if (origin.kind === 'unknown') {
    lines.push(t('familyMotherUnknown'));
  }
  if (node.status === 'inactive') {
    lines.push(
      node.deactivated_on
        ? fillTemplate(t('familyInactiveSince'), {
            date: formatDisplayDate(node.deactivated_on),
          })
        : t('probeInactive'),
    );
  }
  return lines;
}

function shortCode(code: string) {
  return code.split('-').pop() ?? code;
}

export default function FamilyCards({
  entries,
  shown,
  charts,
  isPhone,
  language,
  t,
  onRevealAll,
  onSelectBox,
  onOpenZone,
}: {
  entries: readonly FamilyEntry[];
  shown: readonly FamilyEntry[];
  charts: FamilyChartsState;
  isPhone: boolean;
  language: Language;
  t: Translator;
  onRevealAll: () => void;
  onSelectBox: (boxId: number, globalCode: string) => void;
  onOpenZone?: (zoneId: number) => void;
}) {
  const [series, setSeries] = useState<TrendSeriesVisibility>({
    polyps: true,
    ephyrae: true,
    temperature: true,
    movements: true,
  });
  const [range, setRange] = useState<{ start: string; end: string } | null>(
    null,
  );
  const [pick, setPick] = useState<Pick | null>(null);
  const [hoveredId, setHoveredId] = useState<string | null>(null);
  const cellRefs = useRef(new Map<number, HTMLDivElement>());
  const anchor = useRef<{ id: number; top: number } | null>(null);
  const codes = useMemo(
    () =>
      new Map(entries.map((entry) => [entry.node.id, entry.node.global_code])),
    [entries],
  );

  const today = toChartDateString(new Date());
  const extentEnd = charts.historyEndDate ?? today;
  const extentStart = useMemo(() => {
    const floor = toChartDateString(
      addChartMonths(new Date(`${extentEnd}T00:00:00`), -3),
    );
    const firsts = shown
      .map((entry) => entry.node.first_record_on)
      .filter((date): date is string => date != null)
      .sort();
    return firsts[0] && firsts[0] < floor ? firsts[0] : floor;
  }, [shown, extentEnd]);
  // A revealed box can start earlier: the full span is shown again.
  // biome-ignore lint/correctness/useExhaustiveDependencies: Reset only when the displayed boxes change.
  useEffect(() => setRange(null), [shown.length]);
  const start = range?.start ?? extentStart;
  const end = range?.end ?? extentEnd;

  const built = useMemo(() => {
    const result = new Map<number, ReturnType<typeof buildFamilyCardChart>>();
    for (const entry of shown) {
      const box = charts.boxes.get(entry.node.id);
      if (!box) continue;
      result.set(
        entry.node.id,
        buildFamilyCardChart(
          box,
          charts.temperaturesByZone,
          entry.subcultures,
          codes,
          t,
        ),
      );
    }
    return result;
  }, [shown, charts.boxes, charts.temperaturesByZone, codes, t]);

  // INVARIANT: One count scale for every displayed card and the period shown.
  const countMaximum = useMemo(() => {
    let maximum = 0;
    for (const chart of built.values()) {
      for (const point of chart.measurements) {
        if (point.date < start || point.date > end) continue;
        maximum = Math.max(maximum, point.polypCount, point.ephyraeCount ?? 0);
      }
      for (const point of chart.polypStates) {
        if (point.date < start || point.date > end) continue;
        maximum = Math.max(
          maximum,
          point.polypCount,
          point.polypCountBefore ?? 0,
        );
      }
    }
    return maximum;
  }, [built, start, end]);

  useEffect(() => {
    if (!pick) return undefined;
    const clearOnClick = (event: MouseEvent) => {
      const target = event.target;
      if (
        target instanceof Element &&
        target.closest('.bio-trend-event-pick, [data-family-keep]')
      )
        return;
      setPick(null);
    };
    const clearOnEscape = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setPick(null);
    };
    document.addEventListener('click', clearOnClick, true);
    document.addEventListener('keydown', clearOnEscape);
    return () => {
      document.removeEventListener('click', clearOnClick, true);
      document.removeEventListener('keydown', clearOnEscape);
    };
  }, [pick]);

  // Keep the mother where it was on screen when a selection reveals or folds cards.
  // biome-ignore lint/correctness/useExhaustiveDependencies: Runs after each selection change.
  useLayoutEffect(() => {
    const kept = anchor.current;
    anchor.current = null;
    const element = kept ? cellRefs.current.get(kept.id) : null;
    if (!kept || !element) return;
    const shift = element.getBoundingClientRect().top - kept.top;
    if (shift) window.scrollBy(0, shift);
  }, [pick, shown.length]);

  function choose(subculture: FamilySubculture) {
    const element = cellRefs.current.get(subculture.motherId);
    anchor.current = {
      id: subculture.motherId,
      top: element?.getBoundingClientRect().top ?? 0,
    };
    setPick((current) =>
      current?.subculture.id === subculture.id ? null : { subculture },
    );
    const visible = new Set(shown.map((entry) => entry.node.id));
    if (subculture.daughters.some(({ id }) => !visible.has(id))) onRevealAll();
  }

  const pickedIds = pick
    ? new Set([
        pick.subculture.motherId,
        ...pick.subculture.daughters.map(({ id }) => id),
      ])
    : null;
  const motherIndex = pick
    ? shown.findIndex((entry) => entry.node.id === pick.subculture.motherId)
    : -1;
  const hovered = hoveredId
    ? shown
        .flatMap((entry) => entry.subcultures)
        .find((subculture) => subculture.id === hoveredId)
    : null;
  const hoveredDaughters = new Set(hovered?.daughters.map(({ id }) => id));

  return (
    <>
      {isPhone && shown.length > 1 ? (
        <nav className={styles.shortcuts} aria-label={t('familyBoxShortcuts')}>
          {shown.map((entry) => (
            <button
              key={entry.node.id}
              type="button"
              onClick={() =>
                cellRefs.current
                  .get(entry.node.id)
                  ?.scrollIntoView({ block: 'start' })
              }
            >
              <small>
                {t(
                  entry.kin === 'current'
                    ? 'familyCurrentShort'
                    : KIN_LABELS[entry.kin],
                )}
              </small>
              {shortCode(entry.node.global_code)}
            </button>
          ))}
        </nav>
      ) : null}
      <div data-family-keep>
        <ChartWindowControls
          language={language}
          extentStart={extentStart}
          extentEnd={extentEnd}
          startDate={start}
          endDate={end}
          onChange={(nextStart, nextEnd) =>
            setRange({ start: nextStart, end: nextEnd })
          }
        />
      </div>
      <div
        data-family-keep
        className={`bio-trend ${trendStyles.root} ${styles.legend}`}
      >
        {/* biome-ignore lint/a11y/useSemanticElements: Chart visibility controls, as in the chart's own legend. */}
        <div
          className="bio-trend-legend"
          role="group"
          aria-label={t('overviewChartTitle')}
        >
          {(
            [
              ['polyps', t('polyps')],
              ['ephyrae', t('ephyraeFull')],
              ['temperature', `${t('temperature')} (°C)`],
              ['movements', t('movementLegend')],
            ] as const
          ).map(([key, label]) => (
            <button
              key={key}
              type="button"
              className={`is-${key}${series[key] ? '' : ' is-hidden'}`}
              aria-pressed={series[key]}
              onClick={() =>
                setSeries((current) => ({ ...current, [key]: !current[key] }))
              }
            >
              {label}
            </button>
          ))}
          <span className={styles.diamond}>
            <svg viewBox="0 0 12 12" aria-hidden="true">
              <path d="M6 1L11 6L6 11L1 6Z" />
            </svg>
            {t('subcultureEvent')}
          </span>
        </div>
      </div>
      {charts.failed ? (
        <InlineError
          compact
          title={t('familyChartsFailedTitle')}
          message={t('familyChartsFailed')}
          onRetry={charts.retry}
          retryLabel={t('commonRetry')}
        />
      ) : null}
      <div className="overview-list">
        <div className="overview-box-list">
          {shown.map((entry, index) => {
            const { node } = entry;
            const chart = built.get(node.id);
            const isPicked = pickedIds?.has(node.id) ?? false;
            const role = !pick
              ? null
              : node.id === pick.subculture.motherId
                ? 'familyMother'
                : isPicked
                  ? 'familyDaughter'
                  : null;
            const state = !pick
              ? [
                  entry.kin === 'current' ? styles.current : '',
                  hoveredDaughters.has(node.id) ? styles.related : '',
                ]
              : [isPicked ? styles.linked : styles.dim];
            const lines = familyOriginLines(entry, t);
            const isCurrent = entry.kin === 'current';
            const zoneId = node.thermal_zone_id;
            return (
              <div
                key={node.id}
                ref={(element) => {
                  if (element) cellRefs.current.set(node.id, element);
                  else cellRefs.current.delete(node.id);
                }}
                className={[
                  styles.cell,
                  pick && !isPicked ? styles.cellDim : '',
                  pick && !isPicked && index > motherIndex ? styles.folded : '',
                ]
                  .filter(Boolean)
                  .join(' ')}
                data-family-box={node.id}
              >
                <h3 className={`${styles.kin} ${role ? styles.kinOn : ''}`}>
                  {t(role ?? KIN_LABELS[entry.kin])}
                </h3>
                <article
                  className={`overview-box-summary is-neutral ${styles.card} ${state.filter(Boolean).join(' ')}`}
                >
                  <header>
                    <div className="overview-box-identity">
                      {isCurrent ? (
                        <strong className={styles.code}>
                          {node.global_code}
                        </strong>
                      ) : (
                        <a
                          className="inventory-box-link"
                          href={`/boxes/${encodeURIComponent(node.global_code)}`}
                          onClick={(event) =>
                            followEntityLink(event, () =>
                              onSelectBox(node.id, node.global_code),
                            )
                          }
                        >
                          {node.global_code}
                        </a>
                      )}
                      {isPhone ? (
                        // One element per line: the Overview italicizes spans in this header.
                        <div className={styles.originLines}>
                          {lines.map((line) => (
                            <small
                              key={line}
                              className={`${styles.origin} ${styles.originLine}`}
                            >
                              {line}
                            </small>
                          ))}
                        </div>
                      ) : lines.length ? (
                        <small className={styles.origin}>
                          {lines.length > 1
                            ? fillTemplate(t('familyHeaderPair'), {
                                first: lines[0],
                                second: lines[1],
                              })
                            : lines[0]}
                        </small>
                      ) : null}
                    </div>
                    {node.status === 'active' && node.thermal_zone_name ? (
                      <div className="overview-zone-context">
                        {onOpenZone && zoneId != null ? (
                          <button
                            type="button"
                            className="overview-zone-button"
                            onClick={() => onOpenZone(zoneId)}
                          >
                            {node.thermal_zone_name}
                          </button>
                        ) : (
                          <small className="overview-zone-label">
                            {node.thermal_zone_name}
                          </small>
                        )}
                      </div>
                    ) : null}
                  </header>
                  <div
                    className={`${overviewStyles.miniChart} ${styles.chart}`}
                  >
                    <BiologicalTrendChart
                      compact
                      fitContent
                      startDate={start}
                      endDate={end}
                      measurements={chart?.measurements ?? []}
                      polypStates={chart?.polypStates}
                      locations={chart?.locations ?? []}
                      events={chart?.events ?? []}
                      temperatures={chart?.temperatures ?? []}
                      selectionScope={node.id}
                      series={series}
                      countMaximum={countMaximum}
                      height={isPhone ? PHONE_CHART_HEIGHT : undefined}
                      temperatureTickStep={
                        isPhone ? PHONE_TEMPERATURE_TICK_STEP : undefined
                      }
                      pickedEventId={
                        pick?.subculture.motherId === node.id
                          ? pick.subculture.id
                          : undefined
                      }
                      onPickEvent={(eventId) => {
                        const subculture = entry.subcultures.find(
                          (item) => item.id === eventId,
                        );
                        if (subculture) choose(subculture);
                      }}
                      onActiveEventChange={(eventId) =>
                        setHoveredId((current) =>
                          eventId?.startsWith('family-subculture-')
                            ? eventId
                            : current?.startsWith(
                                  `family-subculture-${node.id}-`,
                                )
                              ? null
                              : current,
                        )
                      }
                      placeholder={
                        chart ? undefined : charts.failed ? (
                          <span />
                        ) : (
                          <LoadingState
                            label={t('overviewChartLoading')}
                            shape="chart"
                          />
                        )
                      }
                      labels={overviewChartLabels(
                        t,
                        language,
                        t(
                          node.first_record_on
                            ? 'overviewNoHistory'
                            : 'overviewNoHistoryEver',
                        ),
                      )}
                    />
                  </div>
                </article>
              </div>
            );
          })}
        </div>
      </div>
    </>
  );
}
