import type { TemperatureLevel } from '../utils/temperatureThresholds';
import styles from './TemperatureSparkline.module.css';

export const SPARKLINE_LEVEL_CLASS: Record<TemperatureLevel, string> = {
  normal: styles.levelNormal,
  watch: styles.levelWatch,
  out: styles.levelOut,
};

const DEFAULT_WIDTH = 84;
const DEFAULT_HEIGHT = 28;
const PAD_Y = 4;

export type TemperatureSparklineProps = {
  series: [number, number][];
  target: number | null;
  level: TemperatureLevel | null;
  windowStartMs: number | null;
  windowEndMs: number | null;
  width?: number;
  height?: number;
  className?: string;
};

export default function TemperatureSparkline({
  series,
  target,
  level,
  windowStartMs,
  windowEndMs,
  width = DEFAULT_WIDTH,
  height = DEFAULT_HEIGHT,
  className,
}: TemperatureSparklineProps) {
  const slotClassName = className
    ? `${styles.curveSlot} ${className}`
    : styles.curveSlot;

  if (!series.length) {
    return <span className={slotClassName} aria-hidden="true" />;
  }

  const timestamps = series.map(([ms]) => ms);
  const minX = windowStartMs ?? Math.min(...timestamps);
  const maxX = windowEndMs ?? Math.max(...timestamps);
  const spanX = maxX - minX;

  const ys = series.map(([, value]) => value);
  if (target !== null) ys.push(target);
  let minY = Math.min(...ys);
  let maxY = Math.max(...ys);
  if (maxY - minY < 1) {
    const mid = (minY + maxY) / 2;
    minY = mid - 0.5;
    maxY = mid + 0.5;
  }
  const usableHeight = height - PAD_Y * 2;
  const projectX = (ms: number) =>
    spanX > 0
      ? Math.max(0, Math.min(width, ((ms - minX) / spanX) * width))
      : width / 2;
  const projectY = (value: number) =>
    PAD_Y + ((maxY - value) / (maxY - minY)) * usableHeight;

  const path =
    series.length >= 2
      ? series
          .map(
            ([ms, value], index) =>
              `${index === 0 ? 'M' : 'L'}${projectX(ms).toFixed(1)} ${projectY(value).toFixed(1)}`,
          )
          .join(' ')
      : null;

  const targetY = target !== null ? projectY(target) : null;
  const levelClass = level ? SPARKLINE_LEVEL_CLASS[level] : styles.levelNeutral;

  return (
    <span className={`${slotClassName} ${levelClass}`} aria-hidden="true">
      <svg
        className={styles.curve}
        viewBox={`0 0 ${width} ${height}`}
        preserveAspectRatio="none"
        aria-hidden="true"
        focusable="false"
      >
        {targetY !== null ? (
          <line
            className={styles.setpoint}
            x1="0"
            x2={width}
            y1={targetY}
            y2={targetY}
          />
        ) : null}
        {path ? (
          <path className={styles.curveLine} d={path} />
        ) : (
          <circle
            className={styles.curveDot}
            cx={projectX(series[0][0])}
            cy={projectY(series[0][1])}
            r="2.2"
          />
        )}
      </svg>
    </span>
  );
}
