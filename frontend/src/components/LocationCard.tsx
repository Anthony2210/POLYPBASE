import { useId } from 'react';
import type { ThermalZone } from '../types';
import type { Translator } from '../i18n';
import { parseZoneTemperature } from '../utils/thermalZoneOrdering';
import { TEMPERATURE_LEVEL_KEYS } from '../utils/temperatureThresholds';
import styles from './LocationCard.module.css';
import PolypbaseIcon from './PolypbaseIcon';
import TemperatureSparkline from './TemperatureSparkline';

function dateMilliseconds(value?: string) {
  const timestamp = value ? Date.parse(value) : NaN;
  return Number.isFinite(timestamp) ? timestamp : null;
}

export default function LocationCard({
  zone,
  target,
  onOpenZone,
  number,
  t,
}: {
  zone: ThermalZone;
  target: number | null;
  onOpenZone: (id: number) => void;
  number: Intl.NumberFormat;
  t: Translator;
}) {
  const id = useId();
  const monitoring = zone.thermal_monitoring;
  const mean = monitoring?.mean_temperature_c ?? null;
  const level = monitoring?.deviation_level ?? null;
  const hasCurve = monitoring && mean !== null && monitoring.series.length > 0;
  const levelId = hasCurve && level ? `${id}-level` : undefined;
  const description = [`${id}-readings`, levelId, `${id}-facts`]
    .filter(Boolean)
    .join(' ');
  const salinity = parseZoneTemperature(zone.latest_salinity?.salinity_psu);
  const { capacity, box_count: used } = zone;
  const percentage =
    capacity === null
      ? 0
      : capacity === 0
        ? 100
        : Math.min(100, (used / capacity) * 100);
  const temperature = (value: number | null) =>
    value === null ? '—' : `${number.format(value)} °C`;

  return (
    <article className={styles.card}>
      <button
        className={styles.body}
        type="button"
        aria-labelledby={`${id}-name`}
        aria-describedby={description}
        onClick={() => onOpenZone(zone.id)}
      >
        <span className={styles.heading}>
          <span className={styles.identity}>
            <strong id={`${id}-name`} className={styles.name} title={zone.name}>
              {zone.name}
            </strong>
            <small
              className={styles.institution}
              title={zone.organization.name}
            >
              {zone.organization.name}
            </small>
          </span>
          <PolypbaseIcon
            name="chevron-right"
            size={18}
            className={styles.arrow}
          />
        </span>
        <span id={`${id}-readings`} className={styles.metrics}>
          <span className={styles.metric}>
            <small className={styles.label}>
              {t('zonesMeanTemperature4h')}
            </small>
            <strong className={styles.mean}>{temperature(mean)}</strong>
          </span>
          <span className={styles.metric}>
            <small className={styles.label}>{t('targetTemperature')}</small>
            <strong className={styles.setpoint}>{temperature(target)}</strong>
          </span>
        </span>
        {hasCurve && (
          <>
            <TemperatureSparkline
              className={styles.sparkline}
              height={44}
              series={monitoring.series}
              target={target}
              level={level}
              windowStartMs={dateMilliseconds(monitoring.window_start)}
              windowEndMs={dateMilliseconds(monitoring.window_end)}
            />
            {level && (
              <span id={levelId} className="sr-only">
                {t(TEMPERATURE_LEVEL_KEYS[level])}
              </span>
            )}
          </>
        )}
        <span
          id={`${id}-facts`}
          className={`${styles.metrics} ${styles.facts}`}
        >
          <span className={styles.metric}>
            <small className={styles.label}>{t('zoneSalinity')}</small>
            <strong>
              {salinity === null ? '—' : `${number.format(salinity)} PSU`}
            </strong>
          </span>
          <span className={styles.metric}>
            <span className={styles.occupancyHeading}>
              <small className={styles.label}>{t('zoneOccupancy')}</small>
              <strong className={styles.count}>
                {capacity === null ? used : `${used} / ${capacity}`}
              </strong>
            </span>
            {capacity !== null && (
              <span className={styles.track} aria-hidden="true">
                <span style={{ inlineSize: `${percentage}%` }} />
              </span>
            )}
          </span>
        </span>
      </button>
    </article>
  );
}
