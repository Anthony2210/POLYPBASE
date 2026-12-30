import { useEffect, useRef, useState } from 'react';

import { FAMILY_CHART_BATCH_SIZE, loadFamilyCharts } from '../api/familyCharts';
import type { FamilyChartBox, FamilyChartsResponse } from '../types';

export type FamilyChartsState = {
  boxes: ReadonlyMap<number, FamilyChartBox>;
  temperaturesByZone: FamilyChartsResponse['temperatures_by_zone'];
  historyEndDate: string | null;
  failed: boolean;
  retry: () => void;
};

/**
 * Chart inputs of the displayed family boxes, loaded once per box in server
 * batches. Boxes revealed later are fetched when they appear.
 */
export function useFamilyCharts(
  rootBoxId: number,
  boxIds: readonly number[],
): FamilyChartsState {
  const [boxes, setBoxes] = useState<ReadonlyMap<number, FamilyChartBox>>(
    () => new Map(),
  );
  const [temperaturesByZone, setTemperaturesByZone] = useState<
    FamilyChartsResponse['temperatures_by_zone']
  >({});
  const [historyEndDate, setHistoryEndDate] = useState<string | null>(null);
  const [failed, setFailed] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const loaded = useRef(boxes);
  loaded.current = boxes;
  const requested = boxIds.join(',');

  // biome-ignore lint/correctness/useExhaustiveDependencies: The joined ids and the retry count are the request identity.
  useEffect(() => {
    const missing = requested
      .split(',')
      .filter(Boolean)
      .map(Number)
      .filter((id) => !loaded.current.has(id));
    if (!missing.length) return undefined;
    const controller = new AbortController();
    setFailed(false);
    void (async () => {
      try {
        for (
          let index = 0;
          index < missing.length;
          index += FAMILY_CHART_BATCH_SIZE
        ) {
          const batch = await loadFamilyCharts(
            rootBoxId,
            missing.slice(index, index + FAMILY_CHART_BATCH_SIZE),
            controller.signal,
          );
          if (controller.signal.aborted) return;
          setTemperaturesByZone((current) => ({
            ...current,
            ...batch.temperatures_by_zone,
          }));
          setHistoryEndDate(batch.history_end_date);
          setBoxes((current) => {
            const next = new Map(current);
            for (const box of batch.results) next.set(box.id, box);
            return next;
          });
        }
      } catch {
        if (!controller.signal.aborted) setFailed(true);
      }
    })();
    return () => controller.abort();
  }, [rootBoxId, requested, attempt]);

  return {
    boxes,
    temperaturesByZone,
    historyEndDate,
    failed,
    retry: () => setAttempt((count) => count + 1),
  };
}
