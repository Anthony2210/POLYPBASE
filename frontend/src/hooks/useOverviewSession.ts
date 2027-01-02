import { useCallback, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { apiGet } from '../api/client';
import { decodeOverviewPageResponse } from '../api/overview';
import type { OverviewPageResponse, OverviewResponse } from '../types';
import { OverviewMemory } from '../utils/overviewMemory';
import { INSTITUTION_SETTINGS_PATH } from '../utils/temperatureThresholds';

const RECHECK_MS = 2 * 60_000;

export function useOverviewSession({
  scope,
  active,
  path,
  generationIsCurrent,
  onPage,
  onError,
}: {
  scope: string | null;
  active: boolean;
  path: string;
  generationIsCurrent: () => boolean;
  onPage: (page: OverviewResponse | null) => void;
  onError: (error: unknown, current: () => boolean) => Promise<boolean>;
}) {
  const [dayVersion, setDayVersion] = useState(0);
  // biome-ignore lint/correctness/useExhaustiveDependencies: Each scope and calendar day owns an independent cache.
  const memory = useMemo(() => new OverviewMemory(), [scope, dayVersion]);
  const calendar = useRef<{
    scope: string;
    format: Intl.DateTimeFormat;
  } | null>(null);
  const nextCycle = useRef(0);
  const rollover = useRef<{
    scope: string;
    clientDay: string | null;
    page: OverviewResponse;
    cycle: number;
  } | null>(null);
  const [check, setCheck] = useState<{
    memory: OverviewMemory;
    cycle: number;
    status: 'checking' | 'fresh' | 'failed';
  } | null>(null);
  const request = useRef<AbortController | null>(null);
  const run = useRef<(() => void) | null>(null);
  const clearDay = useCallback(() => {
    request.current?.abort();
    onPage(null);
    setDayVersion((value) => value + 1);
  }, [onPage]);

  const invalidate = useCallback((recheck = true) => {
    // There is no complete client-side dependency graph for family and historical
    // location inputs. Invalidate conservatively; only near charts will be read.
    request.current?.abort();
    setCheck(null);
    if (!recheck) return;
    const refresh = run.current;
    queueMicrotask(() => {
      if (run.current === refresh && request.current?.signal.aborted !== false)
        refresh?.();
    });
  }, []);

  useLayoutEffect(() => {
    const received = rollover.current;
    rollover.current = null;
    if (!scope) {
      calendar.current = null;
      return;
    }
    const day = () =>
      calendar.current?.scope === scope
        ? calendar.current.format.format(new Date())
        : null;
    const dayChanged = () => {
      const today = day();
      if (memory.page && today && today !== memory.clientDay) {
        clearDay();
        return true;
      }
      return false;
    };
    let lastStart = -Infinity;
    const refresh = () => {
      if (!generationIsCurrent() || dayChanged()) return;
      request.current?.abort();
      const controller = new AbortController();
      request.current = controller;
      const { signal } = controller;
      const current = () => !signal.aborted && generationIsCurrent();
      const cycle = ++nextCycle.current;
      lastStart = Date.now();
      setCheck({ memory, cycle, status: 'checking' });
      const requestedOn = day();
      const options = { signal, cache: 'no-store' as const };
      const settings =
        calendar.current?.scope === scope
          ? Promise.resolve()
          : apiGet<{ time_zone: string }>(
              INSTITUTION_SETTINGS_PATH,
              options,
            ).then(({ time_zone }) => {
              if (current())
                calendar.current = {
                  scope,
                  format: new Intl.DateTimeFormat('sv-SE', {
                    timeZone: time_zone,
                    year: 'numeric',
                    month: '2-digit',
                    day: '2-digit',
                  }),
                };
            });
      void Promise.all([settings, apiGet<OverviewPageResponse>(path, options)])
        .then(([, payload]) => {
          if (!current()) return;
          const clientDay = day();
          if (requestedOn && requestedOn !== clientDay) {
            clearDay();
            return;
          }
          const page = decodeOverviewPageResponse(payload);
          if (
            memory.page &&
            memory.page.history_end_date !== page.history_end_date
          ) {
            // Carry only the new server response across the boundary, not the
            // previous day's view, charts or zone data.
            rollover.current = { scope, clientDay, page, cycle };
            clearDay();
            return;
          }
          memory.clientDay = clientDay;
          const previousRows = new Map(
            memory.page?.results.map((box) => [box.id, box]),
          );
          page.results = page.results.map((box) => {
            const previous = previousRows.get(box.id);
            return previous && JSON.stringify(previous) === JSON.stringify(box)
              ? previous
              : box;
          });
          // Record the reading position before a server-driven regroup/re-sort.
          const inView = Array.from(
            document.querySelectorAll<HTMLElement>('[data-overview-box-id]'),
          ).find((card) => {
            const rect = card.getBoundingClientRect();
            return rect.bottom > 0 && rect.top < window.innerHeight;
          });
          const id = inView?.dataset.overviewBoxId;
          memory.anchor =
            inView && id
              ? { id, top: inView.getBoundingClientRect().top }
              : null;
          memory.page = page;
          memory.prune(new Set(page.results.map(({ id }) => id)));
          onPage(page);
          setCheck({ memory, cycle, status: 'fresh' });
        })
        .catch(async (error: unknown) => {
          if (!current()) return;
          if (await onError(error, current)) return;
          if (current()) setCheck({ memory, cycle, status: 'failed' });
        });
    };
    run.current = active ? refresh : null;
    const wake = () => {
      if (dayChanged() || document.visibilityState !== 'visible') return;
      if (active && Date.now() - lastStart >= RECHECK_MS) refresh();
    };
    const timer = window.setInterval(wake, 1000);
    window.addEventListener('focus', wake);
    document.addEventListener('visibilitychange', wake);
    if (
      active &&
      received?.scope === scope &&
      received.clientDay === day() &&
      generationIsCurrent()
    ) {
      memory.page = received.page;
      memory.clientDay = received.clientDay;
      lastStart = Date.now();
      onPage(received.page);
      setCheck({ memory, cycle: received.cycle, status: 'fresh' });
    } else if (active) {
      setCheck(null);
      if (!dayChanged())
        queueMicrotask(() => {
          if (run.current === refresh) refresh();
        });
    } else setCheck(null);
    return () => {
      request.current?.abort();
      run.current = null;
      window.clearInterval(timer);
      window.removeEventListener('focus', wake);
      document.removeEventListener('visibilitychange', wake);
    };
  }, [
    active,
    clearDay,
    generationIsCurrent,
    memory,
    onError,
    onPage,
    path,
    scope,
  ]);

  return {
    memory,
    viewKey: JSON.stringify([scope, dayVersion]),
    cycle: check?.memory === memory ? check.cycle : 0,
    status: check?.memory === memory ? check.status : 'checking',
    retry: invalidate,
  } as const;
}
