import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from '@testing-library/react';
import {
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from 'vitest';
import { apiGet, ApiError } from '../api/client';
import { useIsDesktopApp } from '../hooks/useIsDesktopApp';
import { createTranslator } from '../i18n';
import type {
  LocationProbeAssignment,
  LocationProbeCandidate,
  LocationSheetMonitoring,
  ThermalZone,
} from '../types';
import { ZoneDetailPage } from './ZonesView';

vi.mock('../api/client', { spy: true });
vi.mock('../hooks/useIsDesktopApp');
vi.mock('../hooks/useIsPhoneLayout', () => ({ useIsPhoneLayout: () => false }));
vi.mock('./ZoneMovementHistory', () => ({
  ZoneRecentMovements: () => <h2>Recent movements</h2>,
}));
vi.mock('./ZoneProbeCharts', () => ({
  useZoneChartReadings: () => ({
    initial: { settled: true },
    readings: { retry() {} },
  }),
  ZoneProbeChart: () => <h2>Probe chart</h2>,
}));

const t = createTranslator('en');
const zone: ThermalZone = {
  id: 44,
  name: 'Fictional Rack Q',
  organization: { id: 26, name: 'Sample Lab Q', slug: null },
  zone_type: 'cabinet',
  capacity: null,
  target_temperature_c: null,
  salinity_psu: null,
  is_active: true,
  box_count: 0,
  current_polyp_totals: { polyp_count: 0, unknown_box_count: 0 },
  latest_temperature: null,
  latest_salinity: null,
  probe_monitoring: {
    has_collected_probes: false,
    manual_entry_available: true,
    last_reading_at: null,
    fallback_after_hours: 1,
  },
  probes: [],
};
const summary: LocationSheetMonitoring = {
  mean_temperature_c: 0,
  rounded_deviation_c: '-1.5',
  deviation_level: 'watch',
};
const candidate = {
  id: 91,
  code: 'QA-P91',
  locations: [{ id: 45, name: 'Fictional Rack R' }],
};
function probe(
  override: Partial<LocationProbeAssignment> = {},
): LocationProbeAssignment {
  return {
    ...candidate,
    assignment_id: 93,
    valid_from: '2026-03-19T15:00:00Z',
    valid_to: null,
    placed_in: { id: 45, name: 'Fictional Rack R' },
    last_reading_at: new Date(Date.now() - 150_000).toISOString(),
    last_temperature_c: '0.0',
    ...override,
  };
}

function mockReads(
  assignments: LocationProbeAssignment[] = [],
  candidates: LocationProbeCandidate[] = [],
  monitoring: LocationSheetMonitoring | null = null,
) {
  vi.mocked(apiGet).mockImplementation(async (path) => {
    if (path.endsWith('probe-assignments/'))
      return { probes: [...assignments] };
    if (path.endsWith('probe-candidates/')) return { probes: candidates };
    if (path.endsWith('?include_thermal_monitoring=1'))
      return { thermal_monitoring: monitoring };
    throw new Error(`Unexpected request: ${path}`);
  });
}

function sheetProps(role: 'admin' | 'tech' | 'viewer') {
  return {
    boxCount: 0,
    zone,
    isLoading: false,
    language: 'en' as const,
    canRecordManualTemperature: role !== 'viewer',
    canManageLocation: role === 'admin',
    onRenameLocation: vi.fn().mockResolvedValue(undefined),
    onChangeProbeAssignment: vi.fn().mockResolvedValue(undefined),

    onOpenBox: vi.fn(),
    onOpenBoxes: vi.fn(),
    onOpenHistory: vi.fn(),
    onRecordManualSalinity: vi.fn(),
    onRefreshZoneSalinityCapability: vi.fn(),
    onRecordManualTemperature: vi.fn(),
    onUpdateManualSalinity: vi.fn(),
    t,
  };
}

async function openAction(name: string) {
  fireEvent.click(
    screen.getByRole('button', { name: t('boxHeaderMoreActions') }),
  );
  fireEvent.click(await screen.findByRole('menuitem', { name }));
}

beforeAll(() => {
  globalThis.ResizeObserver ??= class {
    observe() {}
    unobserve() {}
    disconnect() {}
  } as unknown as typeof ResizeObserver;
});
beforeEach(() => {
  document.documentElement.lang = 'en';
  vi.mocked(useIsDesktopApp).mockReturnValue(true);
  mockReads();
});
afterEach(cleanup);

const roles = ['admin', 'tech', 'viewer'] as const;
for (const desktop of [true, false]) {
  for (const role of roles) {
    it(`shows ${role} actions on ${desktop ? 'desktop' : 'tablet'}`, async () => {
      vi.mocked(useIsDesktopApp).mockReturnValue(desktop);
      const props = sheetProps(role);
      render(<ZoneDetailPage {...props} />);
      const banner = screen.getByRole('banner');
      const buttons = within(banner);
      expect(buttons.queryByRole('button', { name: t('zones') })).toBeNull();
      expect(buttons.queryByRole('link')).toBeNull();
      if (role === 'viewer') {
        expect(buttons.getAllByRole('button')).toHaveLength(1);
        fireEvent.click(
          buttons.getByRole('button', { name: t('zoneSheetViewBoxes') }),
        );
      } else {
        expect(
          buttons.getByRole('button', { name: t('manualTemperatureAction') }),
        ).toBeTruthy();
        expect(
          buttons.getByRole('button', { name: t('zoneSheetRecordSalinity') }),
        ).toBeTruthy();
        fireEvent.click(
          buttons.getByRole('button', { name: t('boxHeaderMoreActions') }),
        );
        const menu = await screen.findByRole('menu');
        const labels = within(menu)
          .getAllByRole('menuitem')
          .map((item) => item.textContent);
        expect(labels).toEqual([
          t('zoneSheetViewBoxes'),
          ...(desktop && role === 'admin'
            ? [t('zoneSheetRename'), t('zoneSheetManageProbes')]
            : []),
        ]);
        fireEvent.click(
          within(menu).getByRole('menuitem', { name: t('zoneSheetViewBoxes') }),
        );
      }
      expect(props.onOpenBoxes).toHaveBeenCalledWith(zone.id);
      expect(apiGet).not.toHaveBeenCalledWith(
        expect.stringContaining('probe-candidates'),
        expect.anything(),
      );
    });
  }
}

describe('location edits', () => {
  it('keeps a failed rename editable, then saves only the trimmed name', async () => {
    const props = sheetProps('admin');
    props.onRenameLocation.mockRejectedValueOnce(
      new ApiError(400, 'Duplicate', { name: ['Already in use'] }),
    );
    const { rerender } = render(<ZoneDetailPage {...props} />);
    await openAction(t('zoneSheetRename'));
    const dialog = screen.getByRole('dialog', { name: t('zoneSheetRename') });
    const input = within(dialog).getByRole('textbox', {
      name: t('auditMetaName'),
    });
    expect(document.activeElement).toBe(input);
    const save = within(dialog).getByRole('button', {
      name: t('commonSave'),
    }) as HTMLButtonElement;
    fireEvent.change(input, { target: { value: '  ' } });
    expect(save.disabled).toBe(true);
    fireEvent.change(input, { target: { value: '  Fictional Rack S  ' } });
    fireEvent.click(save);
    expect((await within(dialog).findByRole('alert')).textContent).toBe(
      t('zoneSheetRenameNameError'),
    );
    expect(screen.getByRole('heading', { name: zone.name })).toBeTruthy();
    props.onRenameLocation.mockImplementationOnce(async () => {
      rerender(
        <ZoneDetailPage
          {...props}
          zone={{ ...zone, name: 'Fictional Rack S' }}
        />,
      );
    });
    fireEvent.click(save);
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(props.onRenameLocation).toHaveBeenCalledWith(
      zone.id,
      'Fictional Rack S',
    );
    expect(
      screen.getByRole('heading', { name: 'Fictional Rack S' }),
    ).toBeTruthy();
    expect(document.activeElement).toBe(
      screen.getByRole('button', { name: t('boxHeaderMoreActions') }),
    );
  });

  it('adds and ends a shared assignment, and refreshes the header without losing the other location', async () => {
    const assigned: LocationProbeAssignment[] = [];
    mockReads(assigned, [candidate]);
    const props = sheetProps('admin');
    props.onChangeProbeAssignment.mockImplementation(
      async (_zoneId, change) => {
        if ('probeId' in change) assigned.push(probe());
        else assigned.splice(0, 1);
      },
    );
    render(<ZoneDetailPage {...props} />);
    const banner = within(screen.getByRole('banner'));
    await openAction(t('zoneSheetManageProbes'));
    const dialog = within(
      screen.getByRole('dialog', { name: t('zoneSheetManageProbes') }),
    );
    const choice = await dialog.findByRole('option', {
      name: 'QA-P91 (Fictional Rack R)',
    });
    fireEvent.change(dialog.getByRole('combobox'), {
      target: { value: (choice as HTMLOptionElement).value },
    });
    expect(
      dialog.getByText('This probe will still be used in: Fictional Rack R.'),
    ).toBeTruthy();
    fireEvent.click(dialog.getByRole('button', { name: t('adminAddProbe') }));
    const remove = await dialog.findByRole('button', {
      name: `${t('zoneSheetRemoveProbe')} QA-P91`,
    });
    await waitFor(() =>
      expect((remove as HTMLButtonElement).disabled).toBe(false),
    );
    expect(dialog.getByText('Placed in Fictional Rack R, shared')).toBeTruthy();
    expect(dialog.getByText('0.0 °C (2 min)')).toBeTruthy();
    expect(banner.getByText('QA-P91 (2 min)')).toBeTruthy();
    expect(dialog.queryByRole('option', { name: /QA-P91/ })).toBeNull();
    fireEvent.click(remove);
    await dialog.findByRole('option', { name: 'QA-P91 (Fictional Rack R)' });
    expect(props.onChangeProbeAssignment.mock.calls).toEqual([
      [zone.id, { probeId: 91 }],
      [zone.id, { assignmentId: 93 }],
    ]);
    expect(banner.queryByText(/QA-P91/)).toBeNull();
  });
});

it('uses server levels and rounded values, and distinguishes missing from zero', async () => {
  document.documentElement.lang = 'en';
  mockReads([probe({ last_reading_at: null })], [], summary);
  const props = sheetProps('viewer');
  const { rerender } = render(<ZoneDetailPage {...props} />);
  const banner = within(screen.getByRole('banner'));
  expect(await banner.findByText('0.0 °C')).toBeTruthy();
  expect(banner.getByText('-1.5 °C')).toBeTruthy();
  expect(banner.getByText('[Watch]')).toBeTruthy();
  expect(banner.getByText('QA-P91 (—)')).toBeTruthy();
  expect(banner.getAllByText('—')).toHaveLength(2);
  expect(banner.getByText('0')).toBeTruthy();
  rerender(
    <ZoneDetailPage
      {...props}
      zone={{ ...zone, capacity: 0, target_temperature_c: '0' }}
    />,
  );
  expect(banner.getByText('0 / 0')).toBeTruthy();
  expect(banner.getAllByText('0.0 °C')).toHaveLength(2);
});

it('shows only a count and the latest age on tablet until tapped', async () => {
  vi.mocked(useIsDesktopApp).mockReturnValue(false);
  mockReads([
    probe(),
    probe({ id: 92, code: 'QA-P92', last_reading_at: null }),
  ]);
  render(<ZoneDetailPage {...sheetProps('viewer')} />);
  const button = await screen.findByRole('button', {
    name: 'Probes: 2 (2 min)',
  });
  expect(screen.queryByText('QA-P91 (2 min), QA-P92 (—)')).toBeNull();
  fireEvent.click(button);
  expect(await screen.findByText('QA-P91 (2 min), QA-P92 (—)')).toBeTruthy();
  fireEvent.keyDown(document, { key: 'Escape' });
  expect(screen.queryByText('QA-P91 (2 min), QA-P92 (—)')).toBeNull();
});
