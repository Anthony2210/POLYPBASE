import { fireEvent, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { type ComponentProps, StrictMode } from 'react';
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  expect,
  it,
  vi,
} from 'vitest';

import { apiGet, apiPost } from '../api/client';
import { createTranslator, getLanguageLocale, type Translator } from '../i18n';
import { renderWithLocale } from '../test/renderWithLocale';
import {
  getBrowserTimeZone,
  type JournalEntry,
  type JournalResponse,
} from '../utils/auditJournal';
import actionStyles from './PilotageActions.module.css';
import PilotageToday from './PilotageToday';
import todayStyles from './TodayLocationCard.module.css';
import type { TodayBox } from './TodayLocationCard';

vi.mock('../api/client', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../api/client')>()),
  apiGet: vi.fn(),
  apiPost: vi.fn(),
}));
vi.mock('../hooks/useIsTabletLayout', () => ({
  useIsTabletLayout: () => false,
}));

const todayPath = '/api/overview/active-boxes/?today_only=1';
const actionsPath = `/api/profile/journal/?${new URLSearchParams({
  period: 'all',
  limit: '50',
  timezone: getBrowserTimeZone(),
}).toString()}`;
const referenceDate = '2026-04-15';
const atlas = { id: 8, name: 'Atlas' };
const boreal = { id: 2, name: 'Boreal' };
const en = createTranslator('en');
const get = vi.mocked(apiGet);
const post = vi.mocked(apiPost);

type TodayBoxFixture = TodayBox & { local_code: string };

function box(
  id: number,
  overrides: Partial<TodayBoxFixture> = {},
): TodayBoxFixture {
  return {
    id,
    local_code: '',
    global_code: `DEMO-BOX-${id}`,
    thermal_zone: atlas,
    status: 'due_today',
    ...overrides,
  };
}

const recorded = box(1, { status: 'recorded' });
const due = box(2);
const anotherDue = box(3);

function action(id: number, globalCode: string): JournalEntry {
  return {
    created_at: `${referenceDate}T10:0${id}:00Z`,
    person: { name: 'Mina Member' },
    action_code: 'biological_measurement_recorded',
    group: 'measurements',
    sentence_key: 'auditActionBiologicalMeasurementRecordedText',
    facts: { boxCode: globalCode },
    details: {},
    box: {
      code: globalCode,
      href: `/boxes/${globalCode}`,
      formerly: null,
      species: 'Demo species',
    },
    location: null,
    comparison: null,
    proof_link: null,
  };
}

function mockReads(
  boxes: TodayBox[],
  actions: JournalEntry[] = [],
  failOnce?: string,
  nextPlannedDay: { date: string; count: number } | null = null,
) {
  get.mockImplementation(async (path) => {
    if (failOnce && (path === failOnce || path.startsWith(failOnce))) {
      failOnce = undefined;
      throw new Error(`Synthetic read failure: ${path}`);
    }
    if (path === todayPath)
      return {
        reference_date: referenceDate,
        results: boxes,
        next_planned_day: nextPlannedDay,
      };
    if (path === actionsPath) {
      return {
        results: actions,
        limit: 50,
        total_count: actions.length,
        has_more: false,
        next_cursor: null,
        period: 'all',
        timezone: 'UTC',
        types: [],
        shortcuts: [
          'all',
          'all_except_recorded_measurements',
          'corrections_only',
        ],
      } satisfies JournalResponse;
    }
    throw new Error(`Unexpected read: ${path}`);
  });
}

function today(
  t: Translator,
  props: Partial<ComponentProps<typeof PilotageToday>> = {},
) {
  return (
    <PilotageToday
      activeOrganizationId={7}
      onOpenBox={vi.fn()}
      onOpenBoxByCode={vi.fn()}
      onOpenZone={vi.fn()}
      onOpenPersonalJournal={vi.fn()}
      onOpenOverview={vi.fn()}
      zones={[]}
      t={t}
      {...props}
    />
  );
}

const requestedPaths = () => get.mock.calls.map(([path]) => path);
const actionsPanel = () =>
  within(screen.getByRole('region', { name: en('pilotageActionsHeading') }));
const linkLabels = (container: HTMLElement) =>
  within(container)
    .getAllByRole('link')
    .map((link) => link.textContent);

beforeEach(() => {
  get.mockReset();
  post.mockReset();
});
afterEach(() => vi.restoreAllMocks());

// JSDOM does not open or focus a native modal; ReadDialog still restores focus.
const dialogPrototype = HTMLDialogElement.prototype;
const dialogMethods = {
  showModal(this: HTMLDialogElement) {
    this.open = true;
    this.querySelector('button')?.focus();
  },
  close(this: HTMLDialogElement) {
    this.open = false;
  },
};
const installedMethods: string[] = [];
beforeAll(() => {
  for (const [name, value] of Object.entries(dialogMethods)) {
    if (name in dialogPrototype) continue;
    Object.defineProperty(dialogPrototype, name, { configurable: true, value });
    installedMethods.push(name);
  }
});
afterAll(() => {
  for (const name of installedMethods)
    Reflect.deleteProperty(dialogPrototype, name);
});

it.each(['fr', 'en', 'ja'] as const)(
  'shows the reference date and empty day state in %s',
  async (language) => {
    mockReads([]);
    renderWithLocale(language, (t) => today(t));

    const t = createTranslator(language);
    const records = within(
      screen.getByRole('region', { name: t('pilotageRecordsHeading') }),
    );
    await records.findByText(t('pilotageTodayEmpty'));
    const date = records.getByRole('time');
    expect(date.getAttribute('datetime')).toBe(referenceDate);
    expect(date.textContent).toBe(
      { fr: '15 avr. 2026', en: '15 Apr 2026', ja: '2026/04/15' }[language],
    );
    expect(records.queryByRole('article')).toBeNull();
    expect(
      records.queryByRole('link', {
        name: /Next record|Prochain relevé|次の測定予定/,
      }),
    ).toBeNull();
  },
);

it.each([
  { language: 'fr', count: 1, key: 'pilotageNextPlannedDayOne' },
  { language: 'en', count: 14, key: 'pilotageNextPlannedDayMany' },
  { language: 'ja', count: 14, key: 'pilotageNextPlannedDayMany' },
] as const)(
  'links the empty-day state to the next scheduled day in $language with the correct plural',
  async ({ language, count, key }) => {
    const user = userEvent.setup();
    const onOpenOverview = vi.fn();
    const nextDate = '2026-04-17';
    mockReads([], [], undefined, { date: nextDate, count });
    renderWithLocale(language, (t) => today(t, { onOpenOverview }));

    const t = createTranslator(language);
    const records = within(
      screen.getByRole('region', { name: t('pilotageRecordsHeading') }),
    );
    const date = new Intl.DateTimeFormat(getLanguageLocale(language), {
      weekday: 'long',
      day: 'numeric',
      month: 'short',
      timeZone: 'UTC',
    }).format(new Date(`${nextDate}T00:00:00Z`));
    const expected = t(key)
      .replace('{date}', date)
      .replace('{count}', String(count));
    const link = await records.findByRole('link', { name: expected });
    expect(link.getAttribute('href')).toBe('/overview');
    expect(records.getByText(t('pilotageTodayEmpty'))).toBeTruthy();
    await user.click(link);
    expect(onOpenOverview).toHaveBeenCalledExactlyOnceWith();
    expect(requestedPaths()).toEqual([todayPath, actionsPath]);
  },
);

it('orders locations and remaining boxes, and exposes progress and real entity links', async () => {
  const user = userEvent.setup();
  const onOpenBox = vi.fn();
  const onOpenZone = vi.fn();
  const globalOnly = box(5, { global_code: 'DEMO/BOX 5' });
  mockReads([
    box(6, { thermal_zone: null, status: 'recorded' }),
    box(4, { thermal_zone: boreal }),
    recorded,
    due,
    globalOnly,
    anotherDue,
  ]);
  renderWithLocale('en', (t) => today(t, { onOpenBox, onOpenZone }));

  const cards = await screen.findAllByRole('article');
  expect(
    cards.map((card) => within(card).getByRole('heading').textContent),
  ).toEqual(['Atlas', 'Boreal', en('noZone')]);
  const location = within(cards[0]);
  const meter = location.getByRole('meter', {
    name: 'Boxes recorded at Atlas',
  });
  expect(meter.getAttribute('aria-valuemin')).toBe('0');
  expect(meter.getAttribute('aria-valuemax')).toBe('4');
  expect(meter.getAttribute('aria-valuenow')).toBe('1');
  const count = location.getByText('1 / 4');
  expect(meter.parentElement).toBe(count.closest('header'));
  expect(meter.parentElement?.lastElementChild).toBe(meter);
  expect(linkLabels(location.getByRole('list'))).toEqual([
    'DEMO-BOX-2',
    'DEMO-BOX-3',
    'DEMO/BOX 5',
  ]);
  expect(cards[0].getAttribute('data-complete')).toBe('false');
  expect(meter.firstElementChild?.getAttribute('style')).toContain('25%');
  expect(cards[1].getAttribute('data-complete')).toBe('false');
  expect(within(cards[1]).getByRole('meter').firstElementChild).toBeNull();
  expect(cards[2].getAttribute('data-complete')).toBe('true');
  expect(
    within(cards[2])
      .getByRole('meter')
      .firstElementChild?.getAttribute('style'),
  ).toContain('100%');
  const done = within(cards[2]).getByText(en('pilotageLocationDone'));
  expect(done.querySelector('svg')?.getAttribute('aria-hidden')).toBe('true');

  const zoneLink = location.getByRole('link', { name: atlas.name });
  expect(zoneLink.getAttribute('href')).toBe('/zones/8');
  await user.click(zoneLink);
  expect(onOpenZone).toHaveBeenCalledExactlyOnceWith(atlas.id);
  expect(within(cards[2]).queryByRole('link')).toBeNull();

  const boxLink = location.getByRole('link', { name: globalOnly.global_code });
  expect(boxLink.getAttribute('href')).toBe('/boxes/DEMO%2FBOX%205');
  // Check whether React intercepted the modified click without navigating JSDOM.
  const nativeClick = vi.fn((event: Event) => {
    const prevented = event.defaultPrevented;
    event.preventDefault();
    return prevented;
  });
  window.addEventListener('click', nativeClick, { once: true });
  try {
    fireEvent.click(boxLink, { ctrlKey: true });
  } finally {
    window.removeEventListener('click', nativeClick);
  }
  expect(nativeClick).toHaveReturnedWith(false);
  expect(onOpenBox).not.toHaveBeenCalled();
  await user.click(boxLink);
  expect(onOpenBox).toHaveBeenCalledExactlyOnceWith(globalOnly.id);
});

it('orders location blocks by the Locations page temperature order', async () => {
  const locations = [
    {
      id: 30,
      name: 'Zone 30.0°C',
      target_temperature_c: '30.0',
      latest_temperature: null,
    },
    {
      id: 10,
      name: 'Zone 10.0°C',
      target_temperature_c: '10.0',
      latest_temperature: null,
    },
    {
      id: 5,
      name: 'Zone 5.0°C',
      target_temperature_c: '5.0',
      latest_temperature: null,
    },
  ];
  mockReads(
    locations.map(({ id, name }) => box(id, { thermal_zone: { id, name } })),
  );
  renderWithLocale('en', (t) => today(t, { zones: locations }));

  const cards = await screen.findAllByRole('article');
  expect(
    cards.map((card) => within(card).getByRole('heading').textContent),
  ).toEqual(['Zone 5.0°C', 'Zone 10.0°C', 'Zone 30.0°C']);
});

it('opens +N with only remaining boxes and restores focus on close and cancel', async () => {
  const user = userEvent.setup();
  const onOpenBox = vi.fn();
  mockReads([recorded, due, anotherDue, box(4), box(5), box(6)]);
  renderWithLocale('en', (t) => today(t, { onOpenBox }));

  const card = within(await screen.findByRole('article', { name: atlas.name }));
  const more = card.getByRole('button', {
    name: 'View 2 more boxes to record at Atlas',
  });
  expect(more.textContent).toBe('+2');
  expect(more.getAttribute('aria-haspopup')).toBe('dialog');
  expect(linkLabels(card.getByRole('list'))).toEqual([
    'DEMO-BOX-2',
    'DEMO-BOX-3',
    'DEMO-BOX-4',
  ]);
  expect(screen.queryByRole('dialog')).toBeNull();

  await user.click(more);
  const dialog = screen.getByRole('dialog', { name: atlas.name });
  const close = within(dialog).getByRole('button', { name: en('close') });
  expect(document.activeElement).toBe(close);
  expect(linkLabels(dialog)).toEqual([
    'DEMO-BOX-2',
    'DEMO-BOX-3',
    'DEMO-BOX-4',
    'DEMO-BOX-5',
    'DEMO-BOX-6',
  ]);

  await user.click(close);
  expect(screen.queryByRole('dialog')).toBeNull();
  expect(document.activeElement).toBe(more);

  await user.keyboard('{Enter}');
  // Escape's native dialog cancel event is not generated by JSDOM.
  fireEvent(
    screen.getByRole('dialog', { name: atlas.name }),
    new Event('cancel', { cancelable: true }),
  );
  expect(screen.queryByRole('dialog')).toBeNull();
  expect(document.activeElement).toBe(more);

  await user.keyboard('{Enter}');
  const overflowBox = within(screen.getByRole('dialog')).getByRole('link', {
    name: 'DEMO-BOX-6',
  });
  expect(overflowBox.getAttribute('href')).toBe('/boxes/DEMO-BOX-6');
  await user.click(overflowBox);
  expect(onOpenBox).toHaveBeenCalledExactlyOnceWith(6);
  expect(screen.queryByRole('dialog')).toBeNull();
});

it.each(['location block', '+N dialog'] as const)(
  'uses exact stored global codes for labels and links in the %s',
  async (surface) => {
    const user = userEvent.setup();
    mockReads([
      box(2, { global_code: 'TUB-NOR-1.001', local_code: 'BOX-1' }),
      box(3, { global_code: 'CSO-JKA-4.010', local_code: 'BOX-2' }),
      box(4, { global_code: 'AAL-FGU-12.100', local_code: 'BOX-3' }),
      box(5, { global_code: 'ZZZ-DEMO-1.001', local_code: 'BOX-4' }),
    ]);
    renderWithLocale('en', (t) => today(t));

    const card = within(
      await screen.findByRole('article', { name: atlas.name }),
    );
    const expected = [
      ['AAL-FGU-12.100', '/boxes/AAL-FGU-12.100'],
      ['CSO-JKA-4.010', '/boxes/CSO-JKA-4.010'],
      ['TUB-NOR-1.001', '/boxes/TUB-NOR-1.001'],
    ];
    let list = card.getByRole('list');
    if (surface === '+N dialog') {
      await user.click(card.getByRole('button'));
      list = within(screen.getByRole('dialog', { name: atlas.name })).getByRole(
        'list',
      );
      expected.push(['ZZZ-DEMO-1.001', '/boxes/ZZZ-DEMO-1.001']);
    }
    expect(
      within(list)
        .getAllByRole('link')
        .map((link) => [link.textContent, link.getAttribute('href')]),
    ).toEqual(expected);
  },
);

it('fits complete box codes on one line before the adjacent overflow control', async () => {
  const longCodes = [
    'AAL-FGU-12.100',
    'CSO-JKA-4.010',
    'TUB-NOR-1.001',
    'ZZZ-DEMO-1.001',
  ];
  mockReads(
    longCodes.map((global_code, index) => box(index + 1, { global_code })),
  );
  vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockImplementation(
    function (this: HTMLElement) {
      return this.classList.contains(todayStyles.remaining) ? 180 : 0;
    },
  );
  vi.spyOn(Element.prototype, 'getBoundingClientRect').mockImplementation(
    function (this: Element) {
      if (this.hasAttribute('data-overflow-count'))
        return new DOMRect(0, 0, 40, 20);
      if (this.parentElement?.classList.contains(todayStyles.measurement))
        return new DOMRect(0, 0, 100, 20);
      return new DOMRect();
    },
  );
  renderWithLocale('en', (t) => today(t));

  const card = within(await screen.findByRole('article', { name: atlas.name }));
  const list = card.getByRole('list');
  expect(list.classList.contains(todayStyles.singleLine)).toBe(true);
  expect(linkLabels(list)).toEqual([longCodes[0]]);
  const more = within(list).getByRole('button', { name: /View 3 more/ });
  expect(more.textContent).toBe('+3');
  expect(more.parentElement).toBe(list.lastElementChild);
});

it('keeps three compact actions available on desktop and opens the full-screen personal journal', async () => {
  const user = userEvent.setup();
  const onOpenBoxByCode = vi.fn();
  const onOpenPersonalJournal = vi.fn();
  mockReads(
    [],
    [
      action(4, 'TUB-NOR-1.001'),
      action(3, 'CSO-JKA-4.010'),
      action(2, 'AAL-FGU-12.100'),
      action(1, 'DEMO-ACTION-BOX-1'),
    ],
  );
  // Simulate room for only two rows; the panel must make room for a third.
  vi.spyOn(Element.prototype, 'getBoundingClientRect').mockImplementation(
    function (this: Element) {
      if (this.classList.contains(actionStyles.slot))
        return new DOMRect(0, 0, 100, 40);
      if (
        this.tagName === 'LI' &&
        this.parentElement?.classList.contains(actionStyles.list)
      ) {
        const index = Array.from(this.parentElement.children).indexOf(this);
        return new DOMRect(0, index * 20, 100, 20);
      }
      return new DOMRect();
    },
  );
  renderWithLocale('en', (t) =>
    today(t, { onOpenBoxByCode, onOpenPersonalJournal }),
  );

  const panel = actionsPanel();
  expect(
    panel
      .getByRole('heading')
      .parentElement?.classList.contains('section-title'),
  ).toBe(true);
  await panel.findByRole('list');
  // The Vitest config does not apply the CSS Module's visibility rule.
  const visibleRows = panel
    .getAllByRole('listitem')
    .filter((row) => !row.classList.contains(actionStyles.hidden));
  const actionLinks = visibleRows.map((row) => within(row).getByRole('link'));
  expect(
    actionLinks.map((link) => [link.textContent, link.getAttribute('href')]),
  ).toEqual([
    ['TUB-NOR-1.001', '/boxes/TUB-NOR-1.001'],
    ['CSO-JKA-4.010', '/boxes/CSO-JKA-4.010'],
    ['AAL-FGU-12.100', '/boxes/AAL-FGU-12.100'],
  ]);
  const [actionLink] = actionLinks;
  await user.click(actionLink);
  expect(onOpenBoxByCode).toHaveBeenCalledExactlyOnceWith('TUB-NOR-1.001');

  const journalButton = panel.getByRole('button', {
    name: en('auditJournalTitle'),
  });
  await user.click(journalButton);
  expect(onOpenPersonalJournal).toHaveBeenCalledExactlyOnceWith();
  expect(requestedPaths()).toEqual([todayPath, actionsPath]);
});

it.each([
  {
    panel: 'records',
    path: todayPath,
    error: 'pilotageTodayError',
    recovered: 'pilotageTodayEmpty',
    unaffected: 'profileActionsEmpty',
  },
  {
    panel: 'actions',
    path: actionsPath,
    error: 'pilotageActionsError',
    recovered: 'profileActionsEmpty',
    unaffected: 'pilotageTodayEmpty',
  },
] as const)(
  'retries only the failed $panel read',
  async ({ path, error, recovered, unaffected }) => {
    const user = userEvent.setup();
    mockReads([], [], path);
    renderWithLocale('en', (t) => <StrictMode>{today(t)}</StrictMode>);

    expect((await screen.findByRole('alert')).textContent).toContain(en(error));
    await screen.findByText(en(unaffected));
    expect(requestedPaths()).toEqual([todayPath, actionsPath]);
    await user.click(screen.getByRole('button', { name: en('commonRetry') }));
    await screen.findByText(en(recovered));
    expect(screen.queryByRole('alert')).toBeNull();
    expect(requestedPaths()).toEqual([todayPath, actionsPath, path]);
  },
);

it('reads each endpoint once per desktop mount and shows all done after recording zero', async () => {
  mockReads([due]);
  post.mockImplementation(async () => {
    mockReads([{ ...due, status: 'recorded' }]);
    return { id: 42, polyp_count: 0 };
  });

  function renderHome() {
    return renderWithLocale('en', (t) => <StrictMode>{today(t)}</StrictMode>);
  }

  const home = renderHome();
  await screen.findByRole('link', { name: due.global_code });
  expect(screen.getByRole('meter').getAttribute('aria-valuenow')).toBe('0');
  await actionsPanel().findByText(en('profileActionsEmpty'));
  expect(requestedPaths()).toEqual([todayPath, actionsPath]);
  home.unmount();

  const measurementPath = `/api/boxes/${due.id}/measurements/`;
  await apiPost(measurementPath, { polyp_count: 0 });
  expect(post).toHaveBeenCalledExactlyOnceWith(measurementPath, {
    polyp_count: 0,
  });
  renderHome();

  const card = within(await screen.findByRole('article', { name: atlas.name }));
  expect(card.getByText(en('pilotageLocationDone'))).toBeTruthy();
  const meter = card.getByRole('meter');
  expect(meter.getAttribute('aria-valuenow')).toBe('1');
  expect(meter.getAttribute('aria-valuemax')).toBe('1');
  expect(card.queryByRole('list')).toBeNull();
  expect(card.queryByRole('button')).toBeNull();
  await actionsPanel().findByText(en('profileActionsEmpty'));
  expect(requestedPaths()).toEqual([
    todayPath,
    actionsPath,
    todayPath,
    actionsPath,
  ]);
  expect(get.mock.calls.filter(([path]) => path === todayPath)).toEqual([
    [todayPath, { cache: 'no-store' }],
    [todayPath, { cache: 'no-store' }],
  ]);
});
