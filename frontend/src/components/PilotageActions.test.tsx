import { act, fireEvent, render, screen, within } from '@testing-library/react';
import { beforeEach, expect, it, vi } from 'vitest';

import { apiGet } from '../api/client';
import { createTranslator } from '../i18n';
import type { JournalResponse } from '../utils/auditJournal';
import PilotageActions from './PilotageActions';
import styles from './PilotageActions.module.css';

vi.mock('../api/client', () => ({ apiGet: vi.fn() }));

const code = 'DEMO-AAU-1.001';

function makePersonalJournalResponse(
  count: number,
  overrides: Partial<JournalResponse> = {},
): JournalResponse {
  return {
    results: Array.from({ length: count }, (_, index) => ({
      created_at: `2026-04-15T10:${String(59 - index).padStart(2, '0')}:00Z`,
      person: { name: 'Mina Member' },
      action_code: 'biological_measurement_recorded',
      group: 'measurements',
      sentence_key: 'auditActionBiologicalMeasurementRecordedText',
      facts: { boxCode: `${code}-${index + 1}` },
      details: { polypes: index },
      box: {
        code: `${code}-${index + 1}`,
        href: `/boxes/${code}-${index + 1}`,
        formerly: index === 0 ? 'OLD-AAU-001' : null,
        species: 'Aurelia aurita',
      },
      location: 'Armoire Nord',
      comparison: null,
      proof_link: null,
    })),
    limit: 50,
    total_count: count,
    has_more: false,
    next_cursor: null,
    period: 'all',
    timezone: 'Europe/Paris',
    types: [],
    shortcuts: ['all', 'all_except_recorded_measurements', 'corrections_only'],
    ...overrides,
  };
}

beforeEach(() => {
  vi.clearAllMocks();
});

it('renders projected personal journal sentences, box link, formerly code, omits species, and opens Journal modal via Voir tout', async () => {
  vi.mocked(apiGet).mockResolvedValueOnce(makePersonalJournalResponse(1));
  const onOpenBoxByCode = vi.fn();
  const onOpenPersonalJournal = vi.fn();

  render(
    <PilotageActions
      activeOrganizationId={7}
      isTablet={false}
      onOpenBoxByCode={onOpenBoxByCode}
      onOpenPersonalJournal={onOpenPersonalJournal}
      t={createTranslator('fr')}
    />,
  );

  const row = await screen.findByRole('listitem');
  expect(row.textContent).toContain(`Relevé saisi pour ${code}-1`);
  expect(row.textContent).toContain('(anciennement OLD-AAU-001)');
  expect(row.querySelector('em')).toBeNull();
  const summary = row.querySelector(`.${styles.summary}`);
  expect(summary?.getAttribute('title')).toBe(
    `Relevé saisi pour ${code}-1 (anciennement OLD-AAU-001)`,
  );

  const boxLink = within(row).getByRole('link', { name: `${code}-1` });
  expect(boxLink.getAttribute('href')).toBe(`/boxes/${code}-1`);
  fireEvent.click(boxLink);
  expect(onOpenBoxByCode).toHaveBeenCalledWith(`${code}-1`);

  fireEvent.click(screen.getByRole('button', { name: 'Voir tout' }));
  expect(onOpenPersonalJournal).toHaveBeenCalledTimes(1);
});

it('shows the time for today and a short weekday for older days', async () => {
  vi.useFakeTimers();
  try {
    vi.setSystemTime(new Date('2026-12-14T15:00:00+01:00'));
    const response = makePersonalJournalResponse(2);
    response.results[0].created_at = '2026-12-14T13:20:00+01:00';
    response.results[1].created_at = '2026-12-11T09:10:00+01:00';
    vi.mocked(apiGet).mockResolvedValueOnce(response);

    render(
      <PilotageActions
        activeOrganizationId={7}
        isTablet={false}
        onOpenBoxByCode={vi.fn()}
        onOpenPersonalJournal={vi.fn()}
        t={createTranslator('fr')}
      />,
    );

    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    const times = screen.getAllByRole('listitem').map((item) => {
      const time = item.querySelector('time');
      return time?.lastChild?.textContent?.trim();
    });
    expect(times[0]).toBe('13:20');
    expect(times[1]).toMatch(/^Ven\.?$/);
  } finally {
    vi.useRealTimers();
  }
});

it('fills the available height on tablet width without capping at 5 rows', async () => {
  vi.mocked(apiGet).mockResolvedValueOnce(makePersonalJournalResponse(10));

  render(
    <PilotageActions
      activeOrganizationId={7}
      isTablet
      onOpenBoxByCode={vi.fn()}
      onOpenPersonalJournal={vi.fn()}
      t={createTranslator('fr')}
    />,
  );

  const items = await screen.findAllByRole('listitem');
  // All 10 rows are rendered in the DOM for ResizeObserver height fitting (no 5-row tablet cap)
  expect(items).toHaveLength(10);
  expect(vi.mocked(apiGet)).toHaveBeenCalledWith(
    expect.stringContaining('/api/profile/journal/?period=all&limit=50'),
    expect.any(Object),
  );
});

it('refits visible rows when ResizeObserver reports a new height without refetching', async () => {
  vi.mocked(apiGet).mockResolvedValueOnce(makePersonalJournalResponse(10));

  let slotHeight = 80; // 4 rows at 20px each
  let resizeCallback: ResizeObserverCallback | null = null;
  const originalResizeObserver = globalThis.ResizeObserver;

  class TrackingResizeObserver {
    constructor(cb: ResizeObserverCallback) {
      resizeCallback = cb;
    }
    observe() {}
    unobserve() {}
    disconnect() {}
  }

  globalThis.ResizeObserver =
    TrackingResizeObserver as unknown as typeof ResizeObserver;

  const rectSpy = vi
    .spyOn(Element.prototype, 'getBoundingClientRect')
    .mockImplementation(function (this: Element) {
      if (this.classList.contains(styles.slot)) {
        return new DOMRect(0, 0, 200, slotHeight);
      }
      if (
        this.tagName === 'LI' &&
        this.parentElement?.classList.contains(styles.list)
      ) {
        const index = Array.from(this.parentElement.children).indexOf(this);
        return new DOMRect(0, index * 20, 200, 20);
      }
      return new DOMRect();
    });

  try {
    render(
      <PilotageActions
        activeOrganizationId={7}
        isTablet
        onOpenBoxByCode={vi.fn()}
        onOpenPersonalJournal={vi.fn()}
        t={createTranslator('fr')}
      />,
    );

    const visibleCount = () =>
      screen
        .getAllByRole('listitem')
        .filter((row) => !row.classList.contains(styles.hidden)).length;

    await screen.findAllByRole('listitem');
    expect(visibleCount()).toBe(4);
    expect(vi.mocked(apiGet)).toHaveBeenCalledTimes(1);

    // Neighbor card grows: slot now fits 8 rows
    slotHeight = 160;
    act(() => {
      resizeCallback?.([], {} as ResizeObserver);
    });
    expect(visibleCount()).toBe(8);
    expect(vi.mocked(apiGet)).toHaveBeenCalledTimes(1);

    // Neighbor card shrinks: slot now fits 5 rows
    slotHeight = 100;
    act(() => {
      resizeCallback?.([], {} as ResizeObserver);
    });
    expect(visibleCount()).toBe(5);
    expect(vi.mocked(apiGet)).toHaveBeenCalledTimes(1);
  } finally {
    rectSpy.mockRestore();
    globalThis.ResizeObserver = originalResizeObserver;
  }
});
