import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { ComponentProps } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { ApiError } from '../api/client';
import { createTranslator } from '../i18n';
import type {
  BiologicalMeasurement,
  BoxDetail,
  BoxMovement,
  ThermalZone,
  ThermalZoneSummary,
} from '../types';
import type { MissingWeek } from '../utils/missedEntries';
import BoxDetailsHistory from './BoxDetailsHistory';
import MissedMovementDialog from './MissedMovementDialog';
import MissedRecordDialog from './MissedRecordDialog';

vi.mock('../hooks/useIsPhoneLayout', () => ({ useIsPhoneLayout: () => false }));

const t = createTranslator('fr');
const author = {
  first_name: 'Alex',
  last_name: 'Fixture',
  email: 'alex@example.test',
};

function record(
  id: number,
  measuredOn: string,
  polyps: number,
  ephyrae: number,
  overrides: Partial<BiologicalMeasurement> = {},
): BiologicalMeasurement {
  return {
    id,
    measured_on: measuredOn,
    polyp_count: polyps,
    polyp_count_estimated: false,
    ephyrae_count: ephyrae,
    ephyrae_count_estimated: false,
    salinity_psu: '33.00',
    culture_status: null,
    needs_attention: null,
    notes: '',
    user: null,
    user_identity: author,
    created_at: `${measuredOn}T12:00:00Z`,
    can_edit: false,
    edit_deadline: null,
    edit_restriction: null,
    ...overrides,
  } as BiologicalMeasurement;
}

const ten = { id: 1, name: 'Étuve 10 °C' } as unknown as ThermalZoneSummary;
const fifteen = { id: 2, name: 'Étuve 15 °C' } as unknown as ThermalZoneSummary;
const twenty = { id: 3, name: 'Étuve 20 °C' } as unknown as ThermalZoneSummary;
const organization = { id: 7, name: 'Laboratoire fixture' };
const zone = (summary: { id: number; name: string }): ThermalZone =>
  ({
    ...summary,
    is_active: true,
    organization,
  }) as unknown as ThermalZone;
const zones = [zone(ten), zone(fifteen), zone(twenty)];

function movement(
  id: number,
  movedAt: string,
  from: typeof ten,
  to: typeof ten,
): BoxMovement {
  return {
    id,
    kind: 'ordinary',
    revision: 4,
    from_thermal_zone: from,
    to_thermal_zone: to,
    moved_at: movedAt,
    notes: '',
    user: null,
    user_identity: author,
  };
}

function box(overrides: Partial<BoxDetail> = {}): BoxDetail {
  return {
    id: 17,
    local_code: 'AAU-BRE-1.001',
    organization,
    status: 'active',
    entered_on: '2026-09-01',
    planned_weekday: 2,
    thermal_zone: twenty,
    movements: [movement(9, '2026-11-24T11:00:00+00:00', ten, twenty)],
    movement_history_revision: 12,
    can_insert_movement: true,
    biological_measurements: [
      record(5, '2026-12-15', 148, 72),
      record(4, '2026-12-01', 140, 60),
      record(3, '2026-11-24', 136, 12),
      record(1, '2026-10-20', 121, 0),
    ],
    ...overrides,
  } as unknown as BoxDetail;
}

const week = (week_start: string): MissingWeek => ({
  week_start,
  iso_week: '',
  can_fill: true,
  cannot_fill_reason: null,
  admin_only: false,
});

beforeEach(() => {
  document.documentElement.lang = 'fr';
  vi.stubGlobal(
    'ResizeObserver',
    class {
      observe() {}
      disconnect() {}
    },
  );
  vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => {
    callback(0);
    return 0;
  });
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe('Details missing weeks', () => {
  function renderHistory(
    overrides: Partial<ComponentProps<typeof BoxDetailsHistory>> = {},
  ) {
    const props: ComponentProps<typeof BoxDetailsHistory> = {
      history: { events: [], loading: false, failed: false, retry: vi.fn() },
      language: 'fr',
      locations: [],
      measurements: box().biological_measurements,
      missedWeeks: [
        week('2026-12-07'),
        ...['2026-11-16', '2026-11-09', '2026-11-02', '2026-10-26'].map(week),
      ],
      onAddMissedRecord: vi.fn(),
      onSelectBox: vi.fn(),
      ...overrides,
    };
    return { ...render(<BoxDetailsHistory {...props} />), props };
  }
  const rows = () =>
    within(screen.getByRole('table'))
      .getAllByRole('row')
      .slice(1)
      .map((row) => row.textContent);

  it('shows one quiet row per run of weeks, in date order', async () => {
    const { props } = renderHistory();
    expect(rows()).toEqual([
      expect.stringContaining('15 déc. 2026'),
      '7 au 13 déc. 2026Pas de relevéAjouter',
      expect.stringContaining('1 déc. 2026'),
      expect.stringContaining('24 nov. 2026'),
      '26 oct. au 22 nov. 2026' + '4 semaines sans relevéAjouter',
      expect.stringContaining('20 oct. 2026'),
    ]);
    await userEvent.click(
      screen.getByRole('button', {
        name: 'Ajouter un relevé entre le 26 oct. 2026 et le 22 nov. 2026',
      }),
    );
    expect(props.onAddMissedRecord).toHaveBeenCalledWith(
      ['2026-10-26', '2026-11-02', '2026-11-09', '2026-11-16'],
      expect.any(HTMLButtonElement),
    );
  });

  it('hides the missing weeks while a search or a filter hides records', async () => {
    renderHistory();
    await userEvent.type(screen.getByRole('searchbox'), '2026');
    expect(rows().some((text) => text?.includes('sans relevé'))).toBe(false);
    await userEvent.clear(screen.getByRole('searchbox'));
    expect(rows().some((text) => text?.includes('sans relevé'))).toBe(true);
    await userEvent.selectOptions(
      screen.getByRole('combobox', { name: 'Événement' }),
      'record',
    );
    expect(rows().some((text) => text?.includes('Pas de relevé'))).toBe(false);
  });

  it('keeps the filter row to its filters and hides rows without weeks', () => {
    const { rerender, props } = renderHistory();
    // "Ajouter" lives on the box tab line, not among the filters.
    expect(
      within(
        screen.getByRole('region', { name: 'Rechercher et filtrer' }),
      ).queryAllByRole('button'),
    ).toEqual([]);
    rerender(<BoxDetailsHistory {...props} missedWeeks={[]} />);
    expect(rows().some((text) => text?.includes('Pas de relevé'))).toBe(false);
  });
});

describe('MissedRecordDialog', () => {
  function renderDialog(
    overrides: Partial<ComponentProps<typeof MissedRecordDialog>> = {},
  ) {
    const props: ComponentProps<typeof MissedRecordDialog> = {
      box: box(),
      weeks: ['2026-12-07'],
      referenceDate: '2026-12-31',
      isDesktop: true,
      authorEmail: author.email,
      onCreate: vi.fn().mockResolvedValue(record(6, '2026-12-08', 0, 0)),
      onRefresh: vi.fn().mockResolvedValue(box()),
      isOperationCurrent: () => true,
      onSaved: vi.fn(),
      onClose: vi.fn(),
      t,
      ...overrides,
    };
    render(<MissedRecordDialog {...props} />);
    return props;
  }
  const field = (name: string) => screen.getByLabelText(name);
  const count = (name: string) => screen.getByRole('spinbutton', { name });

  it('puts the row to fill between its neighbours and keeps the date in the gap', () => {
    renderDialog();
    const dialog = screen.getByRole('dialog', { name: 'Ajouter un relevé' });
    expect(within(dialog).getByText('15 déc. 2026')).toBeTruthy();
    expect(within(dialog).getByText('148')).toBeTruthy();
    expect(within(dialog).getByText('1 déc. 2026')).toBeTruthy();
    const date = field('Date') as HTMLInputElement;
    expect(date.value).toBe('2026-12-08');
    expect(date.min).toBe('2026-12-07');
    expect(date.max).toBe('2026-12-13');
    // A filled date never takes the first focus: Polyps is left to fill.
    expect(document.activeElement).toBe(count('Polypes'));
  });

  it('focuses an empty date first', () => {
    renderDialog({ weeks: [] });
    const date = field('Date') as HTMLInputElement;
    expect(date.value).toBe('');
    expect(document.activeElement).toBe(date);
  });

  it('gives the focus to a refused date, in the browser and from the server', async () => {
    const onCreate = vi
      .fn()
      .mockRejectedValue(
        new ApiError(400, '', { measured_on: ['Synthetic refusal.'] }),
      );
    renderDialog({ onCreate });
    const date = field('Date') as HTMLInputElement;
    await userEvent.type(count('Polypes'), '3');
    await userEvent.type(count('Éphyrules'), '1');
    // Outside the gap: refused before sending.
    fireEvent.change(date, { target: { value: '2026-12-20' } });
    await userEvent.click(screen.getByRole('button', { name: 'Enregistrer' }));
    expect(onCreate).not.toHaveBeenCalled();
    expect(document.activeElement).toBe(date);
    fireEvent.change(date, { target: { value: '2026-12-09' } });
    await userEvent.click(screen.getByRole('button', { name: 'Enregistrer' }));
    await waitFor(() => expect(onCreate).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(date.getAttribute('aria-invalid')).toBe('true'));
    expect(document.activeElement).toBe(date);
  });

  it('never sends an empty count, and sends 0 as a real count', async () => {
    const props = renderDialog();
    await userEvent.click(screen.getByRole('button', { name: 'Enregistrer' }));
    expect(props.onCreate).not.toHaveBeenCalled();
    expect(
      screen.getAllByText('Polypes et éphyrules sont obligatoires.'),
    ).toHaveLength(1);
    await userEvent.type(count('Polypes'), '0');
    await userEvent.type(count('Éphyrules'), '0');
    await userEvent.click(screen.getByRole('button', { name: 'Enregistrer' }));
    expect(props.onCreate).toHaveBeenCalledWith(17, {
      measured_on: '2026-12-08',
      polyp_count: 0,
      ephyrae_count: 0,
      polyp_count_estimated: false,
      ephyrae_count_estimated: false,
      salinity_psu: null,
      notes: '',
    });
    await waitFor(() => expect(props.onSaved).toHaveBeenCalled());
  });

  it('shows a server refusal at the date and keeps what was typed', async () => {
    const props = renderDialog({
      onCreate: vi
        .fn()
        .mockRejectedValue(
          new ApiError(409, '', { code: 'measurement_week_conflict' }),
        ),
    });
    await userEvent.type(count('Polypes'), '145');
    await userEvent.type(count('Éphyrules'), '65');
    await userEvent.click(screen.getByRole('button', { name: 'Enregistrer' }));
    const date = field('Date');
    await waitFor(() => expect(date.getAttribute('aria-invalid')).toBe('true'));
    expect(screen.getByText(t('measurementWeekConflict')).id).toBe(
      date.getAttribute('aria-describedby'),
    );
    expect((count('Polypes') as HTMLInputElement).value).toBe('145');
    expect(props.onSaved).not.toHaveBeenCalled();
  });

  it('reads the box after a lost answer instead of sending again', async () => {
    const onCreate = vi.fn().mockRejectedValue(new TypeError('network'));
    const saved = box({
      biological_measurements: [
        ...box().biological_measurements,
        record(6, '2026-12-08', 145, 65, { salinity_psu: null }),
      ],
    });
    const props = renderDialog({
      onCreate,
      onRefresh: vi
        .fn()
        .mockResolvedValueOnce(box())
        .mockResolvedValueOnce(saved),
    });
    await userEvent.type(count('Polypes'), '145');
    await userEvent.type(count('Éphyrules'), '65');
    await userEvent.click(screen.getByRole('button', { name: 'Enregistrer' }));
    expect(await screen.findByRole('alert')).toHaveProperty(
      'textContent',
      t('missedEntryLostAnswer'),
    );
    expect(onCreate).toHaveBeenCalledTimes(1);
    expect(props.onRefresh).toHaveBeenCalledTimes(1);
    expect((count('Polypes') as HTMLInputElement).value).toBe('145');

    // The second answer is lost too, but the record is there: saved once.
    await userEvent.click(screen.getByRole('button', { name: 'Enregistrer' }));
    await waitFor(() => expect(props.onSaved).toHaveBeenCalledTimes(1));
    expect(onCreate).toHaveBeenCalledTimes(2);
  });

  // The record sent, as the box shows it once it is written.
  const written = (overrides: Partial<BiologicalMeasurement> = {}) =>
    box({
      biological_measurements: [
        ...box().biological_measurements,
        record(6, '2026-12-08', 145, 65, { salinity_psu: null, ...overrides }),
      ],
    });

  /** Save, lose the answer, fail the first read: the result is unknown. */
  async function loseAnswerAndRead(
    onRefresh: (boxId: number) => Promise<BoxDetail>,
  ) {
    const onCreate = vi.fn().mockRejectedValue(new TypeError('network'));
    const props = renderDialog({ onCreate, onRefresh });
    await userEvent.type(count('Polypes'), '145');
    await userEvent.type(count('Éphyrules'), '65');
    await userEvent.click(screen.getByRole('button', { name: 'Enregistrer' }));
    expect(await screen.findByRole('alert')).toHaveProperty(
      'textContent',
      t('missedEntryReadFailed'),
    );
    // Editing a field does not forget that the result is unknown.
    await userEvent.type(field('Observation'), 'x');
    expect(screen.getByRole('button', { name: 'Enregistrer' })).toHaveProperty(
      'disabled',
      true,
    );
    return { onCreate, props };
  }

  it('Recharger that finds the record sent closes as saved', async () => {
    const { onCreate, props } = await loseAnswerAndRead(
      vi
        .fn()
        .mockRejectedValueOnce(new TypeError('network'))
        .mockResolvedValueOnce(written()),
    );
    await userEvent.click(screen.getByRole('button', { name: 'Recharger' }));
    await waitFor(() => expect(props.onSaved).toHaveBeenCalledTimes(1));
    expect(onCreate).toHaveBeenCalledTimes(1);
  });

  it('Recharger that finds nothing says nothing was saved and keeps the values', async () => {
    const { onCreate, props } = await loseAnswerAndRead(
      vi
        .fn()
        .mockRejectedValueOnce(new TypeError('network'))
        .mockResolvedValueOnce(box()),
    );
    await userEvent.click(screen.getByRole('button', { name: 'Recharger' }));
    await waitFor(() =>
      expect(screen.getByRole('alert').textContent).toBe(
        t('missedEntryLostAnswer'),
      ),
    );
    expect((count('Polypes') as HTMLInputElement).value).toBe('145');
    expect(props.onSaved).not.toHaveBeenCalled();
    expect(onCreate).toHaveBeenCalledTimes(1);
    expect(screen.getByRole('button', { name: 'Enregistrer' })).toHaveProperty(
      'disabled',
      false,
    );
  });

  it('Recharger that fails again keeps the result unknown', async () => {
    const { onCreate, props } = await loseAnswerAndRead(
      vi.fn().mockRejectedValue(new TypeError('network')),
    );
    await userEvent.click(screen.getByRole('button', { name: 'Recharger' }));
    await waitFor(() => expect(props.onRefresh).toHaveBeenCalledTimes(2));
    expect(screen.getByRole('alert').textContent).toBe(
      t('missedEntryReadFailed'),
    );
    expect(screen.getByRole('button', { name: 'Enregistrer' })).toHaveProperty(
      'disabled',
      true,
    );
    expect(screen.getByRole('button', { name: 'Recharger' })).toBeTruthy();
    expect(props.onSaved).not.toHaveBeenCalled();
    expect(onCreate).toHaveBeenCalledTimes(1);
  });

  it('Recharger that finds other counts in the week says the week has a record', async () => {
    const { onCreate, props } = await loseAnswerAndRead(
      vi
        .fn()
        .mockRejectedValueOnce(new TypeError('network'))
        .mockResolvedValueOnce(written({ polyp_count: 150 })),
    );
    await userEvent.click(screen.getByRole('button', { name: 'Recharger' }));
    await waitFor(() =>
      expect(screen.getByRole('alert').textContent).toBe(
        t('measurementWeekConflict'),
      ),
    );
    expect(props.onSaved).not.toHaveBeenCalled();
    expect(onCreate).toHaveBeenCalledTimes(1);
  });

  it('a record by someone else in the same week is not announced as saved', async () => {
    const onCreate = vi.fn().mockRejectedValue(new TypeError('network'));
    const props = renderDialog({
      onCreate,
      onRefresh: vi.fn().mockResolvedValue(
        written({
          user_identity: { ...author, email: 'sam@example.test' },
        }),
      ),
    });
    await userEvent.type(count('Polypes'), '145');
    await userEvent.type(count('Éphyrules'), '65');
    await userEvent.click(screen.getByRole('button', { name: 'Enregistrer' }));
    expect(await screen.findByRole('alert')).toHaveProperty(
      'textContent',
      t('measurementWeekConflict'),
    );
    expect(props.onSaved).not.toHaveBeenCalled();
    expect(onCreate).toHaveBeenCalledTimes(1);
  });
});

describe('MissedMovementDialog', () => {
  function renderDialog(
    overrides: Partial<ComponentProps<typeof MissedMovementDialog>> = {},
  ) {
    const props: ComponentProps<typeof MissedMovementDialog> = {
      box: box(),
      zones,
      onInsert: vi.fn().mockResolvedValue(box()),
      onCorrect: vi.fn().mockResolvedValue(undefined),
      onRefresh: vi.fn().mockResolvedValue(box()),
      isOperationCurrent: () => true,
      onSaved: vi.fn(),
      onClose: vi.fn(),
      t,
      ...overrides,
    };
    render(<MissedMovementDialog {...props} />);
    return props;
  }

  async function fill(day: string, destination: string, note = '') {
    const date = screen.getByLabelText('Date');
    await userEvent.clear(date);
    await userEvent.type(date, day);
    await userEvent.selectOptions(
      screen.getByLabelText('Destination'),
      destination,
    );
    if (note) await userEvent.type(screen.getByLabelText('Note'), note);
  }

  it('focuses the empty date first, and a refused date again', async () => {
    const onInsert = vi
      .fn()
      .mockRejectedValue(
        new ApiError(400, '', { code: 'movement_before_creation' }),
      );
    renderDialog({ onInsert });
    const date = screen.getByLabelText('Date') as HTMLInputElement;
    expect(date.value).toBe('');
    expect(document.activeElement).toBe(date);
    await fill('2026-11-03', fifteen.name);
    await userEvent.click(screen.getByRole('button', { name: 'Enregistrer' }));
    await waitFor(() => expect(onInsert).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(document.activeElement).toBe(date));
    expect(date.getAttribute('aria-invalid')).toBe('true');
  });

  it('sends the day only with the box revision', async () => {
    const props = renderDialog();
    await fill('2026-11-03', fifteen.name, 'Oubli de novembre');
    expect(screen.queryByText(/La boîte sera maintenant/)).toBeNull();
    await userEvent.click(screen.getByRole('button', { name: 'Enregistrer' }));
    expect(props.onInsert).toHaveBeenCalledWith(17, {
      date: '2026-11-03',
      to_thermal_zone_id: fifteen.id,
      expected_revision: 12,
      notes: 'Oubli de novembre',
    });
    await waitFor(() => expect(props.onSaved).toHaveBeenCalledWith('inserted'));
  });

  it('says where the box will be after the last movement', async () => {
    renderDialog();
    await fill('2026-12-08', fifteen.name);
    expect(
      screen.getByText('La boîte sera maintenant dans Étuve 15 °C.'),
    ).toBeTruthy();
  });

  it('offers to move the next movement earlier, and cancel keeps the form', async () => {
    const onInsert = vi.fn().mockRejectedValue(
      new ApiError(409, '', {
        code: 'movement_same_destination_as_next',
        next_movement: { id: 9, date: '2026-11-24', destination: twenty },
      }),
    );
    const props = renderDialog({ onInsert });
    await fill('2026-11-03', twenty.name, 'Note gardée');
    await userEvent.click(screen.getByRole('button', { name: 'Enregistrer' }));
    expect(
      await screen.findByRole('dialog', { name: 'Avancer le déplacement ?' }),
    ).toBeTruthy();
    expect(
      screen.getByText(
        'Le déplacement du 24 nov. 2026 va déjà vers Étuve 20 °C.',
      ),
    ).toBeTruthy();

    await userEvent.click(screen.getByRole('button', { name: 'Annuler' }));
    expect(
      screen.getByRole('dialog', { name: 'Ajouter un déplacement' }),
    ).toBeTruthy();
    // Back on the form, the filled date stays unfocused.
    await waitFor(() =>
      expect(document.activeElement).toBe(screen.getByLabelText('Destination')),
    );
    expect((screen.getByLabelText('Date') as HTMLInputElement).value).toBe(
      '2026-11-03',
    );
    expect((screen.getByLabelText('Note') as HTMLTextAreaElement).value).toBe(
      'Note gardée',
    );

    await userEvent.click(screen.getByRole('button', { name: 'Enregistrer' }));
    await userEvent.click(
      await screen.findByRole('button', { name: 'Avancer' }),
    );
    expect(props.onCorrect).toHaveBeenCalledWith(17, 9, {
      expected_revision: 4,
      date: '2026-11-03',
    });
    await waitFor(() => expect(props.onSaved).toHaveBeenCalledWith('advanced'));
  });

  it('reads the box on a conflict and shows refusals at their field', async () => {
    const onInsert = vi
      .fn()
      .mockRejectedValueOnce(
        new ApiError(409, '', { code: 'box_movement_history_changed' }),
      )
      .mockRejectedValueOnce(
        new ApiError(409, '', { code: 'movement_before_creation' }),
      );
    const props = renderDialog({ onInsert });
    await fill('2026-11-03', fifteen.name);
    await userEvent.click(screen.getByRole('button', { name: 'Enregistrer' }));
    expect(await screen.findByRole('alert')).toHaveProperty(
      'textContent',
      t('missedMovementHistoryChanged'),
    );
    expect(props.onRefresh).toHaveBeenCalledTimes(1);
    await userEvent.click(screen.getByRole('button', { name: 'Enregistrer' }));
    const date = screen.getByLabelText('Date');
    await waitFor(() => expect(date.getAttribute('aria-invalid')).toBe('true'));
    expect(screen.getByText(t('movementBeforeCreationError'))).toBeTruthy();
    expect(onInsert).toHaveBeenCalledTimes(2);
  });

  it('resends the same request after a lost answer that wrote nothing', async () => {
    const onInsert = vi
      .fn()
      .mockRejectedValueOnce(new TypeError('network'))
      .mockResolvedValueOnce(box());
    const props = renderDialog({ onInsert });
    await fill('2026-11-03', fifteen.name);
    await userEvent.click(screen.getByRole('button', { name: 'Enregistrer' }));
    expect(await screen.findByRole('alert')).toHaveProperty(
      'textContent',
      t('missedEntryLostAnswer'),
    );
    await userEvent.click(screen.getByRole('button', { name: 'Enregistrer' }));
    await waitFor(() => expect(props.onSaved).toHaveBeenCalledTimes(1));
    expect(onInsert.mock.calls[1][1]).toBe(onInsert.mock.calls[0][1]);
  });

  const inserted = box({
    movements: [
      movement(10, '2026-11-03T11:00:00+00:00', ten, fifteen),
      movement(9, '2026-11-24T11:00:00+00:00', fifteen, twenty),
    ],
    movement_history_revision: 13,
  });
  const advanced = box({
    movements: [movement(9, '2026-11-03T11:00:00+00:00', ten, twenty)],
    movement_history_revision: 13,
  });
  const lost = () => new TypeError('network');

  /** Insert, lose the answer, fail the first read: the result is unknown. */
  async function loseInsertion(
    onRefresh: (boxId: number) => Promise<BoxDetail>,
  ) {
    const onInsert = vi.fn().mockRejectedValue(lost());
    const props = renderDialog({ onInsert, onRefresh });
    await fill('2026-11-03', fifteen.name);
    await userEvent.click(screen.getByRole('button', { name: 'Enregistrer' }));
    expect(await screen.findByRole('alert')).toHaveProperty(
      'textContent',
      t('missedEntryReadFailed'),
    );
    // Editing a field does not forget that the result is unknown.
    await userEvent.type(screen.getByLabelText('Note'), 'x');
    expect(screen.getByRole('button', { name: 'Enregistrer' })).toHaveProperty(
      'disabled',
      true,
    );
    return { onInsert, props };
  }

  /** Avancer, lose the answer, fail the first read. */
  async function loseAdvance(onRefresh: (boxId: number) => Promise<BoxDetail>) {
    const onInsert = vi.fn().mockRejectedValue(
      new ApiError(409, '', {
        code: 'movement_same_destination_as_next',
        next_movement: { id: 9, date: '2026-11-24', destination: twenty },
      }),
    );
    const onCorrect = vi.fn().mockRejectedValue(lost());
    const props = renderDialog({ onInsert, onCorrect, onRefresh });
    await fill('2026-11-03', twenty.name);
    await userEvent.click(screen.getByRole('button', { name: 'Enregistrer' }));
    await userEvent.click(
      await screen.findByRole('button', { name: 'Avancer' }),
    );
    expect(await screen.findByRole('alert')).toHaveProperty(
      'textContent',
      t('missedEntryReadFailed'),
    );
    expect(screen.getByRole('button', { name: 'Avancer' })).toHaveProperty(
      'disabled',
      true,
    );
    return { onCorrect, onInsert, props };
  }

  const failThen = (detail: BoxDetail) =>
    vi.fn().mockRejectedValueOnce(lost()).mockResolvedValueOnce(detail);

  it('insertion: Recharger that finds the movement closes as saved', async () => {
    const { onInsert, props } = await loseInsertion(failThen(inserted));
    await userEvent.click(screen.getByRole('button', { name: 'Recharger' }));
    await waitFor(() => expect(props.onSaved).toHaveBeenCalledWith('inserted'));
    expect(onInsert).toHaveBeenCalledTimes(1);
  });

  it('insertion: Recharger that finds nothing says nothing was written', async () => {
    const { onInsert, props } = await loseInsertion(failThen(box()));
    await userEvent.click(screen.getByRole('button', { name: 'Recharger' }));
    await waitFor(() =>
      expect(screen.getByRole('alert').textContent).toBe(
        t('missedEntryLostAnswer'),
      ),
    );
    expect(props.onSaved).not.toHaveBeenCalled();
    expect(onInsert).toHaveBeenCalledTimes(1);
    expect((screen.getByLabelText('Date') as HTMLInputElement).value).toBe(
      '2026-11-03',
    );
  });

  it('insertion: Recharger that fails again keeps the result unknown', async () => {
    const { onInsert, props } = await loseInsertion(
      vi.fn().mockRejectedValue(lost()),
    );
    await userEvent.click(screen.getByRole('button', { name: 'Recharger' }));
    await waitFor(() => expect(props.onRefresh).toHaveBeenCalledTimes(2));
    expect(screen.getByRole('alert').textContent).toBe(
      t('missedEntryReadFailed'),
    );
    expect(screen.getByRole('button', { name: 'Enregistrer' })).toHaveProperty(
      'disabled',
      true,
    );
    expect(props.onSaved).not.toHaveBeenCalled();
    expect(onInsert).toHaveBeenCalledTimes(1);
  });

  it('Avancer: Recharger that finds the new date closes as advanced', async () => {
    const { onCorrect, props } = await loseAdvance(failThen(advanced));
    await userEvent.click(screen.getByRole('button', { name: 'Recharger' }));
    await waitFor(() => expect(props.onSaved).toHaveBeenCalledWith('advanced'));
    expect(onCorrect).toHaveBeenCalledTimes(1);
  });

  it('Avancer: Recharger that finds the old date says nothing was written', async () => {
    const { onCorrect, props } = await loseAdvance(failThen(box()));
    await userEvent.click(screen.getByRole('button', { name: 'Recharger' }));
    await waitFor(() =>
      expect(screen.getByRole('alert').textContent).toBe(
        t('missedEntryLostAnswer'),
      ),
    );
    expect(props.onSaved).not.toHaveBeenCalled();
    expect(onCorrect).toHaveBeenCalledTimes(1);
  });

  it('Avancer: Recharger that fails again keeps the result unknown', async () => {
    const { onCorrect, props } = await loseAdvance(
      vi.fn().mockRejectedValue(lost()),
    );
    await userEvent.click(screen.getByRole('button', { name: 'Recharger' }));
    await waitFor(() => expect(props.onRefresh).toHaveBeenCalledTimes(2));
    expect(screen.getByRole('alert').textContent).toBe(
      t('missedEntryReadFailed'),
    );
    expect(screen.getByRole('button', { name: 'Avancer' })).toHaveProperty(
      'disabled',
      true,
    );
    expect(props.onSaved).not.toHaveBeenCalled();
    expect(onCorrect).toHaveBeenCalledTimes(1);
  });
});
