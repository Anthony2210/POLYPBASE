import { useEffect, useMemo, useState } from 'react';
import { apiGetResource, getOrganizationResourceSignal } from '../api/client';
import {
  missingWeeksPath,
  parseMissingWeeks,
  type MissingMeasurementWeeks,
} from '../utils/missedEntries';

/**
 * The box's missing record weeks as the server answers them for this user,
 * read only while `enabled`. A loading or failed read offers no missing week
 * and never blocks the Details tab; `refreshKey` reads them again after a
 * record or a movement changes the box.
 */
export function useMissingMeasurementWeeks(
  boxId: number | undefined,
  enabled: boolean,
  refreshKey: unknown,
): MissingMeasurementWeeks | null {
  const context = getOrganizationResourceSignal();
  const scope = useMemo(
    () => ({ boxId, enabled, refreshKey, context }),
    [boxId, enabled, refreshKey, context],
  );
  const [result, setResult] = useState<{
    scope: unknown;
    data: MissingMeasurementWeeks | null;
  } | null>(null);
  useEffect(() => {
    if (!scope.enabled || scope.boxId == null || scope.context.aborted) return;
    const boxId = scope.boxId;
    const controller = new AbortController();
    apiGetResource(missingWeeksPath(boxId), {
      signal: controller.signal,
      contextSignal: scope.context,
    })
      .then((text) => {
        const data = parseMissingWeeks(text, boxId);
        if (!controller.signal.aborted && !scope.context.aborted)
          setResult({ scope, data });
      })
      .catch(() => {
        if (!controller.signal.aborted && !scope.context.aborted)
          setResult({ scope, data: null });
      });
    return () => controller.abort();
  }, [scope]);
  // SECURITY: An answer read for another box, institution or role is never shown.
  return enabled && result?.scope === scope && !context.aborted
    ? result.data
    : null;
}
