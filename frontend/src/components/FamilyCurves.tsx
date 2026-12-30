import { scaleLinear } from 'd3-scale';
import { useMemo, useRef, useState } from 'react';

import { getBoxStatusPresentation } from '../boxStatus';
import { getLanguageLocale, type Language, type Translator } from '../i18n';
import type { FamilyChartsState } from '../hooks/useFamilyCharts';
import { useElementSize } from '../hooks/useElementSize';
import { formatDisplayDate } from '../utils/dateFormat';
import { followEntityLink } from '../utils/entityLink';
import { createOneDecimalFormatter } from '../utils/environmentFormat';
import {
  buildFamilyChart,
  familyTemperatureSeries,
} from '../utils/familyCharts';
import type { FamilyEntry } from '../utils/familyTimeline';
import { fillTemplate } from '../utils/template';
import {
  countAxisMaximum,
  resolveLifecycleGaps,
  type LifecycleGap,
} from './BiologicalTrendChart';
import trendStyles from './BiologicalTrendChart.module.css';
import { KIN_LABELS } from './FamilyCards';
import SegmentedControl from './SegmentedControl';
import styles from './FamilyTimeline.module.css';

type Measure = 'polyps' | 'ephyrae' | 'temperature';
type CurvePoint = { day: number; value: number; date: string };

const DAY_MS = 86_400_000;
const MONTH_DAYS = 30.44;
const TOP = 10;
const LEFT = 44;
const BOTTOM = 40;
const LABEL_GAP = 6;
const LABEL_LINE = 15;
// Approximate width of one character of an end label, in SVG units.
const LABEL_CHAR = 6.2;

function dayIndex(date: string) {
  return Math.round(Date.parse(`${date.slice(0, 10)}T00:00:00Z`) / DAY_MS);
}

function instant(date: string) {
  return new Date(`${date.slice(0, 10)}T00:00:00`).getTime();
}

/** Split where a stop lies between two points, or where days are missing. */
function splitCurve(
  points: readonly CurvePoint[],
  gaps: readonly LifecycleGap[],
  maxStep: number,
) {
  const segments: CurvePoint[][] = [];
  points.forEach((point, index) => {
    const previous = points[index - 1];
    if (
      !previous ||
      point.day - previous.day > maxStep ||
      gaps.some(
        (gap) =>
          gap.start < instant(point.date) && gap.end > instant(previous.date),
      )
    )
      segments.push([]);
    segments[segments.length - 1].push(point);
  });
  return segments;
}

type Curve = {
  entry: FamilyEntry;
  segments: CurvePoint[][];
  last: CurvePoint | null;
};

export default function FamilyCurves({
  entries,
  charts,
  isPhone,
  language,
  t,
  onOpenZone,
}: {
  entries: readonly FamilyEntry[];
  charts: FamilyChartsState;
  isPhone: boolean;
  language: Language;
  t: Translator;
  onOpenZone?: (zoneId: number) => void;
}) {
  const [measure, setMeasure] = useState<Measure>('polyps');
  const canvasRef = useRef<HTMLDivElement>(null);
  const { width: measuredWidth } = useElementSize(canvasRef);
  const width = Math.max(280, measuredWidth || 860);
  const height = isPhone ? 240 : 300;
  const right = isPhone ? 14 : 130;
  const decimal = useMemo(
    () => createOneDecimalFormatter(getLanguageLocale(language)),
    [language],
  );

  const charted = useMemo(
    () =>
      entries.flatMap((entry) => {
        const box = charts.boxes.get(entry.node.id);
        if (!box?.measurements.length) return [];
        return [
          {
            entry,
            chart: buildFamilyChart(box, charts.temperaturesByZone, [], t),
          },
        ];
      }),
    [entries, charts.boxes, charts.temperaturesByZone, t],
  );
  const rootEntry = entries.find((entry) => entry.kin === 'current');
  const [selectedId, setSelectedId] = useState<number | null>(null);
  const selected =
    charted.find(({ entry }) => entry.node.id === selectedId) ??
    charted.find(({ entry }) => entry.node.id === rootEntry?.node.id) ??
    charted[0];

  const curves: Curve[] = charted.map(({ entry, chart }) => {
    const origin = dayIndex(chart.measurements[0].date);
    const points: CurvePoint[] =
      measure === 'temperature'
        ? familyTemperatureSeries(chart)
            .filter((point) => dayIndex(point.date) >= origin)
            .map((point) => ({
              day: dayIndex(point.date) - origin,
              value: point.value,
              date: point.date,
            }))
        : chart.measurements.flatMap((point) => {
            const value =
              measure === 'polyps' ? point.polypCount : point.ephyraeCount;
            // INVARIANT: A missing count is a gap, never a 0.
            return value == null
              ? []
              : [
                  {
                    day: dayIndex(point.date) - origin,
                    value,
                    date: point.date,
                  },
                ];
          });
    const gaps = resolveLifecycleGaps(chart.locations, chart.events);
    const segments = splitCurve(
      points,
      gaps,
      measure === 'temperature' ? 1 : Number.POSITIVE_INFINITY,
    );
    return { entry, segments, last: points[points.length - 1] ?? null };
  });

  const values = curves.flatMap(({ segments }) =>
    segments.flatMap((segment) => segment.map((point) => point.value)),
  );
  const step = measure === 'temperature' ? (isPhone ? 10 : 5) : null;
  const valueMax =
    measure === 'temperature'
      ? Math.max(
          step as number,
          Math.ceil(Math.max(0, ...values) / (step as number)) *
            (step as number),
        )
      : countAxisMaximum(values);
  const dayMax = Math.max(
    56,
    ...curves.flatMap(({ segments }) =>
      segments.flatMap((segment) => segment.map((point) => point.day)),
    ),
  );
  const x = scaleLinear()
    .domain([0, dayMax])
    .range([LEFT, width - right]);
  const y = scaleLinear()
    .domain([0, valueMax])
    .range([height - BOTTOM, TOP]);
  const valueTicks =
    step != null
      ? Array.from({ length: valueMax / step + 1 }, (_, index) => index * step)
      : y.ticks(6).filter(Number.isInteger);
  const monthStep = isPhone ? 6 : 3;
  const monthTicks = Array.from(
    { length: Math.floor(dayMax / (monthStep * MONTH_DAYS)) + 1 },
    (_, index) => index * monthStep,
  );
  const tone =
    measure === 'polyps'
      ? 'is-polyps'
      : measure === 'ephyrae'
        ? 'is-ephyrae'
        : 'is-temperature';

  // End labels never cover a curve point nor leave the drawing.
  const plotted = curves.flatMap(({ segments }) =>
    segments.flatMap((segment) =>
      segment.map((point) => [x(point.day), y(point.value)] as const),
    ),
  );
  const labels: { id: number; code: string; x: number; y: number }[] = [];
  if (!isPhone) {
    const ends = curves
      .filter((curve) => curve.last)
      .map((curve) => ({
        id: curve.entry.node.id,
        code: curve.entry.node.global_code,
        x: x((curve.last as CurvePoint).day) + LABEL_GAP,
        y: y((curve.last as CurvePoint).value),
      }))
      .sort((left, rightEnd) => left.y - rightEnd.y);
    for (const end of ends) {
      const labelWidth = end.code.length * LABEL_CHAR;
      const left = Math.min(end.x, width - labelWidth - 2);
      const covered = (top: number) =>
        plotted.filter(
          ([px, py]) =>
            px > left - 2 &&
            px < left + labelWidth + 2 &&
            py > top - 12 &&
            py < top + 4,
        ).length +
        labels.filter(
          (other) =>
            Math.abs(other.x - left) < labelWidth &&
            Math.abs(other.y - top) < LABEL_LINE,
        ).length *
          100;
      const candidates = [4, -8, 18, -22, 32, -36].map((offset) =>
        Math.min(height - BOTTOM - 2, Math.max(TOP + 10, end.y + offset)),
      );
      const top = candidates.reduce((best, candidate) =>
        covered(candidate) < covered(best) ? candidate : best,
      );
      labels.push({ id: end.id, code: end.code, x: left, y: top });
    }
  }
  const ordered = [...curves].sort(
    (left, rightCurve) =>
      Number(left.entry.node.id === selected?.entry.node.id) -
      Number(rightCurve.entry.node.id === selected?.entry.node.id),
  );

  return (
    <div className={styles.curves}>
      <SegmentedControl
        inline
        label={t('familyMeasure')}
        value={measure}
        onChange={setMeasure}
        options={[
          { value: 'polyps', label: t('polyps') },
          { value: 'ephyrae', label: t('ephyraeFull') },
          { value: 'temperature', label: t('temperature') },
        ]}
      />
      <div className={`bio-trend ${trendStyles.root}`}>
        {isPhone && selected ? (
          <strong className={styles.picked}>
            {selected.entry.node.global_code}
          </strong>
        ) : null}
        <div ref={canvasRef} className="bio-trend-canvas">
          <svg
            className={styles.curvesSvg}
            viewBox={`0 0 ${width} ${height}`}
            role="img"
            aria-label={t('familyCurvesTitle')}
          >
            {valueTicks.map((value) => (
              <g key={value}>
                <line
                  className={value ? 'bio-trend-grid' : 'bio-trend-axis'}
                  x1={LEFT}
                  x2={width - right}
                  y1={y(value)}
                  y2={y(value)}
                />
                <text
                  className="bio-trend-y-label bio-trend-value-label"
                  x={LEFT - 8}
                  y={y(value) + 4}
                  textAnchor="end"
                >
                  {measure === 'temperature' ? `${value} °C` : value}
                </text>
              </g>
            ))}
            {monthTicks.map((month) => (
              <g key={month} className="bio-trend-time-tick">
                <line
                  x1={x(month * MONTH_DAYS)}
                  x2={x(month * MONTH_DAYS)}
                  y1={TOP}
                  y2={height - BOTTOM}
                />
                <text
                  x={x(month * MONTH_DAYS)}
                  y={height - 18}
                  textAnchor={month ? 'middle' : 'start'}
                >
                  {month
                    ? fillTemplate(t('familyMonths'), { count: String(month) })
                    : t('firstMeasurementOn')}
                </text>
              </g>
            ))}
            {ordered.map(({ entry, segments }) => {
              const isSelected = entry.node.id === selected?.entry.node.id;
              return (
                // biome-ignore lint/a11y/noStaticElementInteractions: A pointer shortcut; the table rows below select each curve by keyboard.
                <g
                  key={entry.node.id}
                  className={isSelected ? undefined : styles.muted}
                  onClick={() => setSelectedId(entry.node.id)}
                >
                  {segments.map((segment) => {
                    const path = `M${segment
                      .map(
                        (point) =>
                          `${x(point.day).toFixed(1)} ${y(point.value).toFixed(1)}`,
                      )
                      .join('L')}`;
                    return (
                      <g key={segment[0].date}>
                        <path d={path} className={styles.hit} />
                        <path d={path} className={`bio-trend-line ${tone}`} />
                        {isSelected && measure !== 'temperature'
                          ? segment.map((point) => (
                              <circle
                                key={point.date}
                                className={`bio-trend-dot ${tone}${point.value === 0 ? ' is-zero' : ''}`}
                                cx={x(point.day)}
                                cy={y(point.value)}
                                r={point.value === 0 ? 2.8 : 2.15}
                              />
                            ))
                          : null}
                      </g>
                    );
                  })}
                </g>
              );
            })}
            {labels.map((label) => (
              // biome-ignore lint/a11y/noStaticElementInteractions: A pointer shortcut; the table rows below select each curve by keyboard.
              <text
                key={label.id}
                className={`${styles.end}${label.id === selected?.entry.node.id ? ` ${styles.endOn}` : ''}`}
                x={label.x}
                y={label.y}
                onClick={() => setSelectedId(label.id)}
              >
                {label.code}
              </text>
            ))}
          </svg>
        </div>
      </div>
      <div className={`box-inventory-list ${styles.list}`}>
        <div className="box-inventory-table-head" aria-hidden="true">
          <span>{t('commonBox')}</span>
          <span>{t('zoneLabel')}</span>
          <span>{t('boxInventoryDates')}</span>
          <span>{t('familyAverageTemperature')}</span>
          <span>{t('commonLatestRecord')}</span>
        </div>
        {entries.map((entry) => {
          const { node } = entry;
          const box = charts.boxes.get(node.id);
          const measurements = box?.measurements ?? [];
          const last = measurements[measurements.length - 1];
          const status = getBoxStatusPresentation(node.status, language);
          const isSelected = node.id === selected?.entry.node.id;
          const canSelect = charted.some(
            (item) => item.entry.node.id === node.id,
          );
          const zoneId = node.thermal_zone_id;
          return (
            // biome-ignore lint/a11y/useKeyWithClickEvents: The code button inside the row is the keyboard control.
            <article
              key={node.id}
              className={`box-inventory-row is-${status.tone}${isSelected ? ` ${styles.rowOn}` : ''}`}
              aria-label={`${node.global_code}, ${status.label}`}
              onClick={() => {
                if (canSelect) setSelectedId(node.id);
              }}
            >
              {node.status !== 'active' ? (
                <span className="box-inventory-row-status">{status.label}</span>
              ) : null}
              <div
                className="box-inventory-cell box-inventory-identity"
                data-label={t('commonBox')}
              >
                <button
                  type="button"
                  className={`inventory-box-link ${styles.pick}`}
                  aria-pressed={isSelected}
                  disabled={!canSelect}
                  onClick={() => setSelectedId(node.id)}
                >
                  {node.global_code}
                </button>
                <span className={styles.rowKin}>
                  {t(KIN_LABELS[entry.kin])}
                </span>
              </div>
              <div
                className="box-inventory-cell box-inventory-location"
                data-label={t('zoneLabel')}
              >
                {node.status === 'active' && node.thermal_zone_name ? (
                  onOpenZone && zoneId != null ? (
                    <a
                      className="entity-link"
                      href={`/zones/${zoneId}`}
                      onClick={(event) => {
                        event.stopPropagation();
                        followEntityLink(event, () => onOpenZone(zoneId));
                      }}
                    >
                      {node.thermal_zone_name}
                    </a>
                  ) : (
                    <span>{node.thermal_zone_name}</span>
                  )
                ) : null}
              </div>
              <div
                className="box-inventory-cell box-inventory-dates"
                data-label={t('boxInventoryDates')}
              >
                <span>
                  <small>{t('firstMeasurementOn')}</small>
                  <strong>
                    {node.first_record_on
                      ? formatDisplayDate(node.first_record_on)
                      : null}
                  </strong>
                </span>
                <span>
                  <small>{t('commonLatestRecord')}</small>
                  <strong>
                    {node.last_record_on
                      ? formatDisplayDate(node.last_record_on)
                      : null}
                  </strong>
                </span>
              </div>
              <div
                className={`box-inventory-cell ${styles.temperature}`}
                data-label={t('familyAverageTemperature')}
              >
                {box == null ? null : box.average_temperature_c == null ? (
                  // The setpoint shows only without a measured day, never mixed in.
                  box.location_setpoint_c == null ? (
                    <span>{t('familyTemperatureUnknown')}</span>
                  ) : (
                    <span className={styles.setpoint}>
                      {t('targetTemperature')}{' '}
                      <strong>
                        {decimal.format(Number(box.location_setpoint_c))} °C
                      </strong>
                    </span>
                  )
                ) : (
                  <strong>
                    {decimal.format(box.average_temperature_c)} °C
                  </strong>
                )}
              </div>
              <div
                className="box-inventory-cell box-inventory-counts"
                data-label={t('commonLatestRecord')}
              >
                {last ? (
                  <>
                    <span>
                      <strong>{last.polyp_count}</strong>
                      <small>{t('polyps')}</small>
                    </span>
                    <span>
                      <strong>{last.ephyrae_count}</strong>
                      <small>{t('ephyraeFull')}</small>
                    </span>
                  </>
                ) : box ? (
                  <span className="box-inventory-no-measurement">
                    {t('boxInventoryNoMeasurement')}
                  </span>
                ) : null}
              </div>
            </article>
          );
        })}
      </div>
    </div>
  );
}
