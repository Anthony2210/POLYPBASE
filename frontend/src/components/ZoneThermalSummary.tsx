import { type ReactNode, useId } from 'react';

import useThermalMonitoring from '../hooks/useThermalMonitoring';
import type { Translator } from '../i18n';
import type { ThermalZone } from '../types';
import {
  formatSignedTemperature,
  formatTemperature,
} from '../utils/environmentFormat';

/**
 * Setpoint and server metrics of the last four hours, shown in the probe chart
 * header. Values come only from the thermal-monitoring snapshot: never from the
 * zone list, the chart curves or a daily aggregate.
 */
export default function ZoneThermalSummary({
  lastReading,
  t,
  zone,
}: {
  /** Content of the latest received reading; omitted for zones without collected probes. */
  lastReading?: ReactNode;
  t: Translator;
  zone: ThermalZone;
}) {
  const { data, error, isLoading, retry } = useThermalMonitoring(zone);
  const summary = data?.summary;
  const windowLabelId = useId();

  return (
    <div className="zone-thermal-summary" aria-busy={isLoading}>
      <dl className="zone-thermal-facts">
        <div>
          <dt>{t('targetTemperature')}</dt>
          <dd>{formatTemperature(data?.target_temperature_c)}</dd>
        </div>
      </dl>
      {/* biome-ignore lint/a11y/useSemanticElements: The named group contains facts, not form fields. */}
      <div
        className="zone-thermal-window"
        role="group"
        aria-labelledby={windowLabelId}
      >
        <span className="zone-thermal-window-label" id={windowLabelId}>
          {t('thermalMonitoringPeriod')}
        </span>
        <dl className="zone-thermal-facts">
          <div>
            <dt>{t('temperatureAverage')}</dt>
            <dd>{formatTemperature(summary?.mean_temperature_c)}</dd>
          </div>
          <div>
            <dt>{t('thermalMonitoringDeviation')}</dt>
            <dd>
              {summary?.target_deviation_c == null
                ? '-'
                : `${formatSignedTemperature(summary.target_deviation_c)}°C`}
            </dd>
          </div>
          <div>
            <dt>{t('thermalMonitoringExtrema')}</dt>
            <dd>
              {formatTemperature(summary?.min_temperature_c)} /{' '}
              {formatTemperature(summary?.max_temperature_c)}
            </dd>
          </div>
        </dl>
      </div>
      {lastReading ? (
        <dl className="zone-thermal-facts">
          <div>
            <dt>{t('probeLastReading')}</dt>
            <dd>{lastReading}</dd>
          </div>
        </dl>
      ) : null}
      {error ? (
        <div className="probe-series-status" role="status">
          <p>{t('temperatureRecentError')}</p>
          <button className="secondary-button" type="button" onClick={retry}>
            {t('probeRetry')}
          </button>
        </div>
      ) : null}
    </div>
  );
}
