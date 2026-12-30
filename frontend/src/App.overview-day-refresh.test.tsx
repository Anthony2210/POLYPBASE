import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
} from '@testing-library/react';
import { StrictMode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import App from './App';

const demoProfile = {
  id: 1,
  email: 'lab@example.org',
  first_name: 'Alice',
  last_name: 'Labo',
  interface_language: 'fr',
  is_superuser: false,
  active_organization: { id: 1, name: 'Labo Demo' },
  memberships: [
    {
      id: 1,
      role: 'admin',
      is_active: true,
      is_responsable: true,
      organization: { id: 1, name: 'Labo Demo' },
    },
  ],
};

// The Overview page projection the server returns for a given day.
function overviewPage(referenceDate: string, anomalies: number) {
  return {
    months: 3,
    history_start_date: '2026-09-15',
    history_end_date: referenceDate,
    complete_history: true,
    planning: {
      reference_date: referenceDate,
      current_week: '2026-W51',
      previous_week: '2026-W50',
      counters: { to_record: 1, done: 0, anomalies },
    },
    results: [],
  };
}

// The real apiGet de-duplicates concurrent GETs of the same path, so the tests
// stub the network (fetch) rather than apiGet itself.
function mockFetch(overview: () => unknown) {
  const fetchMock = vi.fn((input: RequestInfo | URL) => {
    const path = typeof input === 'string' ? input : String(input);
    if (path === '/api/auth/session/')
      return Promise.resolve(Response.json({ demo_mode: false }));
    if (path === '/api/profile/')
      return Promise.resolve(Response.json(demoProfile));
    if (path.startsWith('/api/thermal-zones/'))
      return Promise.resolve(Response.json({ results: [], next: null }));
    if (path === '/api/dashboard/')
      return Promise.resolve(Response.json({ recent_accesses: [] }));
    if (path.startsWith('/api/overview/active-boxes/'))
      return Promise.resolve(Response.json(overview()));
    return Promise.resolve(Response.json({ results: [], next: null }));
  });
  vi.stubGlobal('fetch', fetchMock);
  return fetchMock;
}

function overviewRequests(fetchMock: ReturnType<typeof vi.fn>) {
  return fetchMock.mock.calls.filter(([input]) =>
    String(input).startsWith('/api/overview/active-boxes/'),
  );
}

async function renderOverview(app = <App />) {
  await act(async () => {
    render(app);
  });
  // Wait for the lazy route to commit without racing the DOM polling timeout.
  await act(async () => {
    await vi.dynamicImportSettled();
  });
}

describe('Overview day-change refresh', () => {
  beforeEach(() => {
    window.history.replaceState(null, '', '/overview');
    window.localStorage.setItem('polypbase.activeOrganizationId', '1');
    Object.defineProperty(window, 'matchMedia', {
      writable: true,
      value: vi.fn().mockImplementation((query: string) => ({
        matches:
          query.includes('min-width: 1024px') ||
          query.includes('hover: hover') ||
          query.includes('pointer: fine'),
        media: query,
        onchange: null,
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
        addListener: vi.fn(),
        removeListener: vi.fn(),
        dispatchEvent: vi.fn(),
      })),
    });
    // jsdom starts hidden; the tablet scenario is a visible page waking up.
    Object.defineProperty(document, 'visibilityState', {
      configurable: true,
      get: () => 'visible',
    });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.clearAllMocks();
    vi.useRealTimers();
    window.localStorage.removeItem('polypbase.activeOrganizationId');
    window.history.replaceState(null, '', '/');
  });

  it('reads the Overview once on the first load under StrictMode', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date(2026, 11, 15, 12, 0)); // Tuesday 2026-12-15
    const fetchMock = mockFetch(() => overviewPage('2026-12-15', 0));

    await renderOverview(
      <StrictMode>
        <App />
      </StrictMode>,
    );

    screen.getByRole('button', { name: 'Anomalies: 0' });
    expect(overviewRequests(fetchMock)).toHaveLength(1);
  });

  it('refreshes the Overview in the background when the app becomes visible on a new day', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date(2026, 11, 15, 12, 0)); // Tuesday 2026-12-15

    let overviewFetches = 0;
    const fetchMock = mockFetch(() => {
      overviewFetches += 1;
      return overviewFetches === 1
        ? overviewPage('2026-12-15', 0)
        : overviewPage('2026-12-16', 1);
    });

    await renderOverview();

    // Tuesday's counters are on screen.
    const tuesdayAnomalies = screen.getByRole('button', {
      name: 'Anomalies: 0',
    });
    expect(overviewRequests(fetchMock)).toHaveLength(1);

    // The tablet wakes up on Wednesday.
    vi.setSystemTime(new Date(2026, 11, 16, 8, 0));
    await act(async () => {
      document.dispatchEvent(new Event('visibilitychange'));
    });

    await waitFor(() => expect(overviewRequests(fetchMock)).toHaveLength(2));
    const wednesdayAnomalies = await screen.findByRole('button', {
      name: 'Anomalies: 1',
    });
    // The counters update in place: the refresh does not remount the view.
    expect(wednesdayAnomalies).toBe(tuesdayAnomalies);
    // The background refresh keeps the current content on screen.
    expect(document.querySelector('.page-loader-overview')).toBeNull();
  });

  it('keeps the Overview filters across a day-change refresh', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date(2026, 11, 15, 12, 0)); // Tuesday 2026-12-15

    let overviewFetches = 0;
    const fetchMock = mockFetch(() => {
      overviewFetches += 1;
      return overviewFetches === 1
        ? overviewPage('2026-12-15', 0)
        : overviewPage('2026-12-16', 1);
    });

    await renderOverview();
    screen.getByRole('button', { name: 'Anomalies: 0' });

    const search = screen.getByRole('searchbox') as HTMLInputElement;
    fireEvent.change(search, { target: { value: 'DEMO' } });
    expect(search.value).toBe('DEMO');

    // The new reference date must not remount the view and reset its state.
    vi.setSystemTime(new Date(2026, 11, 16, 8, 0));
    await act(async () => {
      document.dispatchEvent(new Event('visibilitychange'));
    });
    await waitFor(() => expect(overviewRequests(fetchMock)).toHaveLength(2));

    const refreshedSearch = screen.getByRole('searchbox') as HTMLInputElement;
    expect(refreshedSearch).toBe(search);
    expect(refreshedSearch.value).toBe('DEMO');
  });

  it('does not refresh while the local day is unchanged', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date(2026, 11, 15, 12, 0)); // Tuesday 2026-12-15
    const fetchMock = mockFetch(() => overviewPage('2026-12-15', 0));

    await renderOverview();
    screen.getByRole('button', { name: 'Anomalies: 0' });
    expect(overviewRequests(fetchMock)).toHaveLength(1);

    // Same day: waking up must not poll the server again.
    vi.setSystemTime(new Date(2026, 11, 15, 18, 0));
    await act(async () => {
      document.dispatchEvent(new Event('visibilitychange'));
      window.dispatchEvent(new Event('focus'));
    });
    expect(overviewRequests(fetchMock)).toHaveLength(1);
  });
});
