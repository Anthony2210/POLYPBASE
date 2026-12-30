import type { FamilyChartsResponse } from '../types';
import { apiGet } from './client';

/** Largest batch the server accepts, as for the Overview chart batches. */
export const FAMILY_CHART_BATCH_SIZE = 48;

export function loadFamilyCharts(
  rootBoxId: number,
  boxIds: readonly number[],
  signal?: AbortSignal,
) {
  const query = new URLSearchParams({ box_ids: boxIds.join(',') });
  return apiGet<FamilyChartsResponse>(
    `/api/boxes/${rootBoxId}/lineage/charts/?${query}`,
    { signal },
  );
}
