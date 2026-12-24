import { useEffect, useMemo, useState } from 'react';
import { apiGetResource, getOrganizationResourceSignal } from '../api/client';
import {
  parseRepairList,
  repairsPath,
  type InactiveStatusRepairEvent,
} from '../utils/inactiveStatusRepair';

export type InactiveStatusRepairsState = {
  events: InactiveStatusRepairEvent[];
  loading: boolean;
  failed: boolean;
};

/**
 * The box's repairable lifecycle events, read only while `enabled`.
 *
 * PERF: Each listed option is a full server plan, so the caller enables this
 * only for an Admin on desktop with the Details tab open. A loading or failed
 * list simply offers no repair; it never blocks the Details tab.
 */
export function useInactiveStatusRepairs(
  boxId: number | undefined,
  enabled: boolean,
  refreshKey: unknown,
): InactiveStatusRepairsState {
  const context = getOrganizationResourceSignal();
  const scope = useMemo(
    () => ({ boxId, enabled, refreshKey, context }),
    [boxId, enabled, refreshKey, context],
  );
  const [result, setResult] = useState<{
    scope: unknown;
    events: InactiveStatusRepairEvent[];
    failed: boolean;
  } | null>(null);
  useEffect(() => {
    if (!scope.enabled || scope.boxId == null || scope.context.aborted) return;
    const controller = new AbortController();
    apiGetResource(repairsPath(scope.boxId), {
      signal: controller.signal,
      contextSignal: scope.context,
    })
      .then((text) => {
        const events = parseRepairList(text);
        if (!controller.signal.aborted && !scope.context.aborted)
          setResult({ scope, events, failed: false });
      })
      .catch(() => {
        if (!controller.signal.aborted && !scope.context.aborted)
          setResult({ scope, events: [], failed: true });
      });
    return () => controller.abort();
  }, [scope]);
  // SECURITY: A result read for another box, institution or role is never shown.
  const current =
    enabled && result?.scope === scope && !context.aborted ? result : null;
  return {
    events: current?.events ?? [],
    loading: enabled && boxId != null && !context.aborted && current == null,
    failed: current?.failed ?? false,
  };
}
