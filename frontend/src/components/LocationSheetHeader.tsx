import { ArrowLeft } from 'lucide-react';
import { type ReactNode, useCallback, useState } from 'react';
import { createPortal } from 'react-dom';
import { useAnchoredPopover } from '../hooks/useAnchoredPopover';
import useLiveWindowEnd from '../hooks/useLiveWindowEnd';
import type { Translator } from '../i18n';
import type {
  LocationProbeAssignment,
  LocationSheetMonitoring,
  ThermalZone,
} from '../types';
import { getDocumentLocale, getProbeElapsedTime } from '../utils/dateFormat';
import { createOneDecimalFormatter } from '../utils/environmentFormat';
import { TEMPERATURE_LEVEL_KEYS } from '../utils/temperatureThresholds';
import { parseZoneTemperature } from '../utils/thermalZoneOrdering';
import boxStyles from './BoxHeader.module.css';
import styles from './LocationSheetHeader.module.css';
import { RowActionMenu, type RowActionMenuItem } from './RowActionMenu';

type SheetAction = 'boxes' | 'rename' | 'probes';
const missing = '—';

export function formatLocationReading(
  value: number | string | null | undefined,
  unit: string,
  number: Intl.NumberFormat,
) {
  const parsed = parseZoneTemperature(value);
  return parsed === null ? missing : `${number.format(parsed)} ${unit}`;
}

export function formatLocationProbeAge(
  value: string | null,
  now: number,
  t: Translator,
) {
  const age = getProbeElapsedTime(value, now);
  if (!age) return missing;
  const key =
    age.unit === 'minute'
      ? 'probeElapsedMinutes'
      : age.unit === 'hour'
        ? 'probeElapsedHours'
        : 'probeElapsedDays';
  return t(key).replace('{count}', String(age.count));
}

function ProbeSummary({
  probes,
  desktop,
  t,
}: {
  probes: LocationProbeAssignment[];
  desktop: boolean;
  t: Translator;
}) {
  const now = useLiveWindowEnd(60_000, probes.length > 0);
  const [open, setOpen] = useState(false);
  const close = useCallback(() => setOpen(false), []);
  const { anchorRef, panelRef, position, id } =
    useAnchoredPopover<HTMLButtonElement>(open && !desktop, close);
  if (probes.length === 0) return missing;
  const detail = probes
    .map(
      (probe) =>
        `${probe.code} (${formatLocationProbeAge(probe.last_reading_at, now, t)})`,
    )
    .join(', ');
  if (desktop) return detail;
  const latest = probes.reduce<string | null>((value, probe) => {
    const timestamp = probe.last_reading_at;
    if (!timestamp || !Number.isFinite(Date.parse(timestamp))) return value;
    return value === null || Date.parse(timestamp) > Date.parse(value)
      ? timestamp
      : value;
  }, null);
  return (
    <>
      <button
        ref={anchorRef}
        className={`text-button ${styles.probeTrigger}`}
        type="button"
        aria-expanded={open}
        aria-controls={open ? id : undefined}
        aria-label={`${t('probes')}: ${probes.length} (${formatLocationProbeAge(latest, now, t)})`}
        onPointerEnter={(event) => {
          if (event.pointerType === 'mouse') setOpen(true);
        }}
        onPointerLeave={(event) => {
          if (event.pointerType === 'mouse') close();
        }}
        onBlur={close}
        onClick={() => setOpen((value) => !value)}
      >
        {probes.length} ({formatLocationProbeAge(latest, now, t)})
      </button>
      {open &&
        createPortal(
          <div
            className={`anchored-popover ${styles.probePopover}`}
            ref={panelRef}
            id={id}
            style={position}
          >
            {detail}
          </div>,
          document.body,
        )}
    </>
  );
}

export default function LocationSheetHeader({
  zone,
  boxCount,
  monitoring,
  probes,
  desktop,
  canWrite,
  canManage,
  temperatureAction,
  onSalinity,
  onBack,
  onAction,
  t,
}: {
  zone: ThermalZone;
  boxCount: number;
  monitoring: LocationSheetMonitoring | null;
  probes: LocationProbeAssignment[];
  desktop: boolean;
  canWrite: boolean;
  canManage: boolean;
  temperatureAction: ReactNode;
  onSalinity: (() => void) | null;
  onBack: () => void;
  onAction: (action: SheetAction) => void;
  t: Translator;
}) {
  const number = createOneDecimalFormatter(getDocumentLocale());
  const temperature = (value: string | number | null | undefined) =>
    formatLocationReading(value, '°C', number);
  const level = monitoring?.deviation_level;
  const deviation = monitoring?.rounded_deviation_c;
  const boxesLabel = t('zoneSheetViewBoxes');
  const items: RowActionMenuItem<SheetAction>[] = [
    { action: 'boxes', label: boxesLabel },
  ];
  if (canManage && desktop)
    items.push(
      { action: 'rename', label: t('zoneSheetRename') },
      { action: 'probes', label: t('zoneSheetManageProbes') },
    );
  function metric(label: string, value: ReactNode) {
    return (
      <div className={boxStyles.field}>
        <dt className={boxStyles.label}>{label}</dt>
        <dd className={boxStyles.value}>{value}</dd>
      </div>
    );
  }
  return (
    <header className={`${boxStyles.header} ${styles.header}`}>
      <button
        type="button"
        className={`text-button ${styles.back}`}
        onClick={onBack}
      >
        <ArrowLeft size={18} aria-hidden="true" />
        {t('zones')}
      </button>
      <div className={styles.heading}>
        <div className="zone-sheet-title">
          <h2 className={styles.title}>{zone.name}</h2>
          <p className={styles.institution}>{zone.organization.name}</p>
        </div>
        <div className={styles.actions}>
          {canWrite ? (
            <>
              {temperatureAction}
              <button
                type="button"
                className="secondary-button"
                onClick={onSalinity ?? undefined}
                disabled={onSalinity === null}
              >
                {t('zoneSheetRecordSalinity')}
              </button>
              <span className={boxStyles.more}>
                <RowActionMenu
                  orientation="horizontal"
                  ariaLabel={t('boxHeaderMoreActions')}
                  actions={items}
                  onAction={onAction}
                />
              </span>
            </>
          ) : (
            <button
              type="button"
              className="secondary-button"
              onClick={() => onAction('boxes')}
            >
              {boxesLabel}
            </button>
          )}
        </div>
      </div>
      <dl className={styles.metrics}>
        {metric(
          t('zoneSheetMeanTemperature'),
          temperature(monitoring?.mean_temperature_c),
        )}
        {metric(t('targetTemperature'), temperature(zone.target_temperature_c))}
        {metric(
          t('zoneSheetDeviation'),
          deviation != null && level ? (
            <>
              <span className={styles[level]}>{temperature(deviation)}</span>{' '}
              <span className={styles.level}>
                [{t(TEMPERATURE_LEVEL_KEYS[level])}]
              </span>
            </>
          ) : (
            missing
          ),
        )}
        {metric(
          t('boxes'),
          zone.capacity == null ? boxCount : `${boxCount} / ${zone.capacity}`,
        )}
        {metric(
          t('zoneSalinity'),
          formatLocationReading(
            zone.latest_salinity?.salinity_psu,
            'PSU',
            number,
          ),
        )}
        {metric(
          t('probes'),
          <ProbeSummary
            key={String(desktop)}
            desktop={desktop}
            probes={probes}
            t={t}
          />,
        )}
      </dl>
    </header>
  );
}
