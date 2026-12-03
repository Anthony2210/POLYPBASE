import { useEffect, useMemo, useState } from 'react';

import { getOrganizationResourceSignal } from '../api/client';
import type { BoxSetpointWeek } from '../types';
import { loadTemperatureSetpoints } from '../utils/setpointTemperature';

type Result = {
  scope: unknown;
  points: BoxSetpointWeek[];
  failed: boolean;
};

// Loads the Box's zone setpoint fill once per published Box projection. The
// periods derive from stored evidence and occupancy, not the visible chart
// window, so moving the window does not refetch. `refreshKey` is the same
// projection scope as the weekly historical series: count, week or identity
// corrections change what the fill must cover.
export function useTemperatureSetpoints(
  boxId: number | undefined,
  refreshKey: unknown = '',
  load = loadTemperatureSetpoints,
) {
  const contextSignal = getOrganizationResourceSignal();
  const [attempt, setAttempt] = useState(0);
  const [result, setResult] = useState<Result | null>(null);
  const scope = useMemo(
    () => ({ boxId, refreshKey, contextSignal, attempt, load }),
    [boxId, refreshKey, contextSignal, attempt, load],
  );

  useEffect(() => {
    if (boxId == null || contextSignal.aborted) return;
    const controller = new AbortController();
    const stop = () => controller.abort();
    contextSignal.addEventListener('abort', stop, { once: true });
    load(boxId, controller.signal).then(
      (points) => {
        if (!controller.signal.aborted)
          setResult({ scope, points, failed: false });
      },
      (error: unknown) => {
        if (controller.signal.aborted) return;
        if (!(error instanceof DOMException && error.name === 'AbortError')) {
          console.warn('Failed to load box temperature setpoints.');
        }
        setResult({ scope, points: [], failed: true });
      },
    );
    return () => {
      stop();
      contextSignal.removeEventListener('abort', stop);
    };
  }, [boxId, contextSignal, load, scope]);

  // A result for another Box, projection, institution or attempt is never shown.
  const current =
    !contextSignal.aborted && result?.scope === scope ? result : null;
  return {
    points: current?.points ?? [],
    loading: boxId != null && !contextSignal.aborted && current == null,
    failed: current?.failed ?? false,
    retry: () => setAttempt((value) => value + 1),
  };
}
