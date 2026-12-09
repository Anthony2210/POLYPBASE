import { fireEvent, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { type ComponentProps, StrictMode } from 'react';
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from 'vitest';

import { apiGet, apiPost } from '../api/client';
import { createTranslator, type Language, type Translator } from '../i18n';
import { renderWithLocale } from '../test/renderWithLocale';
import type { PersonalActionsResponse } from '../types';
import PilotageToday from './PilotageToday';
import cardStyles from './TodayLocationCard.module.css';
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
const previewPath = '/api/profile/actions/?limit=5&offset=0';
const journalPath = '/api/profile/actions/?limit=20&offset=0';
const nextJournalPath = '/api/profile/actions/?limit=20&offset=20';
const dayRequest = [todayPath, { cache: 'no-store' }];
const atlas = { id: 8, name: 'Atlas' };
const boreal = { id: 2, name: 'Boreal' };
const en = createTranslator('en');

// JSDOM can concatenate the spans of the accessible name without a space.
function recordedName(code: string) {
  return (name: string) =>
    name.replace(/\s/g, '') === `${code}${en('pilotageRecorded')}`;
}

function box(id: number, overrides: Partial<TodayBox> = {}): TodayBox {
  return {
    id,
    local_code: `BOX-${id}`,
    global_code: `DEMO-BOX-${id}`,
    thermal_zone: atlas,
    status: 'due_today',
    ...overrides,
  };
}

const recorded = box(1, { status: 'recorded' });
const due = box(2);
const missed = box(3, { status: 'missed' });
const emptyPage: PersonalActionsResponse = {
  results: [],
  has_more: false,
  next_offset: null,
};
const get = vi.mocked(apiGet);
const post = vi.mocked(apiPost);

function mockReads(results: TodayBox[], journalHasMore = false) {
  get.mockImplementation(async (path) => {
    switch (path) {
      case todayPath:
        return { results };
      case previewPath:
      case nextJournalPath:
        return emptyPage;
      case journalPath:
        return journalHasMore
          ? { ...emptyPage, has_more: true, next_offset: 20 }
          : emptyPage;
      default:
        throw new Error(`Unexpected read: ${path}`);
    }
  });
}

function today(
  t: Translator,
  props: Partial<ComponentProps<typeof PilotageToday>> = {},
) {
  return (
    <PilotageToday
      activeOrganizationId={7}
      isPhoneLayout
      onOpenBox={vi.fn()}
      onOpenZone={vi.fn()}
      t={t}
      {...props}
    />
  );
}

beforeEach(() => {
  get.mockReset();
  post.mockReset();
});
afterEach(() => vi.restoreAllMocks());

// JSDOM does not open or focus a native modal. Leave focus restoration to ReadDialog.
const dialogPrototype = HTMLDialogElement.prototype;
const dialogMethods = ['showModal', 'close'] as const;
const originalDialogMethods = dialogMethods.map((name) =>
  Object.getOwnPropertyDescriptor(dialogPrototype, name),
);

beforeAll(() => {
  if (typeof dialogPrototype.showModal !== 'function') {
    Object.defineProperty(dialogPrototype, 'showModal', {
      configurable: true,
      value(this: HTMLDialogElement) {
        this.open = true;
        this.querySelector('button')?.focus();
      },
    });
  }
  if (typeof dialogPrototype.close !== 'function') {
    Object.defineProperty(dialogPrototype, 'close', {
      configurable: true,
      value(this: HTMLDialogElement) {
        this.open = false;
      },
    });
  }
});

afterAll(() => {
  dialogMethods.forEach((name, index) => {
    const descriptor = originalDialogMethods[index];
    if (descriptor) Object.defineProperty(dialogPrototype, name, descriptor);
    else Reflect.deleteProperty(dialogPrototype, name);
  });
});

const languages: Language[] = ['fr', 'en', 'ja'];

describe.each(languages)('day summary in %s', (language) => {
  const cases: {
    state: string;
    results: TodayBox[];
    sentence: (t: Translator) => string;
  }[] = [
    { state: 'empty', results: [], sentence: (t) => t('pilotageTodayEmpty') },
    {
      state: 'done',
      results: [recorded],
      sentence: (t) => t('pilotageTodayDone'),
    },
    {
      state: 'single',
      results: [recorded, due],
      sentence: (t) => t('pilotageTodayOne'),
    },
    {
      state: 'plural',
      results: [recorded, due, missed],
      sentence: (t) => t('pilotageTodayMany').replace('{count}', '2'),
    },
  ];

  it.each(cases)('shows the $state sentence', async ({ results, sentence }) => {
    mockReads(results);
    renderWithLocale(language, (t) => today(t));

    const t = createTranslator(language);
    await waitFor(() =>
      expect(screen.getByRole('status').textContent).not.toBe(t('loading')),
    );
    expect(screen.getByRole('status').textContent).toBe(sentence(t));
    expect(screen.queryAllByRole('article')).toHaveLength(
      results.length ? 1 : 0,
    );
  });
});

it('orders locations and their boxes, showing the worst status and keeping recorded links usable', async () => {
  const user = userEvent.setup();
  const onOpenBox = vi.fn();
  const onOpenZone = vi.fn();
  const globalOnly = box(5, {
    local_code: '',
    global_code: 'DEMO/BOX 5',
    status: 'missed',
  });
  mockReads([
    box(6, { thermal_zone: null, status: 'recorded' }),
    box(4, { thermal_zone: boreal }),
    recorded,
    due,
    globalOnly,
    missed,
  ]);
  renderWithLocale('en', (t) => today(t, { onOpenBox, onOpenZone }));
  const noZone = en('noZone');

  const cards = await screen.findAllByRole('article');
  expect(
    cards.map((card) => within(card).getByRole('heading').textContent),
  ).toEqual(['Atlas', 'Boreal', noZone]);
  expect(cards.map((card) => card.getAttribute('data-status'))).toEqual([
    'missed',
    'due_today',
    'recorded',
  ]);
  expect(within(cards[2]).queryByRole('link', { name: noZone })).toBeNull();

  const firstCard = within(cards[0]);
  const zoneLink = firstCard.getByRole('link', { name: 'Atlas' });
  expect(zoneLink.getAttribute('href')).toBe('/zones/8');
  await user.click(zoneLink);
  expect(onOpenZone).toHaveBeenCalledExactlyOnceWith(8);

  const boxes = within(firstCard.getByRole('list'));
  const orderedLinks = [
    boxes.getByRole('link', { name: 'BOX-3' }),
    boxes.getByRole('link', { name: 'DEMO/BOX 5' }),
    boxes.getByRole('link', { name: 'BOX-2' }),
    boxes.getByRole('link', { name: recordedName('BOX-1') }),
  ];
  expect(boxes.getAllByRole('link')).toEqual(orderedLinks);
  expect(orderedLinks.map((link) => link.getAttribute('href'))).toEqual([
    '/boxes/DEMO-BOX-3',
    '/boxes/DEMO%2FBOX%205',
    '/boxes/DEMO-BOX-2',
    '/boxes/DEMO-BOX-1',
  ]);
  // Vitest stubs CSS Modules; check the strike-through hook and accessible label separately.
  expect(boxes.getByText('BOX-1').classList.contains(cardStyles.recorded)).toBe(
    true,
  );
  expect(boxes.getByText('BOX-2').classList.contains(cardStyles.recorded)).toBe(
    false,
  );
  await user.click(orderedLinks[3]);
  expect(onOpenBox).toHaveBeenCalledExactlyOnceWith(1);
});

it('opens the full location list when rows overflow and restores focus on close and cancel', async () => {
  const user = userEvent.setup();
  const onOpenBox = vi.fn();
  mockReads([recorded, due, missed]);
  vi.spyOn(Element.prototype, 'getBoundingClientRect').mockImplementation(
    function (this: Element) {
      if (this.classList.contains(cardStyles.slot))
        return new DOMRect(0, 0, 100, 50);
      if (this.classList.contains(cardStyles.list))
        return new DOMRect(0, 0, 100, 60);
      if (this.classList.contains(cardStyles.disclosure))
        return new DOMRect(0, 20, 100, 30);
      if (this.tagName === 'LI' && this.parentElement) {
        const index = Array.from(this.parentElement.children).indexOf(this);
        return new DOMRect(0, index * 20, 100, 20);
      }
      return new DOMRect();
    },
  );
  renderWithLocale('en', (t) => today(t, { onOpenBox }));

  const card = within(await screen.findByRole('article'));
  const more = card.getByRole('button');
  const rows = card.getAllByRole('listitem');
  expect(rows.map((row) => row.classList.contains(cardStyles.hidden))).toEqual([
    false,
    true,
    true,
  ]);
  expect(screen.queryByRole('dialog')).toBeNull();

  await user.click(more);
  const dialog = screen.getByRole<HTMLDialogElement>('dialog', {
    name: 'Atlas',
  });
  const close = within(dialog).getByRole('button', { name: en('close') });
  expect(dialog.open).toBe(true);
  expect(document.activeElement).toBe(close);
  const fullList = within(dialog);
  expect(fullList.getAllByRole('link')).toEqual([
    fullList.getByRole('link', { name: 'BOX-3' }),
    fullList.getByRole('link', { name: 'BOX-2' }),
    fullList.getByRole('link', { name: recordedName('BOX-1') }),
  ]);
  expect(
    fullList
      .getAllByRole('listitem')
      .some((row) => row.classList.contains(cardStyles.hidden)),
  ).toBe(false);

  await user.click(close);
  expect(screen.queryByRole('dialog')).toBeNull();
  expect(dialog.open).toBe(false);
  expect(document.activeElement).toBe(more);

  await user.keyboard('{Enter}');
  const reopened = screen.getByRole('dialog', { name: 'Atlas' });
  // Escape's native dialog cancel event is not generated by JSDOM.
  fireEvent(reopened, new Event('cancel', { cancelable: true }));
  expect(screen.queryByRole('dialog')).toBeNull();
  expect(document.activeElement).toBe(more);

  await user.keyboard('{Enter}');
  await user.click(
    within(screen.getByRole('dialog')).getByRole('link', { name: 'BOX-2' }),
  );
  expect(onOpenBox).toHaveBeenCalledExactlyOnceWith(2);
  expect(screen.queryByRole('dialog')).toBeNull();
  expect(more.textContent).toBe(en('pilotageMoreMany').replace('{count}', '2'));
});

it.each([
  { layout: 'desktop', isPhoneLayout: false, homeActions: [[previewPath]] },
  { layout: 'phone', isPhoneLayout: true, homeActions: [] },
])(
  'requests only the appropriate preview and Journal pages on $layout',
  async ({ isPhoneLayout, homeActions }) => {
    const user = userEvent.setup();
    mockReads([], true);
    const journalLabel = en('pilotageJournal');
    const loadMoreLabel = en('adminAuditLoadMore');
    renderWithLocale('en', (t) => today(t, { isPhoneLayout }));

    await screen.findByText(en('pilotageTodayEmpty'));
    const requests = () =>
      get.mock.calls.filter(([path]) =>
        path.startsWith('/api/profile/actions/'),
      );
    expect(requests()).toEqual(homeActions);
    expect(screen.queryByRole('button', { name: loadMoreLabel })).toBeNull();

    const trigger = screen.getByRole('button', { name: journalLabel });
    await user.click(trigger);
    const journal = within(screen.getByRole('dialog', { name: journalLabel }));
    const loadMore = await journal.findByRole('button', {
      name: loadMoreLabel,
    });
    expect(requests()).toEqual([...homeActions, [journalPath]]);

    await user.click(loadMore);
    expect(journal.queryByRole('button', { name: loadMoreLabel })).toBeNull();
    await user.click(journal.getByRole('button', { name: en('close') }));
    expect(screen.queryByRole('dialog', { name: journalLabel })).toBeNull();
    expect(document.activeElement).toBe(trigger);
    expect(requests()).toEqual([
      ...homeActions,
      [journalPath],
      [nextJournalPath],
    ]);
  },
);

it('reads the light day endpoint exactly once on returning after a measurement in StrictMode', async () => {
  const user = userEvent.setup();
  const onOpenBox = vi.fn();
  mockReads([due]);
  post.mockImplementation(async () => {
    mockReads([{ ...due, status: 'recorded' }]);
    return { id: 42, polyp_count: 0 };
  });

  function renderHome() {
    return renderWithLocale('en', (t) => (
      <StrictMode>{today(t, { onOpenBox })}</StrictMode>
    ));
  }

  const home = renderHome();
  await user.click(await screen.findByRole('link', { name: 'BOX-2' }));
  expect(onOpenBox).toHaveBeenCalledExactlyOnceWith(due.id);
  expect(get.mock.calls).toEqual([dayRequest]);
  home.unmount();

  await apiPost(`/api/boxes/${due.id}/measurements/`, { polyp_count: 0 });
  get.mockClear();
  renderHome();

  await screen.findByRole('link', { name: recordedName('BOX-2') });
  expect(screen.getByRole('status').textContent).toBe(en('pilotageTodayDone'));
  expect(screen.getByRole('article').getAttribute('data-status')).toBe(
    'recorded',
  );
  expect(get.mock.calls).toEqual([dayRequest]);
});
