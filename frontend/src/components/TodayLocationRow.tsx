import { getLanguageLocale, type Translator } from '../i18n';
import { followEntityLink } from '../utils/entityLink';
import { createOneDecimalFormatter } from '../utils/environmentFormat';
import {
  getDecimalSeparator,
  TEMPERATURE_LEVEL_KEYS,
  type TemperatureLevel,
} from '../utils/temperatureThresholds';
import PolypbaseIcon from './PolypbaseIcon';
import TemperatureSparkline from './TemperatureSparkline';
import styles from './TodayLocationRow.module.css';

export type TodayBox = {
  id: number;
  global_code: string;
  thermal_zone: { id: number; name: string } | null;
  status: 'due_today' | 'recorded';
};

export type ZoneThermalMonitoringSummary = {
  zone_id: number;
  mean_temperature_c: number | null;
  target_temperature_c: string | null;
  rounded_deviation_c: string | null;
  deviation_level: TemperatureLevel | null;
  series: [number, number][];
};

export type TodayLocation = {
  zone: TodayBox['thermal_zone'];
  boxes: TodayBox[];
  monitoring: ZoneThermalMonitoringSummary | null;
  windowStartMs: number | null;
  windowEndMs: number | null;
};

const LEVEL_CLASS: Record<TemperatureLevel, string> = {
  normal: styles.levelNormal,
  watch: styles.levelWatch,
  out: styles.levelOut,
};

function formatMeanTemperature(value: number, locale: string) {
  return `${createOneDecimalFormatter(locale).format(value)} °C`;
}

function formatSetpointTemperature(raw: string, locale: string) {
  const numeric = Number(raw);
  if (!Number.isFinite(numeric)) return `${raw} °C`;
  const formatted = new Intl.NumberFormat(locale, {
    minimumFractionDigits: 0,
    maximumFractionDigits: 1,
  }).format(numeric);
  return `${formatted} °C`;
}

/**
 * Display the server's exact rounded deviation string without ever rounding on
 * the client. Only localizes the decimal separator and applies a display sign.
 */
export function formatServerRoundedDeviation(raw: string, locale: string) {
  const trimmed = raw.trim();
  const negative = trimmed.startsWith('-');
  const unsigned =
    negative || trimmed.startsWith('+') ? trimmed.slice(1) : trimmed;
  const isZero = Number(unsigned) === 0;
  const sign = isZero ? '' : negative ? '−' : '+';
  const separator = getDecimalSeparator(locale);
  const localized = unsigned.replace('.', separator);
  return `${sign}${localized} °C`;
}

export default function TodayLocationRow({
  location,
  onOpenZone,
  t,
}: {
  location: TodayLocation;
  onOpenZone: (id: number) => void;
  t: Translator;
}) {
  const { boxes, monitoring, windowEndMs, windowStartMs, zone } = location;
  const locale = getLanguageLocale(t.language);
  const name = zone?.name ?? t('noZone');
  const recorded = boxes.filter((box) => box.status === 'recorded').length;
  const total = boxes.length;
  const isComplete = recorded === total;

  const mean = monitoring?.mean_temperature_c ?? null;
  const targetRaw = monitoring?.target_temperature_c ?? null;
  const targetNumeric =
    targetRaw !== null && Number.isFinite(Number(targetRaw))
      ? Number(targetRaw)
      : null;
  const roundedDeviation = monitoring?.rounded_deviation_c ?? null;
  const level = monitoring?.deviation_level ?? null;
  const series = monitoring?.series ?? [];
  const hasMean = mean !== null;
  const levelClass = level ? LEVEL_CLASS[level] : '';

  const content = (
    <>
      <span className={styles.name}>{name}</span>

      <span className={styles.progress}>
        <span className={styles.count} aria-hidden="true">
          {recorded} / {total}
        </span>
        {/* biome-ignore lint/a11y/useSemanticElements: Custom thin progress bar styled with design tokens. */}
        <span
          className={styles.track}
          role="meter"
          aria-label={t('pilotageGaugeLabel').replace('{location}', name)}
          aria-valuemin={0}
          aria-valuemax={total}
          aria-valuenow={recorded}
          aria-valuetext={`${recorded} / ${total}`}
        >
          {recorded > 0 ? (
            <span
              className={styles.fill}
              style={{ inlineSize: `${(100 * recorded) / total}%` }}
            />
          ) : null}
        </span>
      </span>

      <span className={styles.thermal}>
        {hasMean ? (
          <>
            <span className={styles.mean}>
              {formatMeanTemperature(mean, locale)}
            </span>
            {targetRaw !== null ? (
              <span className={styles.subline}>
                <span className={styles.target}>
                  {t('targetTemperature')}{' '}
                  {formatSetpointTemperature(targetRaw, locale)}
                </span>
                {roundedDeviation !== null ? (
                  <span className={`${styles.deviation} ${levelClass}`}>
                    {formatServerRoundedDeviation(roundedDeviation, locale)}
                    {level ? (
                      <span className="sr-only">
                        {' '}
                        ({t(TEMPERATURE_LEVEL_KEYS[level])})
                      </span>
                    ) : null}
                  </span>
                ) : null}
              </span>
            ) : null}
          </>
        ) : (
          <>
            <span className={styles.unavailable}>
              {t('pilotageTempUnavailable')}
            </span>
            <span className={styles.subline}>
              {t('pilotageTempNoReadings4h')}
            </span>
          </>
        )}
      </span>

      <TemperatureSparkline
        series={hasMean ? series : []}
        target={hasMean ? targetNumeric : null}
        level={hasMean ? level : null}
        windowStartMs={windowStartMs}
        windowEndMs={windowEndMs}
      />

      {zone ? (
        <PolypbaseIcon
          name="chevron-right"
          size={16}
          className={styles.chevron}
        />
      ) : (
        <span className={styles.chevronSlot} aria-hidden="true" />
      )}
    </>
  );

  if (!zone) {
    return (
      <div
        className={`${styles.row} ${styles.staticRow}`}
        data-complete={isComplete}
      >
        {content}
      </div>
    );
  }

  return (
    <a
      className={styles.row}
      href={`/zones/${zone.id}`}
      onClick={(event) => followEntityLink(event, () => onOpenZone(zone.id))}
      data-complete={isComplete}
      data-level={level ?? undefined}
    >
      {content}
    </a>
  );
}
