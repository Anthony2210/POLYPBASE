import { act, renderHook, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { useOverviewSession } from './useOverviewSession';

const path = '/api/overview/active-boxes/?planning_only=1&projection=page';
const date = '2026-12-10';
const response = (done: number) =>
  Response.json({
    months: 3,
    history_start_date: '2026-09-10',
    history_end_date: date,
    complete_history: true,
    planning: {
      reference_date: date,
      counters: { done, anomalies: 0, to_record: 0 },
    },
    results: [],
  });

function setup() {
  const requests: {
    signal: AbortSignal;
    complete: (result: Response) => void;
  }[] = [];
  vi.stubGlobal(
    'fetch',
    vi.fn((url: string, options: RequestInit) => {
      if (url === '/api/institution/settings/')
        return Promise.resolve(Response.json({ time_zone: 'Europe/Paris' }));
      if (url !== path || !options.signal)
        throw new Error('Unexpected request');
      const signal = options.signal;
      return new Promise<Response>((complete) =>
        requests.push({ signal, complete }),
      );
    }),
  );
  let generation = 1;
  const onPage = vi.fn();
  const onError = vi.fn(async () => false);
  const initialProps = {
    active: true,
    scope: 'account:1' as string | null,
    current: () => generation === 1,
  };
  const hook = renderHook(
    ({ active, scope, current }) =>
      useOverviewSession({
        path,
        active,
        scope,
        onPage,
        onError,
        generationIsCurrent: current,
      }),
    { initialProps },
  );
  return {
    ...hook,
    onPage,
    onError,
    requests,
    initialProps,
    replaceGeneration: () => {
      generation += 1;
    },
  };
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date(`${date}T11:00:00Z`));
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

it('keeps a snapshot on return, reports failure and replaces it only with a server reply', async () => {
  const h = setup();
  await waitFor(() => expect(h.requests).toHaveLength(1));
  await act(async () => h.requests[0].complete(response(0)));
  const snapshot = h.result.current.memory.page;
  expect(snapshot?.planning.counters.done).toBe(0);
  h.rerender({ ...h.initialProps, active: false });
  h.rerender(h.initialProps);
  await waitFor(() => expect(h.requests).toHaveLength(2));
  expect(h.result.current.memory.page).toBe(snapshot);
  expect(h.result.current.status).toBe('checking');
  await act(async () =>
    h.requests[1].complete(Response.json({}, { status: 503 })),
  );
  expect(h.result.current.status).toBe('failed');
  expect(h.result.current.memory.page).toBe(snapshot);
  await act(async () => h.result.current.retry());
  await act(async () => h.requests[2].complete(response(1)));
  expect(h.result.current.status).toBe('fresh');
  expect(h.result.current.memory.page?.planning.counters.done).toBe(1);
});

it.each([200, 403])(
  'ignores a late %i after changing institution during a read',
  async (status) => {
    const h = setup();
    await waitFor(() => expect(h.requests).toHaveLength(1));
    h.result.current.memory.view.query = 'old institution';
    h.replaceGeneration();
    h.rerender({ active: true, scope: 'account:2', current: () => true });
    await waitFor(() => expect(h.requests).toHaveLength(2));
    expect(h.requests[0].signal.aborted).toBe(true);
    await act(async () =>
      h.requests[0].complete(
        status === 200 ? response(99) : Response.json({}, { status }),
      ),
    );
    expect(h.onPage).not.toHaveBeenCalled();
    expect(h.onError).not.toHaveBeenCalled();
    expect(h.result.current.memory.view.query).toBe('');
    await act(async () => h.requests[1].complete(response(2)));
    expect(h.result.current.memory.page?.planning.counters.done).toBe(2);
  },
);

it('discards the snapshot when the authenticated scope ends', async () => {
  const h = setup();
  await waitFor(() => expect(h.requests).toHaveLength(1));
  await act(async () => h.requests[0].complete(response(0)));
  h.result.current.memory.view.query = 'old session';
  h.rerender({ ...h.initialProps, scope: null, active: false });
  expect(h.result.current.memory.page).toBeNull();
  expect(h.result.current.memory.view.query).toBe('');
});

it('sees another writer on wake without a local invalidation', async () => {
  const h = setup();
  await waitFor(() => expect(h.requests).toHaveLength(1));
  await act(async () => h.requests[0].complete(response(0)));
  vi.setSystemTime(new Date(`${date}T11:03:00Z`));
  vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('visible');
  await act(async () => window.dispatchEvent(new Event('focus')));
  expect(h.result.current.status).toBe('checking');
  expect(h.result.current.memory.page?.planning.counters.done).toBe(0);
  await act(async () => h.requests[1].complete(response(1)));
  expect(h.result.current.status).toBe('fresh');
  expect(h.result.current.memory.page?.planning.counters.done).toBe(1);
  vi.restoreAllMocks();
});
