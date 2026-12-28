import { useRef } from 'react';

import { getBoxStatusPresentation } from '../boxStatus';
import { useElementSize } from '../hooks/useElementSize';
import type { Language, Translator } from '../i18n';
import {
  dayNumber,
  type Family,
  type FamilyRow,
  yearTicks,
} from '../utils/familyTimeline';
import { countAxisMaximum } from './BiologicalTrendChart';
import type { FamilyFormat } from './FamilyTimeline';
import styles from './FamilyTimeline.module.css';

const INSET = 6;
const BAR_SHARE = 0.72;
const MIN_BAR_WIDTH = 4;

export default function FamilyFrieze({
  family,
  format,
  language,
  selectedId,
  t,
  onSelect,
}: {
  family: Family;
  format: FamilyFormat;
  language: Language;
  selectedId: number | null;
  t: Translator;
  onSelect: (boxId: number) => void;
}) {
  const plotRef = useRef<HTMLDivElement>(null);
  const { width, height } = useElementSize(plotRef);
  const { domain } = family;
  const start = domain ? dayNumber(domain.start) : 0;
  const span = domain ? Math.max(1, dayNumber(domain.end) - start) : 1;
  const x = (date: string) =>
    INSET + ((dayNumber(date) - start) / span) * Math.max(0, width - 2 * INSET);
  const rowHeight = family.rows.length ? height / family.rows.length : 0;
  const rowIndex = new Map(
    family.rows.map((row, index) => [row.node.id, index]),
  );
  const barHeight = rowHeight * BAR_SHARE;
  const barTop = (index: number) =>
    index * rowHeight + (rowHeight - barHeight) / 2;
  const polypMax = countAxisMaximum([family.polypMax]);
  const polypY = (index: number, count: number) =>
    barTop(index) + barHeight - 2 - (count / polypMax) * (barHeight - 4);
  const ready = width > 0 && rowHeight > 0 && domain != null;

  return (
    <div className={styles.frieze}>
      <div className={styles.axisRow} aria-hidden="true">
        <span />
        <span className={styles.axis}>
          {ready && domain
            ? [domain.start, ...yearTicks(domain.start, domain.end)].map(
                (tick, index) => (
                  <span
                    key={tick}
                    className={styles.axisTick}
                    style={{
                      insetInlineStart: index === 0 ? 0 : `${x(tick)}px`,
                    }}
                  >
                    {tick.slice(0, 4)}
                  </span>
                ),
              )
            : null}
        </span>
        <span className={styles.infoHeading}>{t('polyps')}</span>
        <span className={styles.infoHeading}>{t('targetTemperature')}</span>
      </div>
      <div className={styles.rowsFrame}>
        <ol className={styles.rows}>
          {family.rows.map((row) => (
            <li key={row.node.id}>
              <FriezeRowButton
                row={row}
                format={format}
                isRoot={row.node.id === family.rootId}
                isSelected={row.node.id === selectedId}
                language={language}
                t={t}
                onSelect={onSelect}
              />
            </li>
          ))}
        </ol>
        <div ref={plotRef} className={styles.plot} aria-hidden="true">
          {ready && domain ? (
            <svg
              aria-hidden="true"
              width={width}
              height={height}
              className={styles.plotSvg}
            >
              {yearTicks(domain.start, domain.end).map((tick) => (
                <line
                  key={tick}
                  className={styles.yearLine}
                  x1={x(tick)}
                  x2={x(tick)}
                  y1={0}
                  y2={height}
                />
              ))}
              {family.rows.map((row, index) => (
                <FriezeBar
                  key={row.node.id}
                  row={row}
                  index={index}
                  isRoot={row.node.id === family.rootId}
                  x={x}
                  barTop={barTop(index)}
                  barHeight={barHeight}
                  polypY={polypY}
                />
              ))}
              {family.links.map((link) => {
                const from = rowIndex.get(link.parentId);
                const to = rowIndex.get(link.childId);
                if (from == null || to == null || link.anchorDate == null)
                  return null;
                const linkX = x(link.anchorDate);
                const down = to > from;
                const y1 = down ? barTop(from) + barHeight : barTop(from);
                const y2 = down ? barTop(to) : barTop(to) + barHeight;
                return (
                  <g key={link.id}>
                    <line
                      className={`${styles.link} ${link.isRecovered ? styles.isRecovered : ''}`}
                      x1={linkX}
                      x2={linkX}
                      y1={y1}
                      y2={y2}
                    />
                    {link.allocatedPolyps != null ? (
                      <text
                        className={styles.linkLabel}
                        x={linkX - 4}
                        y={down ? y2 - 3 : y2 + 11}
                        textAnchor="end"
                      >
                        {link.allocatedPolyps}
                      </text>
                    ) : null}
                  </g>
                );
              })}
            </svg>
          ) : null}
        </div>
      </div>
    </div>
  );
}

function FriezeBar({
  row,
  index,
  isRoot,
  x,
  barTop,
  barHeight,
  polypY,
}: {
  row: FamilyRow;
  index: number;
  isRoot: boolean;
  x: (date: string) => number;
  barTop: number;
  barHeight: number;
  polypY: (index: number, count: number) => number;
}) {
  if (row.start == null || row.end == null) return null;
  const left = x(row.start);
  const barWidth = Math.max(MIN_BAR_WIDTH, x(row.end) - left);
  const segments = row.recordSegments;
  return (
    <g>
      <rect
        className={`${styles.bar} ${isRoot ? styles.isRoot : ''}`}
        x={left}
        y={barTop}
        width={barWidth}
        height={barHeight}
        rx={3}
      />
      {segments.map((segment) =>
        segment.length > 1 ? (
          <path
            key={segment[0].id}
            className={styles.curve}
            d={segment
              .map(
                (record, position) =>
                  `${position ? 'L' : 'M'}${x(record.measured_on).toFixed(1)} ${polypY(index, record.polyp_count).toFixed(1)}`,
              )
              .join(' ')}
          />
        ) : segment.length === 1 ? (
          <circle
            key={segment[0].id}
            className={styles.curvePoint}
            cx={x(segment[0].measured_on)}
            cy={polypY(index, segment[0].polyp_count)}
            r={2}
          />
        ) : null,
      )}
      {row.ephyraePeaks.map((peak) => (
        <circle
          key={peak.id}
          className={styles.ephyraeDot}
          cx={x(peak.measured_on)}
          cy={polypY(index, peak.polyp_count)}
          r={4}
        />
      ))}
    </g>
  );
}

function FriezeRowButton({
  row,
  format,
  isRoot,
  isSelected,
  language,
  t,
  onSelect,
}: {
  row: FamilyRow;
  format: FamilyFormat;
  isRoot: boolean;
  isSelected: boolean;
  language: Language;
  t: Translator;
  onSelect: (boxId: number) => void;
}) {
  const { node } = row;
  const status = getBoxStatusPresentation(node.status, language);
  const polyps = format.polyps(row);
  const setpoint = format.setpoint(node);
  const dates = [
    format.date(node.first_record_on),
    format.date(node.last_record_on),
  ]
    .filter(Boolean)
    .join(' – ');
  const description = [
    node.global_code,
    isRoot ? t('familyCurrentBox') : null,
    status.label,
    dates || t('boxInventoryNoMeasurement'),
    polyps != null ? `${t('polyps')} ${polyps}` : null,
    setpoint != null ? `${t('targetTemperature')} ${setpoint}` : null,
  ]
    .filter(Boolean)
    .join(', ');
  return (
    <button
      type="button"
      className={[
        styles.row,
        isRoot ? styles.isRoot : '',
        isSelected ? styles.isSelected : '',
      ].join(' ')}
      aria-pressed={isSelected}
      aria-label={description}
      onClick={() => onSelect(node.id)}
    >
      <span className={styles.code}>
        <span className={styles.codeText}>{node.global_code}</span>
        {node.status !== 'active' ? (
          <span className={styles.statusText}>{status.label}</span>
        ) : null}
      </span>
      <span className={styles.track} />
      <span className={styles.value}>{polyps}</span>
      <span className={styles.value}>{setpoint}</span>
    </button>
  );
}
