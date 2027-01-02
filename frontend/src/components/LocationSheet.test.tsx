import {
  act,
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
import { apiGet, ApiError, ApiResourceCancelledError } from '../api/client';
import { useIsDesktopApp } from '../hooks/useIsDesktopApp';
import { useIsPhoneLayout } from '../hooks/useIsPhoneLayout';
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
vi.mock('../hooks/useIsPhoneLayout');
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
  vi.mocked(useIsPhoneLayout).mockReturnValue(false);
  mockReads();
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

const latestSalinity = {
  id: 21,
  measured_on: '2026-03-19',
  salinity_psu: '0.00',
  notes: 'Synthetic note',
  can_edit: true,
  created_at: '2026-03-19T13:00:00Z',
  editable_until: '2026-03-20T13:00:00Z',
};

function openEntryMenu() {
  const trigger = screen.getByRole('button', {
    name: t('zoneSheetRecordAction'),
  });
  trigger.focus();
  fireEvent.click(trigger);
  return {
    trigger,
    menu: within(
      screen.getByRole('menu', { name: t('zoneSheetRecordAction') }),
    ),
  };
}

function openEntry(
  kind: 'temperature' | 'zoneSalinity',
  title: 'manualTemperatureAction' | 'zoneSheetRecordSalinity',
) {
  const { trigger, menu } = openEntryMenu();
  fireEvent.click(menu.getByRole('menuitem', { name: t(kind) }));
  return {
    trigger,
    dialog: within(screen.getByRole('dialog', { name: t(title) })),
  };
}

const openSalinity = () => openEntry('zoneSalinity', 'zoneSheetRecordSalinity');
const openTemperature = () =>
  openEntry('temperature', 'manualTemperatureAction');

function closeSheetDialog() {
  const dialog = screen.getByRole('dialog');
  const close = within(dialog).getByRole('button', { name: t('close') });
  expect(close.classList.contains('modal-close-button')).toBe(true);
  fireEvent.click(close);
  expect(screen.queryByRole('dialog')).toBeNull();
}

it('uses the shared close control for temperature, salinity, rename, and probes', async () => {
  render(<ZoneDetailPage {...sheetProps('admin')} />);

  openTemperature();
  closeSheetDialog();

  openSalinity();
  closeSheetDialog();

  await openAction(t('zoneSheetRename'));
  closeSheetDialog();

  await openAction(t('zoneSheetManageProbes'));
  closeSheetDialog();
});

describe('manual temperature', () => {
  it('uses the shared entry structure and saves a zero reading', async () => {
    const props = sheetProps('tech');
    render(<ZoneDetailPage {...props} />);
    const { dialog, trigger } = openTemperature();
    expect(
      dialog.getByRole('heading', { name: t('manualTemperatureAction') }),
    ).toBeTruthy();
    const date = dialog.getByLabelText(t('commonDate')) as HTMLInputElement;
    const reading = dialog.getByRole('spinbutton', {
      name: t('manualTemperatureValue'),
    }) as HTMLInputElement;
    expect(date.closest('label')?.parentElement).toBe(
      reading.closest('label')?.parentElement,
    );
    const cancel = dialog.getByRole('button', { name: t('cancel') });
    const save = dialog.getByRole('button', {
      name: t('manualTemperatureSave'),
    });
    const footer = cancel.closest('footer') as HTMLElement;
    expect(within(footer).getAllByRole('button')).toEqual([cancel, save]);
    expect(footer.parentElement?.lastElementChild).toBe(footer);
    expect(cancel.className).toContain('secondary-button');
    expect(save.className).toContain('primary-button');
    expect(document.activeElement).toBe(reading);

    fireEvent.change(date, { target: { value: '2026-03-20' } });
    fireEvent.change(reading, { target: { value: '0' } });
    fireEvent.click(save);
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(props.onRecordManualTemperature).toHaveBeenCalledWith(zone.id, {
      measured_on: '2026-03-20',
      temperature_c: '0',
    });
    expect(document.activeElement).toBe(trigger);
  });

  it('closes on Escape and restores focus to the action', () => {
    render(<ZoneDetailPage {...sheetProps('tech')} />);
    const { trigger } = openTemperature();
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(document.activeElement).toBe(trigger);
  });

  it('cancels without saving and clears the next entry', () => {
    const props = sheetProps('tech');
    render(<ZoneDetailPage {...props} />);
    const first = openTemperature().dialog;
    fireEvent.change(first.getByRole('spinbutton'), {
      target: { value: '23.5' },
    });
    fireEvent.click(first.getByRole('button', { name: t('cancel') }));
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(props.onRecordManualTemperature).not.toHaveBeenCalled();

    const reopened = openTemperature().dialog;
    expect((reopened.getByRole('spinbutton') as HTMLInputElement).value).toBe(
      '',
    );
  });
});

describe('manual salinity', () => {
  it('opens a modal, saves zero to the create endpoint, and returns focus without rendering the old block', async () => {
    const props = sheetProps('tech');
    const withReading = { ...zone, latest_salinity: latestSalinity };
    render(<ZoneDetailPage {...props} zone={withReading} />);
    expect(screen.queryByText(t('zoneSalinityLatestTitle'))).toBeNull();
    expect(screen.queryByText(t('noComment'))).toBeNull();
    expect(screen.queryByText(latestSalinity.notes)).toBeNull();
    const { dialog, trigger } = openSalinity();
    expect(
      dialog.getByRole('heading', { name: t('zoneSheetRecordSalinity') }),
    ).toBeTruthy();
    const date = dialog.getByLabelText(t('commonDate')) as HTMLInputElement;
    const reading = dialog.getByRole('spinbutton', {
      name: t('commonSalinityPsu'),
    }) as HTMLInputElement;
    expect(date.closest('label')?.parentElement).toBe(
      reading.closest('label')?.parentElement,
    );
    const comment = dialog.getByRole('textbox', {
      name: t('observation'),
    });
    expect(comment.closest('label')?.parentElement).not.toBe(
      date.closest('label')?.parentElement,
    );
    const cancel = dialog.getByRole('button', { name: t('cancel') });
    const saveAction = dialog.getByRole('button', {
      name: t('manualSalinitySave'),
    });
    const footer = cancel.closest('footer') as HTMLElement;
    expect(within(footer).getAllByRole('button')).toEqual([cancel, saveAction]);
    expect(footer.parentElement?.lastElementChild).toBe(footer);
    expect(cancel.className).toContain('secondary-button');
    expect(saveAction.className).toContain('primary-button');
    expect(date.value).not.toBe('');
    expect(reading.value).toBe('');
    expect(document.activeElement).toBe(reading);
    const save = dialog.getByRole('button', {
      name: t('manualSalinitySave'),
    }) as HTMLButtonElement;
    expect(save.disabled).toBe(true);
    fireEvent.change(date, { target: { value: '2026-03-20' } });
    fireEvent.change(reading, { target: { value: '0' } });
    fireEvent.change(dialog.getByRole('textbox', { name: t('observation') }), {
      target: { value: '  Test reading  ' },
    });
    fireEvent.click(save);
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(props.onRecordManualSalinity).toHaveBeenCalledWith(zone.id, {
      measured_on: '2026-03-20',
      salinity_psu: '0',
      notes: 'Test reading',
    });
    expect(document.activeElement).toBe(trigger);
  });

  it('keeps a rejected reading editable and cancel discards it', async () => {
    const props = sheetProps('admin');
    props.onRecordManualSalinity.mockRejectedValueOnce(
      new ApiError(400, 'A reading already exists for this date.'),
    );
    render(<ZoneDetailPage {...props} />);
    const { dialog, trigger } = openSalinity();
    const input = dialog.getByRole('spinbutton') as HTMLInputElement;
    fireEvent.change(input, { target: { value: '33.2' } });
    fireEvent.click(
      dialog.getByRole('button', { name: t('manualSalinitySave') }),
    );
    expect((await dialog.findByRole('alert')).textContent).toBe(
      'A reading already exists for this date.',
    );
    expect(input.value).toBe('33.2');
    fireEvent.click(dialog.getByRole('button', { name: t('cancel') }));
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(document.activeElement).toBe(trigger);
    expect(
      (openSalinity().dialog.getByRole('spinbutton') as HTMLInputElement).value,
    ).toBe('');
    expect(props.onRecordManualSalinity).toHaveBeenCalledTimes(1);
  });

  it('keeps correction in the dialog and writes only the salinity and notes of the selected record', async () => {
    const props = sheetProps('tech');
    render(
      <ZoneDetailPage
        {...props}
        zone={{ ...zone, latest_salinity: latestSalinity }}
      />,
    );
    const { dialog } = openSalinity();
    fireEvent.click(
      dialog.getByRole('button', { name: t('commonEditSalinityMeasurement') }),
    );
    const correct = within(
      screen.getByRole('dialog', { name: t('commonEditSalinityMeasurement') }),
    );
    const date = correct.getByLabelText(t('commonDate')) as HTMLInputElement;
    expect(date.disabled).toBe(true);
    expect(date.value).toBe(latestSalinity.measured_on);
    expect(
      Number((correct.getByRole('spinbutton') as HTMLInputElement).value),
    ).toBe(0);
    fireEvent.click(
      correct.getByRole('button', { name: t('manualSalinitySave') }),
    );
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(props.onUpdateManualSalinity).toHaveBeenCalledWith(
      zone.id,
      latestSalinity.id,
      { salinity_psu: '0.00', notes: latestSalinity.notes },
    );
    expect(props.onRecordManualSalinity).not.toHaveBeenCalled();
  });

  for (const kind of ['create', 'correct'] as const) {
    it(`keeps a cancelled ${kind} response silent`, async () => {
      const props = sheetProps('tech');
      const operation =
        kind === 'create'
          ? props.onRecordManualSalinity
          : props.onUpdateManualSalinity;
      operation.mockRejectedValueOnce(new ApiResourceCancelledError());
      render(
        <ZoneDetailPage
          {...props}
          zone={{ ...zone, latest_salinity: latestSalinity }}
        />,
      );
      const { dialog } = openSalinity();
      if (kind === 'correct')
        fireEvent.click(
          dialog.getByRole('button', {
            name: t('commonEditSalinityMeasurement'),
          }),
        );
      fireEvent.change(dialog.getByRole('spinbutton'), {
        target: { value: '0' },
      });
      fireEvent.click(
        dialog.getByRole('button', { name: t('manualSalinitySave') }),
      );
      await waitFor(() =>
        expect(
          dialog.getByRole('button', { name: t('manualSalinitySave') }),
        ).toBeTruthy(),
      );
      expect(dialog.queryByRole('alert')).toBeNull();
      expect(props.onRefreshZoneSalinityCapability).not.toHaveBeenCalled();
    });
  }

  it('refreshes an expired correction and resets the immutable date before another create', async () => {
    const props = sheetProps('tech');
    props.onUpdateManualSalinity.mockRejectedValueOnce(
      new ApiError(409, 'Expired', { code: 'salinity_edit_window_expired' }),
    );
    const { rerender } = render(
      <ZoneDetailPage
        {...props}
        zone={{ ...zone, latest_salinity: latestSalinity }}
      />,
    );
    props.onRefreshZoneSalinityCapability.mockImplementation(async () => {
      rerender(
        <ZoneDetailPage
          {...props}
          zone={{
            ...zone,
            latest_salinity: { ...latestSalinity, can_edit: false },
          }}
        />,
      );
    });
    const { dialog } = openSalinity();
    const initialDate = (
      dialog.getByLabelText(t('commonDate')) as HTMLInputElement
    ).value;
    fireEvent.click(
      dialog.getByRole('button', { name: t('commonEditSalinityMeasurement') }),
    );
    fireEvent.click(
      dialog.getByRole('button', { name: t('manualSalinitySave') }),
    );
    expect((await dialog.findByRole('alert')).textContent).toBe(
      t('zoneSalinityEditExpired'),
    );
    expect(props.onRefreshZoneSalinityCapability).toHaveBeenCalledWith(zone.id);
    expect(
      (dialog.getByLabelText(t('commonDate')) as HTMLInputElement).value,
    ).toBe(initialDate);
    expect((dialog.getByRole('spinbutton') as HTMLInputElement).value).toBe('');
    expect(
      dialog.queryByRole('button', {
        name: t('commonEditSalinityMeasurement'),
      }),
    ).toBeNull();
  });
});

describe('probe chart empty state', () => {
  it('shows the disconnected message only when no probe is assigned', async () => {
    mockReads([], []);
    render(<ZoneDetailPage {...sheetProps('viewer')} />);
    expect(await screen.findByText(t('probeNoConnectedProbe'))).toBeTruthy();
    expect(screen.queryByText(t('probeNoRecentReading'))).toBeNull();
  });

  it('shows a no-recent-reading message when a probe assigned here is placed elsewhere', async () => {
    // The probe is physically placed in another location but assigned to this one.
    mockReads([probe({ placed_in: { id: 45, name: 'Fictional Rack R' } })], []);
    render(<ZoneDetailPage {...sheetProps('viewer')} />);
    expect(await screen.findByText(t('probeNoRecentReading'))).toBeTruthy();
    expect(screen.queryByText(t('probeNoConnectedProbe'))).toBeNull();
  });
});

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
        expect(buttons.getAllByRole('button')).toHaveLength(2);
        const { trigger, menu: entries } = openEntryMenu();
        expect(
          entries.getAllByRole('menuitem').map((item) => item.textContent),
        ).toEqual([t('temperature'), t('zoneSalinity')]);
        fireEvent.keyDown(document, { key: 'Escape' });
        expect(document.activeElement).toBe(trigger);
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
      name: t('zoneSheetRenameSubmit'),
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

  it('requires a probe choice before enabling the add action', async () => {
    mockReads([], [candidate]);
    render(<ZoneDetailPage {...sheetProps('admin')} />);
    await openAction(t('zoneSheetManageProbes'));
    const dialog = within(
      screen.getByRole('dialog', {
        name: t('zoneSheetProbeTitle').replace('{location}', zone.name),
      }),
    );
    const select = dialog.getByRole('combobox', {
      name: t('zoneSheetProbeSelect'),
    });
    await waitFor(() =>
      expect((select as HTMLSelectElement).disabled).toBe(false),
    );
    const prompt = within(select).getByRole('option', {
      name: t('zoneSheetProbeSelectPrompt'),
    });
    const add = dialog.getByRole('button', { name: t('adminAddProbe') });

    expect(select.tagName).toBe('SELECT');
    expect((select as HTMLSelectElement).value).toBe('');
    expect((prompt as HTMLOptionElement).disabled).toBe(true);
    expect((add as HTMLButtonElement).disabled).toBe(true);

    fireEvent.change(select, { target: { value: String(candidate.id) } });
    expect((select as HTMLSelectElement).value).toBe(String(candidate.id));
    expect((add as HTMLButtonElement).disabled).toBe(false);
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
      screen.getByRole('dialog', {
        name: t('zoneSheetProbeTitle').replace('{location}', zone.name),
      }),
    );
    const choice = dialog.getByRole('combobox', {
      name: t('zoneSheetProbeSelect'),
    });
    expect(choice.tagName).toBe('SELECT');
    await waitFor(() =>
      expect((choice as HTMLSelectElement).disabled).toBe(false),
    );
    fireEvent.change(choice, { target: { value: String(candidate.id) } });
    expect(
      dialog.getByText('QA-P91 will still be used at Fictional Rack R.'),
    ).toBeTruthy();
    fireEvent.click(dialog.getByRole('button', { name: t('adminAddProbe') }));
    const remove = await dialog.findByRole('button', {
      name: `${t('zoneSheetRemoveProbe')} QA-P91`,
    });
    await waitFor(() =>
      expect((remove as HTMLButtonElement).disabled).toBe(false),
    );
    expect(
      dialog.getByText(/^Placed in Fictional Rack R, shared since /),
    ).toBeTruthy();
    expect(dialog.getByText('0.0 °C')).toBeTruthy();
    expect(dialog.getByText('2 min ago')).toBeTruthy();
    expect(banner.getByText('QA-P91 (2 min)')).toBeTruthy();
    expect(dialog.queryByRole('option', { name: /QA-P91/ })).toBeNull();
    fireEvent.click(remove);
    await dialog.findByRole('option', {
      name: 'QA-P91 (Fictional Rack R)',
    });
    expect(props.onChangeProbeAssignment.mock.calls).toEqual([
      [zone.id, { probeId: 91 }],
      [zone.id, { assignmentId: 93 }],
    ]);
    expect(banner.queryByText(/QA-P91/)).toBeNull();
  });

  it('keeps the manage-dialog probe age live', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const start = Date.now();
    mockReads([
      probe({ last_reading_at: new Date(start - 60_000).toISOString() }),
    ]);
    render(<ZoneDetailPage {...sheetProps('admin')} />);
    await openAction(t('zoneSheetManageProbes'));
    const dialog = within(
      screen.getByRole('dialog', {
        name: t('zoneSheetProbeTitle').replace('{location}', zone.name),
      }),
    );
    expect(await dialog.findByText('1 min ago')).toBeTruthy();
    await act(async () => {
      vi.advanceTimersByTime(60_000);
    });
    expect(await dialog.findByText('2 min ago')).toBeTruthy();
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

it('lists every probe on tablet and collapses to a count only on phone', async () => {
  vi.mocked(useIsDesktopApp).mockReturnValue(false);
  mockReads([
    probe(),
    probe({ id: 92, code: 'QA-P92', last_reading_at: null }),
  ]);
  const { rerender } = render(<ZoneDetailPage {...sheetProps('viewer')} />);
  // Tablet shows the complete assignment list in the header.
  expect(await screen.findByText('QA-P91 (2 min), QA-P92 (—)')).toBeTruthy();
  expect(
    screen.queryByRole('button', { name: 'Probes: 2 (2 min)' }),
  ).toBeNull();

  // Phone collapses it to a count and opens the list on demand.
  vi.mocked(useIsPhoneLayout).mockReturnValue(true);
  rerender(<ZoneDetailPage {...sheetProps('viewer')} />);
  const button = await screen.findByRole('button', {
    name: 'Probes: 2 (2 min)',
  });
  expect(screen.queryByText('QA-P91 (2 min), QA-P92 (—)')).toBeNull();
  fireEvent.click(button);
  expect(await screen.findByText('QA-P91 (2 min), QA-P92 (—)')).toBeTruthy();
  fireEvent.keyDown(document, { key: 'Escape' });
  expect(screen.queryByText('QA-P91 (2 min), QA-P92 (—)')).toBeNull();
});
