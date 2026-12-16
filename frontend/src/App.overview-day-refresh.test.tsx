import { act, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import App from './App';

const apiMocks = vi.hoisted(() => ({
  apiGet: vi.fn(),
  apiPost: vi.fn(),
  apiPatch: vi.fn(),
  apiDelete: vi.fn(),
  apiDownload: vi.fn(),
  apiEnsureCsrfCookie: vi.fn(),
  getStoredActiveOrganizationId: vi.fn(() => 1),
  setActiveOrganizationContext: vi.fn(),
  invalidateInFlightGet: vi.fn(),
  getOrganizationResourceSignal: vi.fn(() => new AbortController().signal),
}));

vi.mock('./api/client', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./api/client')>();
  return {
    ...actual,
    apiGet: apiMocks.apiGet,
    apiPost: apiMocks.apiPost,
    apiPatch: apiMocks.apiPatch,
    apiDelete: apiMocks.apiDelete,
    apiDownload: apiMocks.apiDownload,
    apiEnsureCsrfCookie: apiMocks.apiEnsureCsrfCookie,
    getStoredActiveOrganizationId: apiMocks.getStoredActiveOrganizationId,
    setActiveOrganizationContext: apiMocks.setActiveOrganizationContext,
    invalidateInFlightGet: apiMocks.invalidateInFlightGet,
    getOrganizationResourceSignal: apiMocks.getOrganizationResourceSignal,
  };
});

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

function mockApi(overview: () => Promise<unknown>) {
  apiMocks.apiEnsureCsrfCookie.mockResolvedValue({ detail: 'ok' });
  apiMocks.apiGet.mockImplementation((path: string) => {
    if (path === '/api/auth/session/')
      return Promise.resolve({ demo_mode: false });
    if (path === '/api/profile/') return Promise.resolve(demoProfile);
    if (path.startsWith('/api/thermal-zones/'))
      return Promise.resolve({ results: [], next: null });
    if (path === '/api/dashboard/')
      return Promise.resolve({ recent_accesses: [] });
    if (path.startsWith('/api/overview/active-boxes/')) return overview();
    return Promise.resolve({});
  });
}

describe('Overview day-change refresh', () => {
  beforeEach(() => {
    window.history.replaceState(null, '', '/overview');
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
    vi.clearAllMocks();
    vi.useRealTimers();
    window.history.replaceState(null, '', '/');
  });

  it('refreshes the Overview in the background when the app becomes visible on a new day', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date(2026, 11, 15, 12, 0)); // Tuesday 2026-12-15

    let overviewFetches = 0;
    mockApi(() => {
      overviewFetches += 1;
      return Promise.resolve(
        overviewFetches === 1
          ? overviewPage('2026-12-15', 0)
          : overviewPage('2026-12-16', 1),
      );
    });

    render(<App />);

    // Tuesday's counters are on screen.
    const tuesdayAnomalies = await screen.findByRole('button', {
      name: 'Anomalies: 0',
    });
    expect(overviewFetches).toBe(1);

    // The tablet wakes up on Wednesday.
    vi.setSystemTime(new Date(2026, 11, 16, 8, 0));
    await act(async () => {
      document.dispatchEvent(new Event('visibilitychange'));
    });

    await waitFor(() => expect(overviewFetches).toBe(2));
    const wednesdayAnomalies = await screen.findByRole('button', {
      name: 'Anomalies: 1',
    });
    expect(wednesdayAnomalies).not.toBe(tuesdayAnomalies);
    // The background refresh keeps the current content on screen.
    expect(document.querySelector('.page-loader-overview')).toBeNull();
  });

  it('does not refresh while the local day is unchanged', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date(2026, 11, 15, 12, 0)); // Tuesday 2026-12-15

    let overviewFetches = 0;
    mockApi(() => {
      overviewFetches += 1;
      return Promise.resolve(overviewPage('2026-12-15', 0));
    });

    render(<App />);
    await screen.findByRole('button', { name: 'Anomalies: 0' });
    expect(overviewFetches).toBe(1);

    // Same day: waking up must not poll the server again.
    vi.setSystemTime(new Date(2026, 11, 15, 18, 0));
    await act(async () => {
      document.dispatchEvent(new Event('visibilitychange'));
      window.dispatchEvent(new Event('focus'));
    });
    expect(overviewFetches).toBe(1);
  });
});
