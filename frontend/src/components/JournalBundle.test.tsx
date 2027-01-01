import {
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { apiGet } from '../api/client';
import { createTranslator } from '../i18n';
import {
  groupJournalEntriesByDay,
  type JournalEntry,
  type JournalResponse,
} from '../utils/auditJournal';
import AuditJournalView from './AuditJournalView';
import { JournalDayStream } from './JournalRow';

vi.mock('../api/client', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../api/client')>();
  return { ...actual, apiGet: vi.fn() };
});

class MockResizeObserver {
  observe() {}
  unobserve() {}
  disconnect() {}
}
globalThis.ResizeObserver =
  globalThis.ResizeObserver ??
  (MockResizeObserver as unknown as typeof ResizeObserver);

const tFr = createTranslator('fr');
const START = Date.parse('2026-12-14T10:00:00Z');

function weekdayChange(index: number): JournalEntry {
  const code = `JRN-AAA-1.${String(index + 1).padStart(3, '0')}`;
  return {
    created_at: new Date(START - index * 60_000).toISOString(),
    person: { name: 'Mina Member', key: 'author-a' },
    action_code: 'box_planned_weekday_updated',
    group: 'boxes',
    sentence_key: 'auditActionBoxPlannedWeekdayUpdatedText',
    facts: { boxCode: code },
    details: { planned_weekday: { before: 1, after: 2 } },
    box: { code, href: `/boxes/${code}`, formerly: null, species: null },
    location: null,
    comparison: null,
    proof_link: null,
  };
}

function page(
  results: JournalEntry[],
  overrides: Partial<JournalResponse> = {},
): JournalResponse {
  return {
    results,
    limit: 40,
    total_count: results.length,
    has_more: false,
    next_cursor: null,
    period: '7d',
    timezone: 'Europe/Paris',
    types: [],
    shortcuts: ['all', 'all_except_recorded_measurements', 'corrections_only'],
    people: [{ name: 'Mina Member' }],
    ...overrides,
  };
}

function renderJournal(mode: 'admin' | 'personal' = 'admin') {
  return render(
    <AuditJournalView
      activeOrganizationId={4}
      mode={mode}
      onOpenBoxByCode={vi.fn()}
      t={tFr}
      timeZone="Europe/Paris"
    />,
  );
}

function groupSummary(count: number) {
  return screen
    .getByText(`Jour de relevé changé pour ${count} boîtes`)
    .closest('summary') as HTMLElement;
}

function toggle(summary: HTMLElement) {
  const details = summary.parentElement as HTMLDetailsElement;
  details.open = !details.open;
  fireEvent(details, new Event('toggle'));
}

beforeEach(() => {
  vi.clearAllMocks();
});

describe('journal groups', () => {
  it.each(['admin', 'personal'] as const)(
    'folds repeated weekday changes in the %s journal, closed, and keeps counting actions',
    async (mode) => {
      vi.mocked(apiGet).mockResolvedValueOnce(
        page([0, 1, 2].map(weekdayChange)),
      );
      renderJournal(mode);

      const summary = await waitFor(() => groupSummary(3));
      const details = summary.parentElement as HTMLDetailsElement;
      expect(details.tagName).toBe('DETAILS');
      expect(details.open).toBe(false);
      expect(summary.textContent).toContain('mardi');
      expect(summary.textContent).toContain('lundi');
      expect(screen.queryByRole('link', { name: 'JRN-AAA-1.001' })).toBeNull();
      // Counters count actions, never groups.
      expect(screen.getByText('3 actions')).toBeTruthy();
      expect(screen.getByText('3 actions chargées')).toBeTruthy();

      toggle(summary);
      const list = await waitFor(() => {
        const found = details.querySelector('ul');
        expect(found).not.toBeNull();
        return found as HTMLElement;
      });
      for (const code of ['JRN-AAA-1.001', 'JRN-AAA-1.002', 'JRN-AAA-1.003']) {
        expect(within(list).getByRole('link', { name: code })).toBeTruthy();
      }
      expect(within(list).getAllByRole('listitem')).toHaveLength(3);
    },
  );

  it('extends the last group with older lines and keeps it open', async () => {
    vi.mocked(apiGet)
      .mockResolvedValueOnce(
        page([0, 1, 2].map(weekdayChange), {
          has_more: true,
          next_cursor: 'opaque-cursor',
          total_count: 5,
        }),
      )
      .mockResolvedValueOnce(
        page([3, 4].map(weekdayChange), { total_count: 5 }),
      );
    renderJournal();

    const summary = await waitFor(() => groupSummary(3));
    const details = summary.parentElement as HTMLDetailsElement;
    toggle(summary);
    await waitFor(() => expect(details.querySelector('ul')).not.toBeNull());

    fireEvent.click(
      screen.getByRole('button', {
        name: 'Afficher les actions plus anciennes',
      }),
    );
    await waitFor(() => groupSummary(5));
    // Same element: the group was extended, not rebuilt.
    expect(groupSummary(5)).toBe(summary);
    expect(details.open).toBe(true);
    expect(
      within(details.querySelector('ul') as HTMLElement).getAllByRole(
        'listitem',
      ),
    ).toHaveLength(5);
    expect(screen.getByText('5 actions')).toBeTruthy();
    expect(screen.getByText('5 actions chargées')).toBeTruthy();
  });

  it('opens a group formed from lines already on screen when older lines load', async () => {
    vi.mocked(apiGet)
      .mockResolvedValueOnce(
        page([0, 1].map(weekdayChange), {
          has_more: true,
          next_cursor: 'opaque-cursor',
        }),
      )
      .mockResolvedValueOnce(page([2].map(weekdayChange)));
    renderJournal();

    await screen.findByRole('link', { name: 'JRN-AAA-1.002' });
    fireEvent.click(
      screen.getByRole('button', {
        name: 'Afficher les actions plus anciennes',
      }),
    );
    const summary = await waitFor(() => groupSummary(3));
    expect((summary.parentElement as HTMLDetailsElement).open).toBe(true);
    expect(screen.getByRole('link', { name: 'JRN-AAA-1.001' })).toBeTruthy();
  });

  it('opens a group holding a box that matches the search', async () => {
    vi.mocked(apiGet)
      .mockResolvedValueOnce(page([0, 1, 2].map(weekdayChange)))
      .mockResolvedValueOnce(page([0, 1, 2].map(weekdayChange)));
    renderJournal();
    const closed = await waitFor(() => groupSummary(3));
    expect((closed.parentElement as HTMLDetailsElement).open).toBe(false);

    fireEvent.change(screen.getByLabelText(tFr('auditJournalSearchLabel')), {
      target: { value: 'AAA-1.002' },
    });
    await waitFor(() => {
      expect(vi.mocked(apiGet).mock.calls).toHaveLength(2);
    });
    await waitFor(() => {
      expect((groupSummary(3).parentElement as HTMLDetailsElement).open).toBe(
        true,
      );
    });
    expect(screen.getByRole('link', { name: 'JRN-AAA-1.002' })).toBeTruthy();
  });

  it('never folds lines in the box Journal tab', () => {
    const entries = [0, 1, 2].map(weekdayChange);
    const { container } = render(
      <JournalDayStream
        dayGroups={groupJournalEntriesByDay(entries, 'Europe/Paris', 'fr-FR')}
        hideBox
        locale="fr-FR"
        t={tFr}
        timeZone="Europe/Paris"
        variant="box"
      />,
    );
    expect(container.querySelector('details')).toBeNull();
    expect(container.querySelectorAll('li')).toHaveLength(3);
  });
});
