import type { OverviewBox, OverviewResponse, PlannedWeekday } from '../types';

/** One row's optimistic weekday while its save is in flight or awaiting refresh. */
export type OverviewPlanningWrite = {
  target?: PlannedWeekday | null;
  saving: boolean;
  feedback?: 'saved' | 'forbidden' | 'error';
};

export type OverviewPlanningWrites = Record<number, OverviewPlanningWrite>;

export type OverviewPlanningResult = Pick<
  OverviewBox,
  | 'id'
  | 'planned_weekday'
  | 'weekly_status'
  | 'recorded_current_week'
  | 'missed_weeks'
>;

export type OverviewPlanningPayload = {
  planning: OverviewResponse['planning'];
  results: OverviewPlanningResult[];
};

/**
 * Merge a planning refresh into the current Overview.
 *
 * A row keeps its current value when its own save is still in flight, or when a
 * newer save started after the refresh was requested: a late read must never
 * undo a newer value.
 */
export function mergeOverviewPlanning(
  overview: OverviewResponse,
  payload: OverviewPlanningPayload,
  writes: OverviewPlanningWrites,
  requestedAt: ReadonlyMap<number, number>,
  latest: ReadonlyMap<number, number>,
): OverviewResponse {
  const byId = new Map(payload.results.map((box) => [box.id, box]));
  return {
    ...overview,
    planning: payload.planning,
    results: overview.results.map((box) => {
      const write = writes[box.id];
      if (write?.saving || latest.get(box.id) !== requestedAt.get(box.id)) {
        return box;
      }
      const update = byId.get(box.id);
      return update ? { ...box, ...update } : box;
    }),
  };
}

/** Drop the overrides a completed refresh has reconciled; keep pending ones. */
export function settleOverviewPlanningWrites(
  writes: OverviewPlanningWrites,
  requestedAt: ReadonlyMap<number, number>,
  latest: ReadonlyMap<number, number>,
): OverviewPlanningWrites {
  const next: OverviewPlanningWrites = {};
  for (const [id, write] of Object.entries(writes)) {
    const boxId = Number(id);
    if (write.saving || latest.get(boxId) !== requestedAt.get(boxId)) {
      next[boxId] = write;
    } else if (write.feedback) {
      next[boxId] = { saving: false, feedback: write.feedback };
    }
  }
  return next;
}
