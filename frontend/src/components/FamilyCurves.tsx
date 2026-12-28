import { useRef } from 'react';

import { useElementSize } from '../hooks/useElementSize';
import type { Translator } from '../i18n';
import { dayNumber, type Family } from '../utils/familyTimeline';
import { fillTemplate } from '../utils/template';
import { countAxisMaximum } from './BiologicalTrendChart';
import styles from './FamilyTimeline.module.css';

const HEIGHT = 260;
const MARGIN = { top: 12, right: 132, bottom: 34, left: 44 };
const DAYS_PER_MONTH = 30.4375;
const MONTH_STEPS = [1, 2, 3, 6, 12, 24, 48];

export default function FamilyCurves({
  family,
  selectedId,
  t,
  onSelect,
}: {
  family: Family;
  selectedId: number | null;
  t: Translator;
  onSelect: (boxId: number) => void;
}) {
  const canvasRef = useRef<HTMLDivElement>(null);
  const { width } = useElementSize(canvasRef);
  const series = family.rows
    .filter((row) => row.node.records.length > 0)
    .map((row) => {
      const origin = dayNumber(row.node.records[0].measured_on);
      return {
        row,
        segments: row.recordSegments.map((segment) =>
          segment.map((record) => ({
            id: record.id,
            day: dayNumber(record.measured_on) - origin,
            count: record.polyp_count,
          })),
        ),
        points: row.node.records.map((record) => ({
          day: dayNumber(record.measured_on) - origin,
          count: record.polyp_count,
        })),
      };
    });
  const maxDay = Math.max(
    1,
    ...series.flatMap((item) => item.points.map((point) => point.day)),
  );
  const polypMax = countAxisMaximum([family.polypMax]);
  const plotWidth = Math.max(0, width - MARGIN.left - MARGIN.right);
  const plotHeight = HEIGHT - MARGIN.top - MARGIN.bottom;
  const x = (day: number) => MARGIN.left + (day / maxDay) * plotWidth;
  const y = (count: number) =>
    MARGIN.top + plotHeight - (count / polypMax) * plotHeight;
  const months = maxDay / DAYS_PER_MONTH;
  const step =
    MONTH_STEPS.find((candidate) => months / candidate <= 6) ??
    MONTH_STEPS[MONTH_STEPS.length - 1];
  const monthTicks: number[] = [];
  for (let month = 0; month <= months; month += step) monthTicks.push(month);
  // Draw the selected box last so it stays on top of the gray family.
  const ordered = [
    ...series.filter((item) => item.row.node.id !== selectedId),
    ...series.filter((item) => item.row.node.id === selectedId),
  ];

  return (
    <div className={styles.curves}>
      <div ref={canvasRef} className={styles.curvesCanvas} aria-hidden="true">
        {width > 0 ? (
          <svg
            aria-hidden="true"
            width={width}
            height={HEIGHT}
            className={styles.plotSvg}
          >
            {[0, polypMax / 2, polypMax].map((tick) => (
              <g key={tick}>
                <line
                  className={styles.gridLine}
                  x1={MARGIN.left}
                  x2={MARGIN.left + plotWidth}
                  y1={y(tick)}
                  y2={y(tick)}
                />
                <text
                  className={styles.axisLabel}
                  x={MARGIN.left - 6}
                  y={y(tick) + 4}
                  textAnchor="end"
                >
                  {tick}
                </text>
              </g>
            ))}
            {monthTicks.map((month) => (
              <text
                key={month}
                className={styles.axisLabel}
                x={x(month * DAYS_PER_MONTH)}
                y={HEIGHT - MARGIN.bottom + 16}
                textAnchor="middle"
              >
                {fillTemplate(t('familyMonths'), { count: String(month) })}
              </text>
            ))}
            <text className={styles.axisLabel} x={MARGIN.left} y={HEIGHT - 2}>
              {t('familyCurvesAxis')}
            </text>
            {ordered.map(({ row, points, segments }) => {
              const isSelected = row.node.id === selectedId;
              const last = points[points.length - 1];
              return (
                <g
                  key={row.node.id}
                  className={isSelected ? styles.isSelected : styles.isMuted}
                >
                  {segments.map((segment) =>
                    segment.length > 1 ? (
                      <path
                        key={segment[0].id}
                        className={styles.overlayCurve}
                        d={segment
                          .map(
                            (point, index) =>
                              `${index ? 'L' : 'M'}${x(point.day).toFixed(1)} ${y(point.count).toFixed(1)}`,
                          )
                          .join(' ')}
                      />
                    ) : segment.length === 1 ? (
                      <circle
                        key={segment[0].id}
                        className={styles.overlayPoint}
                        cx={x(segment[0].day)}
                        cy={y(segment[0].count)}
                        r={3}
                      />
                    ) : null,
                  )}
                  <text
                    className={styles.overlayLabel}
                    x={x(last.day) + 6}
                    y={y(last.count) + 4}
                  >
                    {row.node.global_code}
                  </text>
                </g>
              );
            })}
          </svg>
        ) : null}
      </div>
      <ul className={styles.chips}>
        {family.rows.map((row) => (
          <li key={row.node.id}>
            <button
              type="button"
              className={styles.chip}
              aria-pressed={row.node.id === selectedId}
              onClick={() => onSelect(row.node.id)}
            >
              {row.node.global_code}
            </button>
          </li>
        ))}
      </ul>
    </div>
  );
}
