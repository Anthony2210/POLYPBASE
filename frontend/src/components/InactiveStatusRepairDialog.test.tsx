import { act, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { ComponentProps } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { ApiError } from '../api/client';
import type { BoxHistoryState } from '../hooks/useBoxHistory';
import { createTranslator } from '../i18n';
import type { ThermalZone } from '../types';
import type { HistoryEvent } from '../utils/boxHistory';
import { formatDisplayDate } from '../utils/dateFormat';
import {
  parseRepairList,
  repairRefusalMessage,
  type InactiveStatusRepairEvent,
  type InactiveStatusRepairPreview,
  type InactiveStatusRepairReceipt,
} from '../utils/inactiveStatusRepair';
import BoxDetailsHistory from './BoxDetailsHistory';
import InactiveStatusRepairDialog from './InactiveStatusRepairDialog';
import StatusTimeline from './StatusTimeline';

vi.mock('../hooks/useIsPhoneLayout', () => ({
  useIsPhoneLayout: () => false,
}));

const t = createTranslator('fr');
const day = (value: string) => formatDisplayDate(value);
const armoire = { id: 2, name: 'Armoire 4' };
const etuve = { id: 3, name: 'Étuve B' };
const fp = (char: string) => char.repeat(64);

const zones = [
  { id: 2, name: 'Armoire 4', is_active: true, organization: { id: 1 } },
  { id: 3, name: 'Étuve B', is_active: true, organization: { id: 1 } },
  { id: 4, name: 'Ancienne étuve', is_active: false, organization: { id: 1 } },
] as unknown as ThermalZone[];

const pairEvent: InactiveStatusRepairEvent = {
  audit_id: 41,
  transition: 'active->inactive',
  date: '2026-03-02',
  operations: ['cancel_pair'],
};
const inactiveEvent: InactiveStatusRepairEvent = {
  audit_id: 51,
  transition: 'active->inactive',
  date: '2026-04-10',
  operations: ['cancel_deactivation', 'extend_to_date'],
};
const classifiedEvent: InactiveStatusRepairEvent = {
  audit_id: 61,
  transition: 'pending_review->inactive',
  date: '2025-11-18',
  operations: ['qualify_active'],
};

function state(status: string, location = armoire, deactivated_on = null) {
  return { status, location, deactivated_on } as {
    status: string;
    location: typeof armoire | null;
    deactivated_on: string | null;
  };
}

function preview(
  overrides: Partial<InactiveStatusRepairPreview>,
): InactiveStatusRepairPreview {
  return {
    box_id: 17,
    operation: 'cancel_pair',
    stop_audit_id: 41,
    fingerprint: fp('a'),
    status: { before: state('active'), after: state('active') },
    events: [],
    periods: [],
    movements: [],
    ...overrides,
  };
}

const pairPreview = preview({
  events: [
    {
      audit_id: 41,
      transition: 'active->inactive',
      at: '2026-03-02T09:00:00+00:00',
      effect: 'removed',
      after: null,
    },
    {
      audit_id: 42,
      transition: 'inactive->active',
      at: '2026-03-05T09:00:00+00:00',
      effect: 'removed',
      after: null,
    },
  ],
  periods: [
    {
      effect: 'changed',
      before: { location: armoire },
      after: { location: armoire },
    },
    { effect: 'removed', before: { location: armoire }, after: null },
  ],
  movements: [
    {
      role: 'reactivation',
      effect: 'removed',
      before: {
        id: 9,
        kind: 'reactivation',
        date: '2026-03-05',
        from_location: null,
        to_location: armoire,
      },
      after: null,
    },
  ],
});

const movedPairPreview = preview({
  ...pairPreview,
  status: { before: state('active', etuve), after: state('active', etuve) },
  periods: [pairPreview.periods[0]],
  movements: [
    {
      role: 'reactivation',
      effect: 'reclassified',
      before: {
        id: 9,
        kind: 'reactivation',
        date: '2026-03-05',
        from_location: null,
        to_location: etuve,
      },
      after: {
        id: 9,
        kind: 'ordinary',
        date: '2026-03-05',
        from_location: armoire,
        to_location: etuve,
      },
    },
  ],
});

const stopEvent = {
  audit_id: 51,
  transition: 'active->inactive',
  at: '2026-04-10T08:00:00+00:00',
  effect: 'removed' as const,
  after: null,
};
const cancelPreview = preview({
  operation: 'cancel_deactivation',
  stop_audit_id: 51,
  fingerprint: fp('b'),
  status: { before: state('inactive', null as never), after: state('active') },
  events: [stopEvent],
  periods: [
    {
      effect: 'changed',
      before: { location: armoire },
      after: { location: armoire },
    },
  ],
});
const extendPreview = preview({
  ...cancelPreview,
  operation: 'extend_to_date',
  fingerprint: fp('c'),
  status: {
    before: state('inactive', null as never),
    after: { status: 'inactive', location: null, deactivated_on: '2026-04-20' },
  },
  events: [{ ...stopEvent, effect: 'changed' }],
});
const qualifyPreview = preview({
  operation: 'qualify_active',
  stop_audit_id: 61,
  fingerprint: fp('d'),
  status: { before: state('inactive', null as never), after: state('active') },
  events: [
    {
      audit_id: 61,
      transition: 'pending_review->inactive',
      at: '2025-11-18T10:00:00+00:00',
      effect: 'changed',
      after: {
        transition: 'pending_review->active',
        at: '2025-11-18T00:00:00+00:00',
      },
    },
  ],
});

type Route = { status: number; body: unknown };
let routes: Record<string, Route | (() => Route)>;
const fetchMock = vi.fn();

function routeKey(url: URL) {
  const operation = url.searchParams.get('operation') ?? '';
  const extra =
    url.searchParams.get('end_on') ?? url.searchParams.get('zone_id');
  return extra ? `${operation}:${extra}` : operation;
}

beforeEach(() => {
  window.localStorage.setItem('polypbase.activeOrganizationId', '1');
  routes = {};
  fetchMock.mockReset();
  fetchMock.mockImplementation(async (path: string) => {
    const url = new URL(path, window.location.origin);
    const route = routes[routeKey(url)];
    const { status, body } =
      typeof route === 'function'
        ? route()
        : (route ?? { status: 500, body: {} });
    return new Response(JSON.stringify(body), { status });
  });
  vi.stubGlobal('fetch', fetchMock);
  vi.stubGlobal(
    'ResizeObserver',
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    },
  );
});

/**
 * A ResizeObserver that reports only to the nodes it still watches in the
 * page, as browsers do, and a width switch for one label.
 */
function resizableLabel(label: string) {
  type Watch = { callback: ResizeObserverCallback; nodes: Element[] };
  const watches = new Set<Watch>();
  vi.stubGlobal(
    'ResizeObserver',
    class {
      watch: Watch;
      constructor(callback: ResizeObserverCallback) {
        this.watch = { callback, nodes: [] };
        watches.add(this.watch);
      }
      observe(node: Element) {
        this.watch.nodes.push(node);
      }
      unobserve() {}
      disconnect() {
        watches.delete(this.watch);
      }
    },
  );
  let narrow = false;
  const widths = vi
    .spyOn(HTMLElement.prototype, 'scrollWidth', 'get')
    .mockImplementation(function (this: HTMLElement) {
      return narrow && this.textContent === label ? 400 : 0;
    });
  return {
    resize(next: boolean) {
      narrow = next;
      act(() => {
        for (const watch of [...watches])
          if (watch.nodes.some((node) => node.isConnected))
            watch.callback([], {} as ResizeObserver);
      });
    },
    restore: () => widths.mockRestore(),
  };
}

afterEach(() => {
  vi.unstubAllGlobals();
  window.localStorage.clear();
});

function previewCalls() {
  return fetchMock.mock.calls
    .map(([path]) => new URL(path as string, window.location.origin))
    .filter((url) => url.pathname.endsWith('/preview/'))
    .map(routeKey);
}

function renderDialog(
  props: Partial<ComponentProps<typeof InactiveStatusRepairDialog>> = {},
) {
  const onApply = vi.fn(async () => ({
    receipt_id: 900,
    operation: (props.event ?? pairEvent).operations[0],
    stop_audit_id: (props.event ?? pairEvent).audit_id,
    fingerprint: fp('a'),
    replayed: false,
  }));
  const onApplied = vi.fn();
  const onClose = vi.fn();
  const view = render(
    <InactiveStatusRepairDialog
      boxId={17}
      event={pairEvent}
      zones={zones}
      t={t}
      onApply={onApply}
      onApplied={onApplied}
      onClose={onClose}
      {...props}
    />,
  );
  return { ...view, onApply, onApplied, onClose, ...props };
}

function figureOf(caption: HTMLElement) {
  const figure = caption.closest('figure');
  if (!figure) throw new Error('the caption must belong to a timeline');
  return figure;
}

function spoken(caption: string, index = 0) {
  const figure = figureOf(
    screen.getAllByText(caption, { selector: 'figcaption' })[index],
  );
  return Array.from(figure.querySelectorAll('ol li')).map(
    (item) => item.textContent,
  );
}

/** A stale event leaves only its reason and one focused Close button. */
function expectOnlyUnavailable() {
  const dialog = screen.getByRole('dialog');
  expect(screen.getByRole('alert').textContent).toBe(
    t('boxLifecycleRepairUnavailableError'),
  );
  expect(dialog.querySelectorAll('figure')).toHaveLength(0);
  expect(within(dialog).queryAllByRole('radio')).toHaveLength(0);
  expect(within(dialog).queryByRole('combobox')).toBeNull();
  expect(dialog.querySelector('svg')).toBeNull();
  expect(keptNote()).toBeNull();
  const buttons = within(dialog).getAllByRole('button');
  expect(buttons.map((button) => button.textContent)).toEqual([t('close')]);
  expect(document.activeElement).toBe(buttons[0]);
}

/** The sentence beside the only icon; null while no sentence is shown. */
function keptNote() {
  return (
    screen.getByRole('dialog').querySelector('form svg')?.parentElement
      ?.textContent ?? null
  );
}

describe('kept-data sentence', () => {
  it.each([
    [
      'a pair at the same location',
      pairEvent,
      'cancel_pair',
      pairPreview,
      'boxLifecycleRepairRecordsKeptNote',
    ],
    [
      'a pair in another location',
      pairEvent,
      'cancel_pair',
      movedPairPreview,
      'boxLifecycleRepairKeptNote',
    ],
    [
      'a still-inactive box',
      { ...inactiveEvent, operations: ['cancel_deactivation' as const] },
      'cancel_deactivation',
      cancelPreview,
      'boxLifecycleRepairKeptNote',
    ],
    [
      'a later stop',
      { ...inactiveEvent, operations: ['extend_to_date' as const] },
      null,
      null,
      'boxLifecycleRepairKeptNote',
    ],
    [
      'a classified box',
      classifiedEvent,
      null,
      null,
      'boxLifecycleRepairKeptNote',
    ],
  ] satisfies [
    string,
    InactiveStatusRepairEvent,
    string | null,
    InactiveStatusRepairPreview | null,
    Parameters<typeof t>[0],
  ][])('stays true for %s', async (_label, event, route, body, key) => {
    if (route) routes[route] = { status: 200, body };
    renderDialog({ event });
    await waitFor(() => expect(keptNote()).toBe(t(key)));
  });

  it('says nothing about moves until the pair preview has answered', () => {
    routes.cancel_pair = () => ({ status: 500, body: {} });
    fetchMock.mockImplementation(() => new Promise(() => {}));
    renderDialog();
    expect(keptNote()).toBeNull();
  });
});

describe('StatusTimeline', () => {
  it('reserves the date row only for a timeline with a point of change', () => {
    render(
      <>
        <StatusTimeline
          caption="Single"
          timeline={{ segments: [{ status: 'active' }], changes: [] }}
          t={t}
        />
        <StatusTimeline
          caption="Unproven"
          timeline={{
            segments: [{ status: 'unknown' }, { status: 'active' }],
            changes: [null],
          }}
          pendingLabel={null}
          t={t}
        />
      </>,
    );
    const track = (caption: string) =>
      figureOf(
        screen.getByText(caption, { selector: 'figcaption' }),
      ).querySelector('figcaption + div');
    expect(track('Single')?.hasAttribute('data-change')).toBe(false);
    // The row stays so a later date never moves the content, but has no mark.
    expect(track('Unproven')?.hasAttribute('data-change')).toBe(true);
    expect(track('Unproven')?.children[0].children).toHaveLength(1);
    expect(spoken('Unproven')).toEqual([
      t('subcultureUnknown'),
      t('boxLifecycleStatusActive'),
    ]);
  });

  it('writes each status in its bar, dates the change points and reads them aloud', () => {
    render(
      <StatusTimeline
        caption="Specimen"
        timeline={{
          segments: [
            { status: 'unknown' },
            { status: 'active', location: 'Armoire 4' },
            { status: 'stopped' },
          ],
          changes: ['2025-11-18', null],
        }}
        t={t}
      />,
    );
    const figure = figureOf(
      screen.getByText('Specimen', { selector: 'figcaption' }),
    );
    const bars = figure.querySelectorAll('[data-status]');
    expect(
      Array.from(bars).map((bar) => bar.getAttribute('data-status')),
    ).toEqual(['unknown', 'active', 'stopped']);
    expect(bars[0].textContent).toContain(t('subcultureUnknown'));
    expect(bars[1].textContent).toContain('Armoire 4');
    expect(bars[2].textContent).toContain(t('boxLifecycleRepairStopped'));
    expect(spoken('Specimen')).toEqual([
      t('subcultureUnknown'),
      t('boxLifecycleRepairChangeOn').replace('{date}', day('2025-11-18')),
      `${t('boxLifecycleStatusActive')}, Armoire 4`,
      t('boxLifecycleRepairDateToChoose'),
      t('boxLifecycleRepairStopped'),
    ]);
    expect(figure.querySelector('svg')).toBeNull();
  });
});

describe('inactive status repair helpers', () => {
  it('keeps only known operations and drops events without one', () => {
    expect(
      parseRepairList(
        JSON.stringify({
          results: [
            { ...pairEvent, operations: ['cancel_pair', 'future_operation'] },
            { ...inactiveEvent, operations: ['future_operation'] },
          ],
        }),
      ),
    ).toEqual([pairEvent]);
    expect(() => parseRepairList('{"results":[{"audit_id":"41"}]}')).toThrow();
  });

  it.each([
    ['inactive_repair_forbidden', 403, {}, t('boxLifecycleRepairForbidden')],
    [
      'inactive_repair_not_found',
      404,
      {},
      t('boxLifecycleRepairNotFoundError'),
    ],
    ['inactive_repair_invalid', 400, {}, t('boxLifecycleRepairInvalidError')],
    [
      'inactive_repair_zone_invalid',
      400,
      {},
      t('boxLifecycleRepairZoneInvalidError'),
    ],
    [
      'inactive_repair_end_invalid',
      400,
      { stopped_on: '2026-04-10', latest_end_on: '2026-12-24' },
      t('boxLifecycleRepairEndInvalidError')
        .replace('{stoppedOn}', day('2026-04-10'))
        .replace('{latestOn}', day('2026-12-24')),
    ],
    ['box_transferred', 409, {}, t('boxInfoTransferred')],
    ['inactive_repair_merged', 409, {}, t('boxLifecycleRepairMergedError')],
    ['inactive_repair_unproven', 409, {}, t('boxLifecycleRepairUnprovenError')],
    ['inactive_repair_stale', 409, {}, t('boxLifecycleRepairStaleError')],
    [
      'inactive_repair_pair_required',
      409,
      {
        blocking_event: {
          audit_id: 42,
          transition: 'inactive->active',
          date: '2026-03-05',
        },
      },
      t('boxLifecycleRepairPairRequiredError').replace(
        '{date}',
        day('2026-03-05'),
      ),
    ],
    [
      'inactive_repair_movement_conflict',
      409,
      { blocking_movement: { id: 3, kind: 'ordinary', date: '2026-04-12' } },
      t('boxLifecycleRepairMovementConflictError').replace(
        '{date}',
        day('2026-04-12'),
      ),
    ],
    [
      'box_movement_week_conflict',
      409,
      { iso_week_start: '2026-03-02', iso_year: 2026, iso_week: 10 },
      t('boxLifecycleRepairWeekConflictError').replace(
        '{date}',
        day('2026-03-02'),
      ),
    ],
    [
      'inactive_repair_historical_movement',
      409,
      {
        blocking_historical_movement: {
          id: 5,
          iso_year: 2026,
          iso_week: 15,
          week_start: '2026-04-06',
        },
      },
      t('boxLifecycleRepairHistoricalMovementError').replace(
        '{date}',
        day('2026-04-06'),
      ),
    ],
    [
      'inactive_repair_record_conflict',
      409,
      {
        blocking_record: {
          id: 8,
          date: '2026-04-15',
          week_start: '2026-04-13',
          temporal_precision: 'exact_date',
        },
      },
      t('boxLifecycleRepairRecordConflictError').replace(
        '{date}',
        day('2026-04-15'),
      ),
    ],
    [
      'inactive_repair_transplant_conflict',
      409,
      { blocking_transplant: { id: 6, date: '2026-04-16' } },
      t('boxLifecycleRepairTransplantConflictError').replace(
        '{date}',
        day('2026-04-16'),
      ),
    ],
  ])('explains %s in a plain sentence', (code, status, facts, expected) => {
    const message = repairRefusalMessage(
      { code, status, facts: facts as Record<string, unknown> },
      t,
    );
    expect(message).toBe(expected);
    expect(message).not.toContain('{');
  });

  it('falls back to a generic sentence for an unknown failure', () => {
    expect(repairRefusalMessage(null, t)).toBe(t('commonRequestFailed'));
  });
});

describe('InactiveStatusRepairDialog: stopped then restarted', () => {
  it('makes a location cut short after a resize reachable by keyboard', async () => {
    routes.cancel_pair = { status: 200, body: pairPreview };
    const label = resizableLabel('Armoire 4');
    try {
      renderDialog();
      const dialog = screen.getByRole('dialog', {
        name: t('boxLifecycleRepairPairTitle'),
      });
      const name = `${t('boxLifecycleStatusActive')}, Armoire 4`;
      await waitFor(() =>
        expect(
          within(dialog).getByRole('button', {
            name: t('boxLifecycleRepairRemoveSubmit'),
          }),
        ).toHaveProperty('disabled', false),
      );
      expect(within(dialog).queryAllByRole('button', { name })).toHaveLength(0);
      label.resize(true);
      const [trigger] = within(dialog).getAllByRole('button', { name });
      expect(trigger.tabIndex).toBe(0);
      act(() => trigger.focus());
      expect(screen.getByRole('tooltip').textContent).toBe(name);
    } finally {
      label.restore();
    }
  });

  it('previews the interruption and applies the previewed fingerprint once', async () => {
    routes.cancel_pair = { status: 200, body: pairPreview };
    const user = userEvent.setup();
    let resolve: () => void = () => {};
    const { onApply, onApplied } = renderDialog({
      onApply: vi.fn(
        () =>
          new Promise<InactiveStatusRepairReceipt>((done) => {
            resolve = () =>
              done({
                receipt_id: 900,
                operation: 'cancel_pair',
                stop_audit_id: 41,
                fingerprint: fp('a'),
                replayed: false,
              });
          }),
      ),
    });
    const dialog = screen.getByRole('dialog', {
      name: t('boxLifecycleRepairPairTitle'),
    });
    const submit = within(dialog).getByRole('button', {
      name: t('boxLifecycleRepairRemoveSubmit'),
    }) as HTMLButtonElement;
    expect(submit.disabled).toBe(true);
    await waitFor(() => expect(submit.disabled).toBe(false));

    expect(spoken(t('boxLifecycleRepairToday'))).toEqual([
      `${t('boxLifecycleStatusActive')}, Armoire 4`,
      t('boxLifecycleRepairChangeOn').replace('{date}', day('2026-03-02')),
      t('boxLifecycleRepairStopped'),
      t('boxLifecycleRepairChangeOn').replace('{date}', day('2026-03-05')),
      `${t('boxLifecycleStatusActive')}, Armoire 4`,
    ]);
    expect(spoken(t('boxLifecycleRepairAfter'))).toEqual([
      `${t('boxLifecycleStatusActive')}, Armoire 4`,
    ]);
    expect(screen.queryByText(/Un déplacement reste/)).toBeNull();
    // The only icon of the body sits beside the kept-data sentence.
    const icons = dialog.querySelectorAll('form svg');
    expect(icons).toHaveLength(1);
    expect(icons[0].parentElement?.textContent).toBe(
      t('boxLifecycleRepairRecordsKeptNote'),
    );

    await user.dblClick(submit);
    await user.click(submit);
    expect(onApply).toHaveBeenCalledTimes(1);
    expect(onApply).toHaveBeenCalledWith({
      operation: 'cancel_pair',
      stop_audit_id: 41,
      expected_fingerprint: fp('a'),
    });
    await act(async () => resolve());
    expect(onApplied).toHaveBeenCalledTimes(1);
  });

  it('says that a move stays on the restart date when the location changed', async () => {
    routes.cancel_pair = { status: 200, body: movedPairPreview };
    renderDialog();
    expect(
      await screen.findByText(
        t('boxLifecycleRepairMoveKeptNote')
          .replace('{date}', day('2026-03-05'))
          .replace('{from}', 'Armoire 4')
          .replace('{to}', 'Étuve B'),
      ),
    ).toBeTruthy();
    expect(spoken(t('boxLifecycleRepairAfter'))).toEqual([
      `${t('boxLifecycleStatusActive')}, Armoire 4`,
      t('boxLifecycleRepairChangeOn').replace('{date}', day('2026-03-05')),
      `${t('boxLifecycleStatusActive')}, Étuve B`,
    ]);
  });
});

describe('InactiveStatusRepairDialog: still inactive', () => {
  it('asks for one of two choices, each with its own timeline', async () => {
    routes.cancel_deactivation = { status: 200, body: cancelPreview };
    routes['extend_to_date:2026-04-20'] = { status: 200, body: extendPreview };
    const user = userEvent.setup();
    const { onApply } = renderDialog({ event: inactiveEvent });
    expect(
      screen.getByRole('dialog', {
        name: t('boxLifecycleRepairInactiveTitle'),
      }),
    ).toBeTruthy();
    const mistake = screen.getByRole('radio', {
      name: t('boxLifecycleRepairMistakeChoice'),
    }) as HTMLInputElement;
    const later = screen.getByRole('radio', {
      name: t('boxLifecycleRepairLaterStopChoice'),
    }) as HTMLInputElement;
    expect(mistake.checked).toBe(false);
    expect(later.checked).toBe(false);
    const submit = screen.getByRole('button', {
      name: t('boxLifecycleRepairActivateSubmit'),
    }) as HTMLButtonElement;
    expect(submit.disabled).toBe(true);
    await waitFor(() =>
      expect(spoken(t('boxLifecycleRepairToday'))[0]).toBe(
        `${t('boxLifecycleStatusActive')}, Armoire 4`,
      ),
    );
    expect(spoken(t('boxLifecycleRepairAfter'), 0)).toEqual([
      `${t('boxLifecycleStatusActive')}, Armoire 4`,
    ]);
    expect(spoken(t('boxLifecycleRepairAfter'), 1)[1]).toBe(
      t('boxLifecycleRepairDateToChoose'),
    );
    const choices = screen.getByRole('group', {
      name: t('boxLifecycleRepairInactiveTitle'),
    });
    expect(choices.querySelector('svg')).toBeNull();

    await user.click(mistake);
    expect(submit.disabled).toBe(false);
    expect(mistake.closest('[data-selected]')).not.toBeNull();

    await user.click(later);
    const dateSubmit = screen.getByRole('button', {
      name: t('boxLifecycleRepairDateSubmit'),
    }) as HTMLButtonElement;
    expect(dateSubmit).toBe(submit);
    expect(dateSubmit.disabled).toBe(true);
    await user.type(
      screen.getByLabelText(t('boxLifecycleRepairLastTrackedDay')),
      '2026-04-20',
    );
    await waitFor(() => expect(dateSubmit.disabled).toBe(false));
    // The end shows the last tracked day, never the following midnight.
    expect(spoken(t('boxLifecycleRepairAfter'), 1)[1]).toBe(
      t('boxLifecycleRepairChangeOn').replace('{date}', day('2026-04-20')),
    );
    await user.click(dateSubmit);
    expect(onApply).toHaveBeenCalledWith({
      operation: 'extend_to_date',
      stop_audit_id: 51,
      end_on: '2026-04-20',
      expected_fingerprint: fp('c'),
    });
  });

  it('explains an end date the server refuses, with both limits', async () => {
    routes.cancel_deactivation = { status: 200, body: cancelPreview };
    routes['extend_to_date:2026-04-01'] = {
      status: 400,
      body: {
        code: 'inactive_repair_end_invalid',
        detail: 'Choose a later end date no later than today.',
        stopped_on: '2026-04-10',
        latest_end_on: '2026-12-24',
      },
    };
    const user = userEvent.setup();
    renderDialog({ event: inactiveEvent });
    await user.type(
      screen.getByLabelText(t('boxLifecycleRepairLastTrackedDay')),
      '2026-04-01',
    );
    expect(
      await screen.findByText(
        t('boxLifecycleRepairEndInvalidError')
          .replace('{stoppedOn}', day('2026-04-10'))
          .replace('{latestOn}', day('2026-12-24')),
      ),
    ).toBeTruthy();
    expect(
      (
        screen.getByRole('button', {
          name: t('boxLifecycleRepairDateSubmit'),
        }) as HTMLButtonElement
      ).disabled,
    ).toBe(true);
  });

  it('preselects the only choice the server offers', () => {
    routes.cancel_deactivation = { status: 200, body: cancelPreview };
    renderDialog({
      event: { ...inactiveEvent, operations: ['cancel_deactivation'] },
    });
    expect(
      (
        screen.getByRole('radio', {
          name: t('boxLifecycleRepairMistakeChoice'),
        }) as HTMLInputElement
      ).checked,
    ).toBe(true);
    expect(
      screen.queryByRole('radio', {
        name: t('boxLifecycleRepairLaterStopChoice'),
      }),
    ).toBeNull();
  });
});

describe('InactiveStatusRepairDialog: classified inactive', () => {
  it('shows the after date only once a preview proves it', async () => {
    routes['qualify_active:3'] = {
      status: 200,
      body: {
        ...qualifyPreview,
        events: [
          {
            ...qualifyPreview.events[0],
            after: {
              transition: 'pending_review->active',
              at: '2025-11-19T00:00:00+00:00',
            },
          },
        ],
      },
    };
    routes['qualify_active:2'] = {
      status: 200,
      body: {
        ...qualifyPreview,
        events: [{ ...qualifyPreview.events[0], after: null }],
      },
    };
    const user = userEvent.setup();
    renderDialog({ event: classifiedEvent });
    const afterFigure = () =>
      figureOf(
        screen.getByText(t('boxLifecycleRepairAfter'), {
          selector: 'figcaption',
        }),
      );
    // No location yet: the list date is not the server's proof of the day.
    expect(afterFigure().textContent).not.toContain('—');
    expect(afterFigure().textContent).not.toContain(day('2025-11-18'));
    expect(afterFigure().textContent).not.toContain(
      t('boxLifecycleRepairDateToChoose'),
    );
    expect(spoken(t('boxLifecycleRepairAfter'))).toEqual([
      t('subcultureUnknown'),
      t('boxLifecycleStatusActive'),
    ]);

    const select = screen.getByLabelText(t('zoneLabel'));
    await user.selectOptions(select, '3');
    await waitFor(() =>
      expect(spoken(t('boxLifecycleRepairAfter'))).toEqual([
        t('subcultureUnknown'),
        t('boxLifecycleRepairChangeOn').replace('{date}', day('2025-11-19')),
        `${t('boxLifecycleStatusActive')}, Armoire 4`,
      ]),
    );

    // A preview without the instant proves nothing: still no mark.
    await user.selectOptions(select, '2');
    await waitFor(() =>
      expect(spoken(t('boxLifecycleRepairAfter'))).toEqual([
        t('subcultureUnknown'),
        `${t('boxLifecycleStatusActive')}, Armoire 4`,
      ]),
    );
    expect(afterFigure().textContent).not.toContain(day('2025-11-18'));
  });

  it('requires a location that is never preselected', async () => {
    routes['qualify_active:3'] = {
      status: 200,
      body: {
        ...qualifyPreview,
        status: { ...qualifyPreview.status, after: state('active', etuve) },
      },
    };
    const user = userEvent.setup();
    const { onApply } = renderDialog({ event: classifiedEvent });
    expect(
      screen.getByRole('dialog', {
        name: t('boxLifecycleRepairClassifiedTitle'),
      }),
    ).toBeTruthy();
    const select = screen.getByLabelText(t('zoneLabel')) as HTMLSelectElement;
    expect(select.value).toBe('');
    expect(
      Array.from(select.options).map((option) => option.textContent),
    ).toEqual([t('commonChooseLocation'), 'Armoire 4', 'Étuve B']);
    const submit = screen.getByRole('button', {
      name: t('boxLifecycleRepairActivateSubmit'),
    }) as HTMLButtonElement;
    expect(submit.disabled).toBe(true);
    expect(spoken(t('boxLifecycleRepairToday'))).toEqual([
      t('subcultureUnknown'),
      t('boxLifecycleRepairChangeOn').replace('{date}', day('2025-11-18')),
      t('boxLifecycleRepairStopped'),
    ]);
    expect(previewCalls()).toEqual([]);

    await user.selectOptions(select, '3');
    await waitFor(() => expect(submit.disabled).toBe(false));
    expect(spoken(t('boxLifecycleRepairAfter'))).toEqual([
      t('subcultureUnknown'),
      t('boxLifecycleRepairChangeOn').replace('{date}', day('2025-11-18')),
      `${t('boxLifecycleStatusActive')}, Étuve B`,
    ]);
    await user.click(submit);
    expect(onApply).toHaveBeenCalledWith({
      operation: 'qualify_active',
      stop_audit_id: 61,
      zone_id: 3,
      expected_fingerprint: fp('d'),
    });
  });
});

describe('InactiveStatusRepairDialog: refusals and stale history', () => {
  it('reloads a stale preview and applies only after a new click', async () => {
    let served = 0;
    routes.cancel_pair = () => {
      served += 1;
      return {
        status: 200,
        body: { ...pairPreview, fingerprint: fp(served === 1 ? 'a' : 'e') },
      };
    };
    const user = userEvent.setup();
    const onApply = vi
      .fn()
      .mockRejectedValueOnce(
        new ApiError(409, 'The repair plan changed. Preview it again.', {
          code: 'inactive_repair_stale',
          detail: 'The repair plan changed. Preview it again.',
        }),
      )
      .mockResolvedValueOnce({
        receipt_id: 901,
        operation: 'cancel_pair',
        stop_audit_id: 41,
        fingerprint: fp('e'),
        replayed: false,
      });
    const { onApplied } = renderDialog({ onApply });
    const submit = screen.getByRole('button', {
      name: t('boxLifecycleRepairRemoveSubmit'),
    }) as HTMLButtonElement;
    await waitFor(() => expect(submit.disabled).toBe(false));
    await user.click(submit);

    expect(await screen.findByRole('alert')).toHaveProperty(
      'textContent',
      t('boxLifecycleRepairStaleError'),
    );
    await waitFor(() => expect(served).toBe(2));
    await waitFor(() => expect(submit.disabled).toBe(false));
    expect(onApply).toHaveBeenCalledTimes(1);
    expect(onApplied).not.toHaveBeenCalled();

    await user.click(submit);
    expect(onApply).toHaveBeenLastCalledWith({
      operation: 'cancel_pair',
      stop_audit_id: 41,
      expected_fingerprint: fp('e'),
    });
    expect(onApplied).toHaveBeenCalledTimes(1);
  });

  it('says the repair is no longer possible when the reloaded preview is refused', async () => {
    let served = 0;
    routes.cancel_pair = () => {
      served += 1;
      return served === 1
        ? { status: 200, body: pairPreview }
        : {
            status: 409,
            body: { code: 'inactive_repair_stale', detail: 'No evidence.' },
          };
    };
    const user = userEvent.setup();
    const onApply = vi.fn().mockRejectedValue(
      new ApiError(409, '', {
        code: 'inactive_repair_stale',
        detail: 'The repair plan changed. Preview it again.',
      }),
    );
    const { onApplied } = renderDialog({ onApply });
    const submit = screen.getByRole('button', {
      name: t('boxLifecycleRepairRemoveSubmit'),
    }) as HTMLButtonElement;
    await waitFor(() => expect(submit.disabled).toBe(false));
    await user.click(submit);

    await waitFor(() => expect(served).toBe(2));
    await waitFor(() => expectOnlyUnavailable());
    expect(submit.isConnected).toBe(false);
    expect(onApply).toHaveBeenCalledTimes(1);
    expect(onApplied).not.toHaveBeenCalled();
  });

  it('shows the blocking fact of an apply refusal and keeps the dialog open', async () => {
    routes.cancel_pair = { status: 200, body: pairPreview };
    const user = userEvent.setup();
    const { onApplied } = renderDialog({
      onApply: vi.fn().mockRejectedValue(
        new ApiError(409, '', {
          code: 'inactive_repair_record_conflict',
          detail: 'A record lies inside the interval.',
          blocking_record: {
            id: 8,
            date: '2026-03-03',
            week_start: '2026-03-02',
            temporal_precision: 'exact_date',
          },
        }),
      ),
    });
    const submit = screen.getByRole('button', {
      name: t('boxLifecycleRepairRemoveSubmit'),
    }) as HTMLButtonElement;
    await waitFor(() => expect(submit.disabled).toBe(false));
    await user.click(submit);
    expect((await screen.findByRole('alert')).textContent).toBe(
      t('boxLifecycleRepairRecordConflictError').replace(
        '{date}',
        day('2026-03-03'),
      ),
    );
    expect(onApplied).not.toHaveBeenCalled();
    expect(screen.getByRole('dialog')).toBeTruthy();
  });

  it('says the repair is no longer possible when the preview is stale', async () => {
    routes.cancel_pair = {
      status: 409,
      body: { code: 'inactive_repair_stale', detail: 'No evidence.' },
    };
    const user = userEvent.setup();
    const { onClose } = renderDialog();
    await waitFor(() => expectOnlyUnavailable());
    await user.click(screen.getByRole('button', { name: t('close') }));
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('keeps only the reason when one choice of a still inactive box is stale', async () => {
    routes.cancel_deactivation = {
      status: 409,
      body: { code: 'inactive_repair_stale', detail: 'No evidence.' },
    };
    renderDialog({ event: inactiveEvent });
    await waitFor(() => expectOnlyUnavailable());
    expect(
      screen.queryByLabelText(t('boxLifecycleRepairLastTrackedDay')),
    ).toBeNull();
  });

  it('offers a retry when the preview cannot be read', async () => {
    let attempts = 0;
    routes.cancel_pair = () => {
      attempts += 1;
      return attempts === 1
        ? { status: 500, body: {} }
        : { status: 200, body: pairPreview };
    };
    const user = userEvent.setup();
    renderDialog();
    await user.click(
      await screen.findByRole('button', { name: t('commonTryAgain') }),
    );
    await waitFor(() =>
      expect(
        (
          screen.getByRole('button', {
            name: t('boxLifecycleRepairRemoveSubmit'),
          }) as HTMLButtonElement
        ).disabled,
      ).toBe(false),
    );
  });

  it('rejects a preview that belongs to another box', async () => {
    routes.cancel_pair = {
      status: 200,
      body: { ...pairPreview, box_id: 99 },
    };
    renderDialog();
    expect((await screen.findByRole('alert')).textContent).toBe(
      t('commonRequestFailed'),
    );
  });

  it('drops the answer when the dialog closes during apply, as on a box change', async () => {
    routes.cancel_pair = { status: 200, body: pairPreview };
    const user = userEvent.setup();
    let resolve: () => void = () => {};
    const { onApplied, unmount } = renderDialog({
      onApply: vi.fn(
        () =>
          new Promise<InactiveStatusRepairReceipt>((done) => {
            resolve = () =>
              done({
                receipt_id: 900,
                operation: 'cancel_pair',
                stop_audit_id: 41,
                fingerprint: fp('a'),
                replayed: true,
              });
          }),
      ),
    });
    const submit = screen.getByRole('button', {
      name: t('boxLifecycleRepairRemoveSubmit'),
    }) as HTMLButtonElement;
    await waitFor(() => expect(submit.disabled).toBe(false));
    await user.click(submit);
    unmount();
    await act(async () => resolve());
    expect(onApplied).not.toHaveBeenCalled();
  });
});

describe('BoxDetailsHistory repair entries', () => {
  const actor = {
    first_name: 'Nina',
    last_name: 'Example',
    email: 'nina@example.test',
  };
  function lifecycle(
    auditId: number,
    kind: HistoryEvent['kind'],
    occurredAt: string,
  ): HistoryEvent {
    return {
      id: `lifecycle:${auditId}`,
      kind,
      temporal_precision: kind === 'qualification' ? 'unresolved' : 'exact',
      occurred_at: occurredAt,
      iso_year: null,
      iso_week: null,
      from_thermal_zone: kind === 'deactivation' ? armoire : null,
      to_thermal_zone: null,
      actor,
      provenance: 'lifecycle_audit',
      evidence: { audit_id: auditId },
      reconciliation_status: 'recorded',
      recorded_movement_id: null,
      can_correct: false,
      notes: '',
    };
  }
  const history: BoxHistoryState = {
    events: [
      lifecycle(51, 'deactivation', '2026-04-10T08:00:00Z'),
      lifecycle(61, 'qualification', '2025-11-18T10:00:00Z'),
    ],
    loading: false,
    failed: false,
    retry: () => {},
  };

  function renderHistory(
    props: Partial<ComponentProps<typeof BoxDetailsHistory>>,
  ) {
    return render(
      <BoxDetailsHistory
        history={history}
        language="fr"
        locations={[]}
        measurements={[]}
        onSelectBox={() => {}}
        {...props}
      />,
    );
  }

  it('offers the repair only on events the server lists', async () => {
    const user = userEvent.setup();
    const onRepairStatus = vi.fn();
    renderHistory({
      repairs: [{ ...inactiveEvent }, classifiedEvent],
      onRepairStatus,
    });
    const classified = screen
      .getAllByText(t('boxLifecycleRepairClassifiedEvent'))[0]
      .closest('[role="row"]') as HTMLElement;
    expect(classified.textContent).toContain(day('2025-11-18'));
    const menus = screen.getAllByRole('button', {
      name: t('boxHeaderMoreActions'),
    });
    expect(menus).toHaveLength(2);
    await user.click(within(classified).getByRole('button'));
    await user.click(
      await screen.findByRole('menuitem', {
        name: t('boxLifecycleRepairAction'),
      }),
    );
    expect(onRepairStatus).toHaveBeenCalledWith(
      classifiedEvent,
      expect.any(HTMLButtonElement),
    );
  });

  it('hides the classified row and every menu without listed repairs or a handler', () => {
    const { rerender } = renderHistory({
      repairs: [],
      onRepairStatus: vi.fn(),
    });
    expect(
      screen.queryAllByText(t('boxLifecycleRepairClassifiedEvent')),
    ).toEqual([]);
    expect(
      screen.queryByRole('button', { name: t('boxHeaderMoreActions') }),
    ).toBeNull();
    rerender(
      <BoxDetailsHistory
        history={history}
        language="fr"
        locations={[]}
        measurements={[]}
        onSelectBox={() => {}}
        repairs={[inactiveEvent, classifiedEvent]}
      />,
    );
    expect(
      screen.queryAllByText(t('boxLifecycleRepairClassifiedEvent')),
    ).toEqual([]);
    expect(
      screen.queryByRole('button', { name: t('boxHeaderMoreActions') }),
    ).toBeNull();
  });
});
