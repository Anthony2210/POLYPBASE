import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
} from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import App from './App';
import { ApiError } from './api/client';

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

const demoDashboard = {
  recent_accesses: [],
};

function setupDefaultApi(
  overrides: Record<string, () => Promise<unknown>> = {},
) {
  apiMocks.apiEnsureCsrfCookie.mockResolvedValue({ detail: 'ok' });
  apiMocks.apiGet.mockImplementation((path: string) => {
    for (const [prefix, handler] of Object.entries(overrides)) {
      if (path.startsWith(prefix)) return handler();
    }
    if (path === '/api/auth/session/')
      return Promise.resolve({ demo_mode: false });
    if (path === '/api/profile/') return Promise.resolve(demoProfile);
    if (path.startsWith('/api/thermal-zones/')) {
      return Promise.resolve({ results: [], next: null });
    }
    if (path === '/api/dashboard/') return Promise.resolve(demoDashboard);
    if (path.startsWith('/api/overview/active-boxes/')) {
      return Promise.resolve({
        reference_date: '2026-12-14',
        results: [],
        next_planned_day: null,
      });
    }
    if (path.startsWith('/api/profile/actions/')) {
      return Promise.resolve({
        results: [],
        count: 0,
        next: null,
        previous: null,
      });
    }
    return Promise.resolve({});
  });
}

describe('App route-level error and session expiry recovery', () => {
  beforeEach(() => {
    window.history.replaceState(null, '', '/');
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
  });

  afterEach(() => {
    vi.clearAllMocks();
    window.history.replaceState(null, '', '/');
  });

  it('shows PageError inside the page with working main menu and clears it on navigation', async () => {
    window.history.replaceState(null, '', '/zones');
    let failZones = true;
    setupDefaultApi({
      '/api/thermal-zones/': () =>
        failZones
          ? Promise.reject(new ApiError(500, 'Zones indisponibles'))
          : Promise.resolve({ results: [], next: null }),
    });

    render(<App />);

    const alert = await screen.findByRole('alert');
    expect(alert.textContent).toContain('Page indisponible');
    expect(alert.textContent).toContain('Zones indisponibles');

    // Retry button works in-place without full reload.
    expect(screen.getByRole('button', { name: 'Réessayer' })).toBeDefined();
    expect(
      screen.getByRole('button', { name: 'Aller à l’accueil' }),
    ).toBeDefined();

    // Clicking "Aller à l’accueil" clears the error and navigates to "/".
    failZones = false;
    fireEvent.click(screen.getByRole('button', { name: 'Aller à l’accueil' }));
    await waitFor(() => {
      expect(window.location.pathname).toBe('/');
      expect(screen.queryByRole('alert')).toBeNull();
    });
  });

  it('shows SessionExpiredScreen on 401 and returns to the same page after login', async () => {
    window.history.replaceState(null, '', '/overview');
    let sessionExpired = true;
    setupDefaultApi({
      '/api/overview/': () =>
        sessionExpired
          ? Promise.reject(new ApiError(401, 'Session expired'))
          : Promise.resolve({
              reference_date: '2026-12-14',
              history_start_date: '2026-09-14',
              history_end_date: '2026-12-14',
              results: [],
              zones: [],
              species: [],
              strains: [],
            }),
    });
    apiMocks.apiPost.mockResolvedValue({ interface_language: 'fr' });

    render(<App />);

    const alert = await screen.findByRole('alert');
    expect(alert.textContent).toContain('Votre session a expiré');

    // Clicking "Se reconnecter" navigates to /login?next=%2Foverview.
    fireEvent.click(screen.getByRole('button', { name: 'Se reconnecter' }));
    await waitFor(() => {
      expect(window.location.pathname).toBe('/login');
      expect(window.location.search).toBe('?next=%2Foverview');
    });

    // Completing login returns the user to /overview.
    sessionExpired = false;
    fireEvent.change(screen.getByLabelText(/Adresse e-mail/i), {
      target: { value: 'lab@example.org' },
    });
    fireEvent.change(screen.getByLabelText(/Mot de passe/i), {
      target: { value: 'secret' },
    });
    await act(async () => {
      fireEvent.submit(
        screen
          .getByRole('button', { name: 'Se connecter' })
          .closest('form') as HTMLFormElement,
      );
    });

    await waitFor(() => {
      expect(window.location.pathname).toBe('/overview');
    });
  });
});
