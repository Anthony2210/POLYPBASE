import { useCallback, useEffect, useRef, useState } from 'react';

import { apiGet, ApiResourceCancelledError } from '../api/client';
import type {
  ThermalZone,
  ZoneProbeMonitoring,
  ZoneProbeReadings,
} from '../types';
import { getErrorMessage } from '../utils/errors';
import { probeMonitoringDelay } from '../utils/probeChart';

/** The page's first series read also carries the server status: reuse it once. */
export type InitialProbeRead = {
  settled: boolean;
  data: Pick<ZoneProbeReadings, 'monitoring'> | null;
};

export default function useProbeMonitoring(
  zone: ThermalZone,
  initialRead?: InitialProbeRead,
) {
  const source = zone.probe_monitoring;
  const [snapshot, setSnapshot] = useState<{
    zoneId: number;
    source: typeof source;
    reloadKey: number;
    monitoring: ZoneProbeMonitoring | undefined;
    error: string | null;
    isLoading: boolean;
  } | null>(null);
  const [reloadKey, setReloadKey] = useState(0);
  const revalidate = useCallback(() => setReloadKey((key) => key + 1), []);
  const hasCollectedProbe = source?.has_collected_probes === true;
  const current =
    snapshot?.zoneId === zone.id && snapshot.source === source
      ? snapshot
      : null;
  const initialSettled = initialRead?.settled ?? true;
  const initialMonitoring = initialRead?.data?.monitoring ?? null;
  const consumedInitial = useRef<ZoneProbeMonitoring | null>(null);

  useEffect(() => {
    if (!hasCollectedProbe || !initialSettled) return;
    let disposed = false;
    let timer: ReturnType<typeof setTimeout>;
    let controller: AbortController | null = null;
    const scope = { zoneId: zone.id, source, reloadKey };
    function publish(
      isLoading: boolean,
      error: string | null,
      monitoring?: ZoneProbeMonitoring,
    ) {
      setSnapshot((previous) => ({
        ...scope,
        isLoading,
        error,
        monitoring:
          monitoring ??
          (previous?.zoneId === zone.id && previous.source === source
            ? previous.monitoring
            : source),
      }));
    }
    async function refresh() {
      clearTimeout(timer);
      // A hidden page does not poll; becoming visible refreshes it again.
      if (document.visibilityState === 'hidden') return;
      controller?.abort();
      const request = new AbortController();
      controller = request;
      publish(true, null);
      const end = Date.now();
      const query = new URLSearchParams({
        start: new Date(end - 60 * 1000).toISOString(),
        end: new Date(end).toISOString(),
      });
      let delay = 60 * 1000;
      try {
        const response = await apiGet<ZoneProbeReadings>(
          `/api/thermal-zones/${zone.id}/probe-readings/?${query}`,
          {
            cache: 'no-store',
            signal: request.signal,
          },
        );
        if (disposed || request.signal.aborted) return;
        if (!response.monitoring)
          throw new Error('Missing probe monitoring status.');
        publish(false, null, response.monitoring);
        delay = probeMonitoringDelay(response.monitoring, Date.now());
      } catch (requestError) {
        if (
          disposed ||
          request.signal.aborted ||
          requestError instanceof ApiResourceCancelledError
        )
          return;
        publish(false, getErrorMessage(requestError));
      }
      if (!disposed && !request.signal.aborted)
        timer = setTimeout(refresh, delay);
    }
    function onVisible() {
      if (document.visibilityState === 'visible') void refresh();
    }
    if (initialMonitoring && consumedInitial.current !== initialMonitoring) {
      consumedInitial.current = initialMonitoring;
      publish(false, null, initialMonitoring);
      timer = setTimeout(
        refresh,
        probeMonitoringDelay(initialMonitoring, Date.now()),
      );
    } else {
      void refresh();
    }
    globalThis.addEventListener('focus', onVisible);
    document.addEventListener('visibilitychange', onVisible);
    return () => {
      disposed = true;
      clearTimeout(timer);
      controller?.abort();
      globalThis.removeEventListener('focus', onVisible);
      document.removeEventListener('visibilitychange', onVisible);
    };
  }, [
    hasCollectedProbe,
    initialMonitoring,
    initialSettled,
    reloadKey,
    source,
    zone.id,
  ]);

  return {
    monitoring: current?.monitoring ?? source,
    error: current?.error ?? null,
    // Cached status can be retained for context, but cannot authorize a write while revalidating.
    isLoading:
      hasCollectedProbe &&
      (!initialSettled ||
        current?.reloadKey !== reloadKey ||
        current.isLoading),
    revalidate,
  };
}
