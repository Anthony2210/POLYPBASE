import { act, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { ComponentProps } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { ApiError } from '../api/client';
import { createTranslator } from '../i18n';
import type { BoxDetail } from '../types';
import { formatDisplayDate } from '../utils/dateFormat';
import {
  removalRefusalMessage,
  type MovementRemovalPreview,
  type MovementRemovalReceipt,
} from '../utils/movementRemoval';
import MovementRemovalDialog from './MovementRemovalDialog';
import StatusTimeline from './StatusTimeline';
import {
  resizableLabel,
  stubQuietResizeObserver,
} from '../test/resizeObserver';

const t = createTranslator('fr');
const day = (value: string) => formatDisplayDate(value);
const fp = (char: string) => char.repeat(64);
const armoire = { id: 2, name: 'Armoire 4' };
const etuve = { id: 3, name: 'Étuve B' };
const bassin = { id: 4, name: 'Bassin 12' };

function moved(
  id: number,
  date: string,
  from: typeof armoire,
  to: typeof armoire,
  role: 'selected' | 'return_to_same_location' = 'selected',
) {
  return {
    id,
    role,
    kind: 'ordinary',
    moved_at: `${date}T10:00:00+00:00`,
    date,
    from_location: from,
    to_location: to,
    note: '',
  };
}

function preview(
  overrides: Partial<MovementRemovalPreview> = {},
): MovementRemovalPreview {
  return {
    box_id: 17,
    movement_id: 30,
    fingerprint: fp('a'),
    removed_movements: [moved(30, '2026-03-02', armoire, etuve)],
    removed_together: false,
    next_movement: {
      ...moved(31, '2026-04-06', etuve, bassin),
      role: 'next_departure',
      effect: 'origin_changed',
      from_location: { before: etuve, after: armoire },
    },
    current_location: { before: bassin, after: bassin, changed: false },
    periods: [
      {
        effect: 'changed',
        before: { location: armoire },
        after: { location: armoire },
      },
      { effect: 'removed', before: { location: etuve }, after: null },
    ],
    deactivation_kept: null,
    ...overrides,
  };
}

const lastPreview = preview({
  next_movement: null,
  current_location: { before: etuve, after: armoire, changed: true },
});

const pairPreview = preview({
  removed_movements: [
    moved(30, '2026-03-02', armoire, etuve),
    moved(32, '2026-03-16', etuve, armoire, 'return_to_same_location'),
  ],
  removed_together: true,
  next_movement: {
    ...moved(31, '2026-04-06', armoire, bassin),
    role: 'next_departure',
    effect: 'relinked',
    from_location: { before: armoire, after: armoire },
  },
});

type Route = { status: number; body: unknown };
/** A box read whose history holds these movements. */
const holding = (...ids: number[]) =>
  ({ id: 17, movements: ids.map((id) => ({ id })) }) as unknown as BoxDetail;
let route: Route | (() => Route | Promise<Route>);
const fetchMock = vi.fn();

beforeEach(() => {
  window.localStorage.setItem('polypbase.activeOrganizationId', '1');
  route = { status: 200, body: preview() };
  fetchMock.mockReset();
  fetchMock.mockImplementation(async () => {
    const { status, body } =
      typeof route === 'function' ? await route() : route;
    return new Response(JSON.stringify(body), { status });
  });
  vi.stubGlobal('fetch', fetchMock);
  stubQuietResizeObserver();
});

afterEach(() => {
  vi.unstubAllGlobals();
  window.localStorage.clear();
});

const receipt: MovementRemovalReceipt = {
  box_id: 17,
  movement_ids: [30],
  audit_ids: [700],
  fingerprint: fp('a'),
  current_location_changed: false,
  replayed: false,
};

function renderDialog(
  props: Partial<ComponentProps<typeof MovementRemovalDialog>> = {},
) {
  const onApply = vi.fn(async () => receipt);
  const onApplied = vi.fn();
  const onClose = vi.fn();
  const onReadBox = vi.fn(async () => holding(30));
  const onPendingRequest = vi.fn();
  const view = render(
    <MovementRemovalDialog
      boxId={17}
      boxCode="AAU-1.001"
      movementId={30}
      t={t}
      onApply={onApply}
      onApplied={onApplied}
      onClose={onClose}
      onReadBox={onReadBox}
      onPendingRequest={onPendingRequest}
      {...props}
    />,
  );
  return {
    ...view,
    onApply,
    onApplied,
    onClose,
    onReadBox,
    onPendingRequest,
    ...props,
  };
}

function spoken(caption: string) {
  const figure = screen
    .getByText(caption, { selector: 'figcaption' })
    .closest('figure');
  if (!figure) throw new Error('the caption must belong to a timeline');
  return Array.from(figure.querySelectorAll('ol li')).map(
    (item) => item.textContent,
  );
}

const kindKeys: Record<string, Parameters<typeof t>[0]> = {
  ordinary: 'movementKindOrdinary',
  qualification: 'movementKindQualification',
  reactivation: 'movementKindReactivation',
  unclassified: 'movementKindUnclassified',
};

const submit = (name = t('adminLabDeleteLocation')) =>
  screen.getByRole('button', { name });

async function ready() {
  await waitFor(() => expect(submit()).toHaveProperty('disabled', false));
}

describe('MovementRemovalDialog', () => {
  it('previews a middle movement with compact bars and one note', async () => {
    renderDialog();
    const dialog = screen.getByRole('dialog', {
      name: t('movementRemovalTitle'),
    });
    expect(t('movementRemovalTitle')).toBe('Supprimer ce déplacement ?');
    expect(within(dialog).getByText('AAU-1.001')).toBeTruthy();
    // Cancel is the default focus; the confirm button says Supprimer.
    expect(submit().querySelector('[data-shown]')?.textContent).toBe(
      'Supprimer',
    );
    expect(document.activeElement).toBe(
      within(dialog).getByRole('button', { name: t('cancel') }),
    );
    expect(submit()).toHaveProperty('disabled', true);
    await ready();
    expect(fetchMock.mock.calls[0][0]).toBe(
      '/api/boxes/17/movements/30/removal/preview/',
    );
    expect(spoken(t('auditPrevious'))).toEqual([
      'Armoire 4',
      t('movementTimelineChangeRemoved').replace('{date}', day('2026-03-02')),
      'Étuve B',
      t('boxLifecycleRepairChangeOn').replace('{date}', day('2026-04-06')),
      'Bassin 12',
    ]);
    expect(spoken(t('auditNew'))).toEqual([
      'Armoire 4',
      t('boxLifecycleRepairChangeOn').replace('{date}', day('2026-04-06')),
      'Bassin 12',
    ]);
    expect(dialog.querySelector('s')?.textContent).toBe(day('2026-03-02'));
    for (const figure of dialog.querySelectorAll('figure'))
      expect((figure as HTMLElement).dataset.variant).toBe('compact');
    // One note only: no outcome sentence, no icon, no temperature sentence.
    expect(
      within(dialog).getByText('Les relevés ne changent pas.'),
    ).toBeTruthy();
    expect(dialog.querySelector('svg:not(.box-dialog-close svg)')).toBeNull();
    expect(dialog.querySelectorAll('.box-dialog-body p')).toHaveLength(1);
    const reason = within(dialog).getByLabelText(t('movementRemovalReason'));
    expect(reason.tagName).toBe('INPUT');
    expect(reason).toHaveProperty('maxLength', 240);
  });

  it('names the previous location again after the last movement', async () => {
    route = { status: 200, body: lastPreview };
    renderDialog();
    await ready();
    expect(spoken(t('auditNew'))).toEqual(['Armoire 4']);
    expect(spoken(t('auditPrevious'))).toEqual([
      'Armoire 4',
      t('movementTimelineChangeRemoved').replace('{date}', day('2026-03-02')),
      'Étuve B',
    ]);
  });

  it('shows a kept tracking end in both bars', async () => {
    route = {
      status: 200,
      body: preview({
        next_movement: null,
        deactivation_kept: {
          audit_id: 9,
          transition: 'active->inactive',
          date: '2026-05-04',
        },
      }),
    };
    renderDialog();
    await ready();
    const stop = t('boxLifecycleRepairChangeOn').replace(
      '{date}',
      day('2026-05-04'),
    );
    expect(spoken(t('auditPrevious'))).toEqual([
      'Armoire 4',
      t('movementTimelineChangeRemoved').replace('{date}', day('2026-03-02')),
      'Étuve B',
      stop,
      t('boxLifecycleRepairStopped'),
    ]);
    expect(spoken(t('auditNew'))).toEqual([
      'Armoire 4',
      stop,
      t('boxLifecycleRepairStopped'),
    ]);
  });

  it('counts a return that the server removes together in the title', async () => {
    route = { status: 200, body: pairPreview };
    renderDialog();
    await ready();
    expect(
      screen.getByRole('dialog', { name: 'Supprimer ces 2 déplacements ?' }),
    ).toBeTruthy();
    expect(spoken(t('auditPrevious'))).toEqual([
      'Armoire 4',
      t('movementTimelineChangeRemoved').replace('{date}', day('2026-03-02')),
      'Étuve B',
      t('movementTimelineChangeRemoved').replace('{date}', day('2026-03-16')),
      'Armoire 4',
      t('boxLifecycleRepairChangeOn').replace('{date}', day('2026-04-06')),
      'Bassin 12',
    ]);
    expect(spoken(t('auditNew'))).toEqual([
      'Armoire 4',
      t('boxLifecycleRepairChangeOn').replace('{date}', day('2026-04-06')),
      'Bassin 12',
    ]);
  });

  it('applies the preview fingerprint with the trimmed reason, once', async () => {
    let finish: (value: MovementRemovalReceipt) => void = () => {};
    const onApply = vi.fn(
      () =>
        new Promise<MovementRemovalReceipt>((resolve) => {
          finish = resolve;
        }),
    );
    const { onApplied } = renderDialog({ onApply });
    await ready();
    await userEvent.type(
      screen.getByLabelText(t('movementRemovalReason')),
      '  saisie en double  ',
    );
    await userEvent.dblClick(submit());
    await userEvent.click(submit());
    expect(onApply).toHaveBeenCalledTimes(1);
    expect(onApply).toHaveBeenCalledWith({
      expected_fingerprint: fp('a'),
      reason: 'saisie en double',
    });
    expect(screen.getByRole('status').textContent).toBe(t('saving'));
    await act(async () => finish(receipt));
    expect(onApplied).toHaveBeenCalledTimes(1);
  });

  it('hands the request to the parent before sending it', async () => {
    const order: string[] = [];
    const onPendingRequest = vi.fn(() => {
      order.push('kept');
    });
    const onApply = vi.fn(() => {
      order.push('sent');
      return new Promise<MovementRemovalReceipt>(() => {});
    });
    const { unmount } = renderDialog({ onApply, onPendingRequest });
    await ready();
    await userEvent.click(submit());
    unmount();
    // Kept outside first: an answer lost after unmounting leaves a retry.
    expect(order).toEqual(['kept', 'sent']);
    expect(onPendingRequest).toHaveBeenCalledWith({
      payload: { expected_fingerprint: fp('a'), reason: '' },
      preview: preview(),
    });
  });

  it('sends an empty reason when none is given', async () => {
    const { onApply } = renderDialog();
    await ready();
    await userEvent.click(submit());
    expect(onApply).toHaveBeenCalledWith({
      expected_fingerprint: fp('a'),
      reason: '',
    });
  });

  it.each([
    ['movement_removal_invalid', {}, 'movementRemovalInvalidError'],
    ['movement_removal_forbidden', {}, 'movementRemovalForbidden'],
    ['box_transferred', {}, 'boxInfoTransferred'],
    [
      'movement_removal_kind',
      {
        blocking_movement: {
          id: 30,
          kind: 'qualification',
          date: '2026-03-02',
        },
      },
      'movementRemovalKindDatedError',
    ],
    [
      'movement_removal_pair_kind',
      {
        blocking_movement: { id: 32, kind: 'reactivation', date: '2026-03-16' },
      },
      'movementRemovalPairKindError',
    ],
    [
      'movement_period_unproven',
      { blocking_movement: { id: 30, kind: 'ordinary', date: '2026-03-02' } },
      'movementRemovalUnprovenDatedError',
    ],
    ['movement_period_unproven', {}, 'movementRemovalUnprovenError'],
    [
      'movement_lifecycle_barrier',
      {
        blocking_event: {
          audit_id: 9,
          transition: 'active->inactive',
          date: '2026-03-10',
        },
      },
      'movementRemovalStopBarrierError',
    ],
    [
      'movement_lifecycle_barrier',
      {
        blocking_movement: { id: 33, kind: 'reactivation', date: '2026-03-10' },
      },
      'movementRemovalMovementKindBarrierError',
    ],
    [
      'movement_lifecycle_unproven',
      {},
      'movementRemovalLifecycleUnprovenError',
    ],
    [
      'movement_historical_evidence',
      {
        blocking_historical_movement: {
          id: 4,
          iso_year: 2026,
          iso_week: 10,
          week_start: '2026-03-02',
        },
      },
      'movementRemovalHistoricalError',
    ],
    [
      'movement_removal_reference_unproven',
      {
        blocking_event: {
          audit_id: 9,
          transition: 'inactive->active',
          date: '2026-03-12',
        },
      },
      'movementRemovalReferenceDatedError',
    ],
    [
      'movement_removal_reference_unproven',
      {},
      'movementRemovalReferenceError',
    ],
    [
      'movement_removal_location_hidden',
      {},
      'movementRemovalLocationHiddenError',
    ],
    [
      'movement_destination_inactive',
      { location: { id: 2, name: 'Armoire 4' } },
      'movementRemovalDestinationInactiveError',
    ],
  ] as const)(
    'refuses %s with one sentence and Close',
    async (code, facts, key) => {
      route = {
        status: code === 'movement_removal_forbidden' ? 403 : 409,
        body: { code, detail: 'server detail', ...facts },
      };
      const { onClose } = renderDialog();
      const dialog = await screen.findByRole('dialog', {
        name: t('movementRemovalRefusedTitle'),
      });
      const message = screen.getByRole('alert').textContent ?? '';
      const facts_ = facts as Record<string, Record<string, string>>;
      const date =
        facts_.blocking_event?.date ??
        facts_.blocking_movement?.date ??
        facts_.blocking_historical_movement?.week_start;
      const kind = facts_.blocking_movement?.kind;
      expect(message).toBe(
        t(key)
          .replace('{date}', date ? day(date) : '{date}')
          .replace('{kind}', kind ? t(kindKeys[kind]) : '{kind}')
          .replace('{location}', 'Armoire 4'),
      );
      expect(message).not.toContain('{');
      expect(message).not.toContain('server detail');
      // The heading's close button and Fermer: no other way forward.
      const buttons = within(dialog).getAllByRole('button');
      expect(
        buttons.map(
          (button) => button.getAttribute('aria-label') ?? button.textContent,
        ),
      ).toEqual([t('close'), t('close')]);
      expect(document.activeElement).toBe(buttons[1]);
      expect(dialog.querySelectorAll('figure, input')).toHaveLength(0);
      expect(screen.getByRole('heading', { level: 2 }).textContent).toBe(
        'Suppression impossible',
      );
      await userEvent.click(buttons[1]);
      expect(onClose).toHaveBeenCalled();
    },
  );

  it('asks to reload a changed history and applies the new preview only', async () => {
    const onApply = vi
      .fn()
      .mockRejectedValueOnce(
        new ApiError(409, 'stale', { code: 'movement_removal_stale' }),
      )
      .mockResolvedValueOnce(receipt);
    renderDialog({ onApply });
    await ready();
    await userEvent.click(submit());
    expect(screen.getByRole('alert').textContent).toBe(
      t('movementRemovalStaleError'),
    );
    expect(submit()).toHaveProperty('disabled', true);
    route = { status: 200, body: preview({ fingerprint: fp('b') }) };
    await userEvent.click(
      screen.getByRole('button', { name: t('reloadAction') }),
    );
    await ready();
    expect(screen.queryByRole('alert')).toBeNull();
    await userEvent.click(submit());
    expect(onApply).toHaveBeenLastCalledWith({
      expected_fingerprint: fp('b'),
      reason: '',
    });
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('counts the title from the loaded preview, also while it reloads', async () => {
    const many = 'Supprimer ces 2 déplacements ?';
    route = { status: 200, body: pairPreview };
    const onApply = vi
      .fn()
      .mockRejectedValueOnce(
        new ApiError(409, 'stale', { code: 'movement_removal_stale' }),
      );
    renderDialog({ onApply });
    await ready();
    expect(screen.getByRole('heading', { level: 2 }).textContent).toBe(many);
    await userEvent.click(submit());
    let answer: (value: Route) => void = () => {};
    route = () =>
      new Promise<Route>((resolve) => {
        answer = resolve;
      });
    await userEvent.click(
      screen.getByRole('button', { name: t('reloadAction') }),
    );
    // While the new preview loads, the title keeps the last count it read.
    expect(screen.getByRole('heading', { level: 2 }).textContent).toBe(many);
    await act(async () =>
      answer({ status: 200, body: preview({ fingerprint: fp('b') }) }),
    );
    await ready();
    expect(screen.getByRole('heading', { level: 2 }).textContent).toBe(
      'Supprimer ce déplacement ?',
    );
  });

  it('turns a refusal at apply time into the refusal view', async () => {
    const onApply = vi.fn().mockRejectedValueOnce(
      new ApiError(409, 'barrier', {
        code: 'movement_lifecycle_barrier',
        blocking_event: { audit_id: 9, transition: 'x', date: '2026-03-10' },
      }),
    );
    renderDialog({ onApply });
    await ready();
    await userEvent.click(submit());
    expect(
      screen.getByRole('dialog', { name: t('movementRemovalRefusedTitle') }),
    ).toBeTruthy();
    expect(screen.getByRole('alert').textContent).toBe(
      t('movementRemovalLifecycleBarrierError').replace(
        '{date}',
        day('2026-03-10'),
      ),
    );
    await waitFor(() =>
      expect(document.activeElement?.textContent).toBe(t('close')),
    );
  });

  it.each([
    ['a network error', () => new TypeError('Failed to fetch')],
    ['a timeout', () => new DOMException('Timed out', 'TimeoutError')],
    ['a server error', () => new ApiError(502, '', null)],
    [
      'a server error that names a code',
      () => new ApiError(500, 'x', { code: 'movement_removal_stale' }),
    ],
    ['an unreadable answer', () => new SyntaxError('Unexpected token <')],
  ])(
    'reads the box again after %s and says the result is not known yet',
    async (_label, failure) => {
      const onApply = vi
        .fn()
        .mockRejectedValueOnce(failure())
        .mockResolvedValueOnce(receipt);
      const { onReadBox, onPendingRequest, onApplied } = renderDialog({
        onApply,
      });
      await ready();
      await userEvent.type(screen.getByRole('textbox'), '  Erreur de saisie ');
      await userEvent.click(submit());
      expect((await screen.findByRole('status')).textContent).toBe(
        t('movementRemovalUnknownNote'),
      );
      // Never said to have failed: the result is only unknown.
      expect(screen.queryByRole('alert')).toBeNull();
      expect(screen.queryByText(t('commonRequestFailed'))).toBeNull();
      expect(onReadBox).toHaveBeenCalledTimes(1);
      const sent = {
        expected_fingerprint: fp('a'),
        reason: 'Erreur de saisie',
      };
      expect(onPendingRequest).toHaveBeenLastCalledWith({
        payload: sent,
        preview: preview(),
      });
      // The reason that was sent stays as sent.
      const reason = screen.getByRole('textbox') as HTMLTextAreaElement;
      expect(reason.value).toBe('Erreur de saisie');
      expect(reason.disabled).toBe(true);
      await userEvent.click(submit(t('commonRetry')));
      expect(onApply).toHaveBeenCalledTimes(2);
      expect(onApply).toHaveBeenLastCalledWith(sent);
      expect(onApplied).toHaveBeenCalledTimes(1);
      expect(onPendingRequest).toHaveBeenLastCalledWith(null);
    },
  );

  it('treats a receipt for another removal as an unknown result', async () => {
    const onApply = vi.fn(async () => ({ ...receipt, movement_ids: [99] }));
    const { onApplied } = renderDialog({ onApply });
    await ready();
    await userEvent.click(submit());
    expect((await screen.findByRole('status')).textContent).toBe(
      t('movementRemovalUnknownNote'),
    );
    expect(onApplied).not.toHaveBeenCalled();
  });

  it('finishes as a success when the box no longer holds the movement', async () => {
    const onApply = vi.fn().mockRejectedValueOnce(new TypeError('offline'));
    const onReadBox = vi.fn(async () => holding(31));
    const { onApplied, onPendingRequest } = renderDialog({
      onApply,
      onReadBox,
    });
    await ready();
    await userEvent.click(submit());
    await waitFor(() => expect(onApplied).toHaveBeenCalledTimes(1));
    expect(onApply).toHaveBeenCalledTimes(1);
    expect(onPendingRequest).toHaveBeenLastCalledWith(null);
  });

  it('stays unknown when the box cannot be read either', async () => {
    const onApply = vi.fn().mockRejectedValueOnce(new TypeError('offline'));
    const onReadBox = vi.fn(async () => {
      throw new TypeError('offline');
    });
    const { onApplied } = renderDialog({ onApply, onReadBox });
    await ready();
    await userEvent.click(submit());
    expect((await screen.findByRole('status')).textContent).toBe(
      t('movementRemovalUnknownNote'),
    );
    expect(screen.queryByText(t('commonRequestFailed'))).toBeNull();
    expect(onApplied).not.toHaveBeenCalled();
  });

  it('retries exactly the stored request after reopening, beside its own plan only', async () => {
    // The history changed meanwhile: a fresh preview plans another removal.
    route = { status: 200, body: { ...pairPreview, fingerprint: fp('b') } };
    const stored = {
      payload: { expected_fingerprint: fp('a'), reason: 'Saisie double' },
      preview: preview(),
    };
    const onApply = vi
      .fn()
      .mockRejectedValueOnce(
        new ApiError(409, 'stale', { code: 'movement_removal_stale' }),
      )
      .mockResolvedValueOnce({ ...receipt, movement_ids: [30, 32] });
    const { onReadBox, onPendingRequest } = renderDialog({
      pendingRequest: stored,
      onApply,
    });
    expect((await screen.findByRole('status')).textContent).toBe(
      t('movementRemovalUnknownNote'),
    );
    expect(onReadBox).toHaveBeenCalledTimes(1);
    const reason = screen.getByRole('textbox') as HTMLTextAreaElement;
    expect(reason.value).toBe('Saisie double');
    expect(reason.disabled).toBe(true);
    // Retry mode resends the request it shows: no fresh plan, count or date.
    const retry = submit(t('commonRetry'));
    expect(retry).toHaveProperty('disabled', false);
    expect(fetchMock).not.toHaveBeenCalled();
    expect(screen.getByRole('heading', { level: 2 }).textContent).toBe(
      'Supprimer ce déplacement ?',
    );
    expect(spoken(t('auditPrevious'))).toHaveLength(5);
    expect(screen.getByText('Résultat inconnu.')).toBeTruthy();
    await userEvent.click(retry);
    expect(onApply).toHaveBeenCalledWith(stored.payload);
    // Django answers stale: the request is settled and the plan is reloaded.
    expect((await screen.findByRole('alert')).textContent).toBe(
      t('movementRemovalStaleError'),
    );
    expect(onPendingRequest).toHaveBeenLastCalledWith(null);
    expect(screen.queryByRole('button', { name: t('commonRetry') })).toBeNull();
    expect(submit()).toHaveProperty('disabled', true);
    await userEvent.click(
      screen.getByRole('button', { name: t('reloadAction') }),
    );
    await ready();
    expect(screen.getByRole('heading', { level: 2 }).textContent).toBe(
      'Supprimer ces 2 déplacements ?',
    );
    expect(spoken(t('auditPrevious'))).toHaveLength(7);
    expect(screen.getByRole('textbox')).toHaveProperty('disabled', false);
    await userEvent.click(submit());
    expect(onApply).toHaveBeenLastCalledWith({
      expected_fingerprint: fp('b'),
      reason: '',
    });
  });

  it('closes as a success on reopening when the movement is already gone', async () => {
    route = {
      status: 409,
      body: { code: 'movement_removal_stale', detail: 'stale' },
    };
    const { onApplied, onPendingRequest } = renderDialog({
      pendingRequest: {
        payload: { expected_fingerprint: fp('a'), reason: '' },
        preview: preview(),
      },
      onReadBox: vi.fn(async () => holding()),
    });
    await waitFor(() => expect(onApplied).toHaveBeenCalledTimes(1));
    expect(onPendingRequest).toHaveBeenLastCalledWith(null);
  });

  it('forgets the stored request once the server answers with a refusal', async () => {
    const onApply = vi.fn().mockRejectedValueOnce(
      new ApiError(409, 'unproven', {
        code: 'movement_period_unproven',
        blocking_movement: { id: 30, kind: 'ordinary', date: '2026-03-02' },
      }),
    );
    const { onPendingRequest } = renderDialog({
      onApply,
      pendingRequest: {
        payload: { expected_fingerprint: fp('a'), reason: '' },
        preview: preview(),
      },
    });
    const retry = await screen.findByRole('button', { name: t('commonRetry') });
    await waitFor(() => expect(retry).toHaveProperty('disabled', false));
    await userEvent.click(retry);
    expect(
      await screen.findByRole('dialog', {
        name: t('movementRemovalRefusedTitle'),
      }),
    ).toBeTruthy();
    expect(onPendingRequest).toHaveBeenLastCalledWith(null);
  });

  it('keeps a known failure apart from an unknown result', async () => {
    const onApply = vi
      .fn()
      .mockRejectedValueOnce(new ApiError(403, 'CSRF failed', null))
      .mockResolvedValueOnce(receipt);
    const { onReadBox, onPendingRequest } = renderDialog({ onApply });
    await ready();
    await userEvent.click(submit());
    expect(screen.getByRole('alert').textContent).toBe(
      t('commonRequestFailed'),
    );
    expect(onReadBox).not.toHaveBeenCalled();
    expect(onPendingRequest).not.toHaveBeenCalledWith(
      expect.objectContaining({ expected_fingerprint: fp('a') }),
    );
    expect(submit()).toHaveProperty('disabled', false);
  });

  it('offers to reload a preview that failed on the network', async () => {
    route = () => {
      throw new TypeError('Failed to fetch');
    };
    renderDialog();
    expect((await screen.findByRole('alert')).textContent).toBe(
      t('commonRequestFailed'),
    );
    expect(submit()).toHaveProperty('disabled', true);
    route = { status: 200, body: preview() };
    await userEvent.click(
      screen.getByRole('button', { name: t('reloadAction') }),
    );
    await ready();
  });

  it('rejects a preview for another movement', async () => {
    route = { status: 200, body: preview({ movement_id: 99 }) };
    renderDialog();
    expect((await screen.findByRole('alert')).textContent).toBe(
      t('commonRequestFailed'),
    );
  });

  it('closes with Escape and never writes', async () => {
    const { onApply, onClose } = renderDialog();
    await ready();
    await userEvent.keyboard('{Escape}');
    expect(onClose).toHaveBeenCalled();
    expect(onApply).not.toHaveBeenCalled();
  });

  it('keeps the buttons in place while the preview loads', async () => {
    let answer: (value: Route) => void = () => {};
    route = () =>
      new Promise<Route>((resolve) => {
        answer = resolve;
      });
    renderDialog();
    const button = submit();
    const labels = Array.from(button.querySelectorAll('span > span')).map(
      (label) => label.textContent,
    );
    expect(labels).toEqual(['Supprimer', 'Réessayer']);
    await act(async () => answer({ status: 200, body: pairPreview }));
    expect(submit()).toBe(button);
  });
});

describe('StatusTimeline locations', () => {
  const renderLongName = () =>
    render(
      <StatusTimeline
        caption="Locations"
        labels="location"
        timeline={{
          segments: [
            { status: 'active', location: 'Armoire 4' },
            { status: 'active', location: 'Étuve à très long nom' },
          ],
          changes: ['2026-03-02'],
        }}
        t={t}
      />,
    );

  it('keeps the default variant and its location line, and marks the compact one', () => {
    const timeline = {
      segments: [
        { status: 'active' as const, location: 'Armoire 4' },
        { status: 'stopped' as const },
      ],
      changes: ['2026-03-02'],
    };
    const { container, unmount } = render(
      <StatusTimeline caption="Default" timeline={timeline} t={t} />,
    );
    const figure = container.querySelector('figure');
    expect(figure?.dataset.variant).toBe('default');
    // A status bar keeps an empty location line, as on main.
    const bars = container.querySelectorAll('figure > div > div > div');
    expect(bars[1].children).toHaveLength(2);
    expect(bars[1].children[1].textContent).toBe(' ');
    unmount();
    const compact = render(
      <StatusTimeline
        caption="Compact"
        timeline={timeline}
        labels="location"
        variant="compact"
        t={t}
      />,
    );
    expect(compact.container.querySelector('figure')?.dataset.variant).toBe(
      'compact',
    );
    // In location mode a stopped bar has one line only.
    const stopped = compact.container.querySelectorAll(
      'figure > div > div > div',
    )[1];
    expect(stopped.children).toHaveLength(1);
    expect(spoken('Compact')).toEqual([
      'Armoire 4',
      t('boxLifecycleRepairChangeOn').replace('{date}', day('2026-03-02')),
      t('boxLifecycleRepairStopped'),
    ]);
  });

  it('makes a name cut short after a resize reachable by keyboard, and back', async () => {
    const label = resizableLabel('Étuve à très long nom');
    try {
      renderLongName();
      const trigger = () =>
        screen.queryByRole('button', { name: 'Étuve à très long nom' });
      expect(trigger()).toBeNull();
      label.resize(true);
      expect(trigger()).not.toBeNull();
      await userEvent.tab();
      expect(document.activeElement).toBe(trigger());
      expect(screen.getByRole('tooltip').textContent).toBe(
        'Étuve à très long nom',
      );
      label.resize(false);
      expect(trigger()).toBeNull();
      expect(screen.queryByRole('tooltip')).toBeNull();
      label.resize(true);
      expect(trigger()).not.toBeNull();
    } finally {
      label.restore();
    }
  });

  it('opens a keyboard tooltip for a name cut short', async () => {
    const widths = vi
      .spyOn(HTMLElement.prototype, 'scrollWidth', 'get')
      .mockImplementation(function (this: HTMLElement) {
        return this.textContent === 'Étuve à très long nom' ? 400 : 0;
      });
    try {
      renderLongName();
      const trigger = screen.getByRole('button', {
        name: 'Étuve à très long nom',
      });
      expect(screen.queryByRole('button', { name: 'Armoire 4' })).toBeNull();
      await userEvent.tab();
      expect(document.activeElement).toBe(trigger);
      expect(screen.getByRole('tooltip').textContent).toBe(
        'Étuve à très long nom',
      );
      await userEvent.keyboard('{Escape}');
      expect(screen.queryByRole('tooltip')).toBeNull();
    } finally {
      widths.mockRestore();
    }
  });
});

describe('removalRefusalMessage', () => {
  const refusal = (
    code: string,
    facts: Record<string, unknown> = {},
    status = 409,
  ) => ({ code, status, facts });
  const event = (transition: string | null, date?: string) => ({
    blocking_event: { audit_id: 9, transition, date },
  });
  const movement = (kind: string, date = '2026-03-10') => ({
    blocking_movement: { id: 33, kind, date },
  });
  const barrier = 'movement_lifecycle_barrier';
  // Every refusal sentence this dialog adds.
  const refusalKeys = [
    'movementRemovalDestinationInactiveError',
    'movementRemovalDestinationInactiveUnnamedError',
    'movementRemovalForbidden',
    'movementRemovalHistoricalError',
    'movementRemovalHistoricalUndatedError',
    'movementRemovalInvalidError',
    'movementRemovalKindDatedError',
    'movementRemovalKindError',
    'movementRemovalLifecycleBarrierError',
    'movementRemovalLifecycleBarrierUndatedError',
    'movementRemovalLifecycleUnprovenError',
    'movementRemovalLocationHiddenError',
    'movementRemovalMovementBarrierError',
    'movementRemovalMovementKindBarrierError',
    'movementRemovalPairKindError',
    'movementRemovalReactivationBarrierError',
    'movementRemovalReferenceDatedError',
    'movementRemovalReferenceError',
    'movementRemovalStopBarrierError',
    'movementRemovalUnprovenDatedError',
    'movementRemovalUnprovenError',
  ] as const;

  it.each([
    [
      'the end of tracking it crosses',
      refusal(barrier, event('active->inactive', '2026-03-10')),
      t('movementRemovalStopBarrierError').replace('{date}', day('2026-03-10')),
    ],
    [
      'the reactivation it crosses',
      refusal(barrier, event('inactive->active', '2026-03-12')),
      t('movementRemovalReactivationBarrierError').replace(
        '{date}',
        day('2026-03-12'),
      ),
    ],
    [
      'another change of status it crosses',
      refusal(barrier, event('transferred->active', '2026-03-12')),
      t('movementRemovalLifecycleBarrierError').replace(
        '{date}',
        day('2026-03-12'),
      ),
    ],
    [
      'an undated change of status',
      refusal(barrier, event('active->inactive')),
      t('movementRemovalLifecycleBarrierUndatedError'),
    ],
    [
      'a blocking ordinary movement as a movement',
      refusal(barrier, movement('ordinary')),
      t('movementRemovalMovementBarrierError').replace(
        '{date}',
        day('2026-03-10'),
      ),
    ],
    [
      'a blocking movement with its own kind',
      refusal(barrier, movement('reactivation')),
      t('movementRemovalMovementKindBarrierError')
        .replace('{date}', day('2026-03-10'))
        .replace('{kind}', t('movementKindReactivation')),
    ],
    [
      'a return with its own kind',
      refusal('movement_removal_pair_kind', movement('qualification')),
      t('movementRemovalPairKindError')
        .replace('{date}', day('2026-03-10'))
        .replace('{kind}', t('movementKindQualification')),
    ],
    [
      'the selected movement with its own kind',
      refusal('movement_removal_kind', movement('qualification')),
      t('movementRemovalKindDatedError')
        .replace('{date}', day('2026-03-10'))
        .replace('{kind}', t('movementKindQualification')),
    ],
  ])('names %s', (_label, answer, expected) => {
    expect(removalRefusalMessage(answer, t)).toBe(expected);
  });

  it('never calls a blocking movement a stop or a reactivation', () => {
    for (const kind of ['ordinary', 'unclassified', 'reactivation']) {
      const sentence = removalRefusalMessage(
        refusal(barrier, movement(kind)),
        t,
      );
      expect(sentence).toMatch(/^Le déplacement /);
      expect(sentence).not.toMatch(/arrêt|fin du suivi/i);
    }
  });

  it.each([
    ['fr', 'Seul un administrateur peut supprimer un déplacement.'],
    ['en', 'Only an administrator can delete a move.'],
    ['ja', '移動を削除できるのは管理者のみです。'],
  ] as const)(
    'says a missing right in one plain sentence (%s)',
    (language, sentence) => {
      expect(
        removalRefusalMessage(
          refusal('movement_removal_forbidden', {}, 403),
          createTranslator(language),
        ),
      ).toBe(sentence);
    },
  );

  it('keeps every refusal of this dialog to one short fact', () => {
    expect(
      removalRefusalMessage(
        refusal('movement_period_unproven', movement('ordinary')),
        t,
      ),
    ).toBe(`Les emplacements autour du ${day('2026-03-10')} sont incertains.`);
    for (const language of ['fr', 'en', 'ja'] as const) {
      const tr = createTranslator(language);
      for (const key of refusalKeys) {
        const sentence = tr(key);
        expect(sentence.length, key).toBeLessThanOrEqual(70);
        expect(sentence.match(/[.。:：;；]/g) ?? [], key).toHaveLength(1);
      }
    }
  });

  it('falls back to a plain sentence for an unknown answer', () => {
    expect(removalRefusalMessage(null, t)).toBe(t('commonRequestFailed'));
    expect(
      removalRefusalMessage({ code: 'other', status: 409, facts: {} }, t),
    ).toBe(t('commonRequestFailed'));
  });
});
