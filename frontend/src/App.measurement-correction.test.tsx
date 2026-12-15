import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import type { MeasurementCorrectionHandle } from './types';
import App from './App';
import { ApiError } from './api/client';

const mocks = vi.hoisted(() => ({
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
  return { ...actual, ...mocks };
});

vi.mock('./components/AdminView', () => ({
  default: ({
    onEditMeasurement,
    onOpenBox,
  }: {
    onEditMeasurement: (measurement: MeasurementCorrectionHandle) => void;
    onOpenBox: (boxId: number, code: string) => void;
  }) => (
    <div>
      <button
        type="button"
        onClick={() =>
          onEditMeasurement({
            id: 12,
            box_id: 9,
            box_code: 'JRN-AAA-1.001',
          })
        }
      >
        Start correction
      </button>
      <button type="button" onClick={() => onOpenBox(9, 'JRN-AAA-1.001')}>
        Open box
      </button>
    </div>
  ),
}));

vi.mock('./components/BoxPage', () => ({
  default: ({
    measurementPrefill,
  }: {
    measurementPrefill: MeasurementCorrectionHandle | null;
  }) => (
    <div data-testid="measurement-prefill">
      {measurementPrefill?.id ?? 'none'}
    </div>
  ),
}));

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

const boxDetail = {
  id: 9,
  global_code: 'JRN-AAA-1.001',
  local_code: 'AAA-1.001',
  box_number: '001',
  status: 'active',
  organization: { id: 1, name: 'Labo Demo' },
  species: {
    id: 1,
    scientific_name: 'Aurelia aurita',
    common_name: '',
    genus_species_code: 'AAU',
  },
  strain: {
    id: 1,
    code: 'AAU-JRN-1',
    number: 1,
    origin_code: 'JRN',
    species: {
      id: 1,
      scientific_name: 'Aurelia aurita',
      common_name: '',
      genus_species_code: 'AAU',
    },
  },
  thermal_zone: null,
  entered_on: '2026-11-01',
  current_location_started_at: null,
  latest_measurement: null,
  biological_measurements: [],
  current_polyp_state: { polyp_count: 0, revision: 'demo', source: null },
  latest_salinity_psu: null,
  can_create_measurement: true,
};

beforeEach(() => {
  window.history.replaceState(null, '', '/administration/history');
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

  let boxRequests = 0;
  mocks.apiGet.mockImplementation((path: string) => {
    if (path === '/api/auth/session/')
      return Promise.resolve({ demo_mode: false });
    if (path === '/api/profile/') return Promise.resolve(demoProfile);
    if (path.startsWith('/api/thermal-zones/'))
      return Promise.resolve({ results: [], next: null });
    if (path === '/api/dashboard/')
      return Promise.resolve({ recent_accesses: [] });
    if (path.startsWith('/api/overview/active-boxes/'))
      return Promise.resolve({
        reference_date: '2026-12-14',
        results: [],
        next_planned_day: null,
      });
    if (path.startsWith('/api/boxes/9/')) {
      boxRequests += 1;
      return boxRequests === 1
        ? Promise.reject(new ApiError(500, 'Box unavailable'))
        : Promise.resolve(boxDetail);
    }
    return Promise.resolve({});
  });
  mocks.apiPost.mockResolvedValue({});
  mocks.apiPatch.mockResolvedValue({});
  mocks.apiDelete.mockResolvedValue({});
  mocks.apiDownload.mockResolvedValue({});
  mocks.apiEnsureCsrfCookie.mockResolvedValue({ detail: 'ok' });
  vi.clearAllMocks();
});

describe('Administration History correction navigation', () => {
  it('clears the prefill after the box request fails', async () => {
    render(<App />);

    fireEvent.click(
      await screen.findByRole('button', { name: 'Start correction' }),
    );
    await screen.findByRole('alert');

    fireEvent.click(screen.getByRole('button', { name: 'Réessayer' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Open box' }));

    await waitFor(() => {
      expect(screen.getByTestId('measurement-prefill').textContent).toBe(
        'none',
      );
    });
    expect(mocks.apiGet).toHaveBeenCalledWith(
      '/api/boxes/9/',
      expect.anything(),
    );
  });
});
