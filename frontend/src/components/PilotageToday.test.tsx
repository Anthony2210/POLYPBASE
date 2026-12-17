import { fireEvent, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { type ComponentProps, StrictMode } from 'react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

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
import sparklineStyles from './TemperatureSparkline.module.css';
import {
  formatServerRoundedDeviation,
  type TodayBox,
  type ZoneThermalMonitoringSummary,
} from './TodayLocationRow';
import rowStyles from './TodayLocationRow.module.css';

vi.mock('../api/client', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../api/client')>()),
  apiGet: vi.fn(),
  apiPost: vi.fn(),
}));
vi.mock('../hooks/useIsTabletLayout', () => ({
  useIsTabletLayout: () => false,
}));

const todayPath =
  '/api/overview/active-boxes/?today_only=1&include_thermal_monitoring=1';
const actionsPath = `/api/profile/journal/?${new URLSearchParams({
  period: 'all',
  limit: '50',
  timezone: getBrowserTimeZone(),
}).toString()}`;
const referenceDate = '2026-04-15';
const windowStart = '2026-04-15T06:00:00Z';
const windowEnd = '2026-04-15T10:00:00Z';
const atlas = { id: 8, name: 'Atlas' };
const boreal = { id: 2, name: 'Boreal' };
const coral = { id: 9, name: 'Coral' };
const en = createTranslator('en');
const fr = createTranslator('fr');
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

function monitoringSummary(
  zoneId: number,
  overrides: Partial<ZoneThermalMonitoringSummary> = {},
): ZoneThermalMonitoringSummary {
  return {
    zone_id: zoneId,
    mean_temperature_c: 25.2,
    target_temperature_c: '25.0',
    rounded_deviation_c: '0.2',
    deviation_level: 'normal',
    series: [
      [Date.parse('2026-04-15T06:30:00Z'), 25.1],
      [Date.parse('2026-04-15T09:30:00Z'), 25.3],
    ],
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
  monitoringZones: Record<string, ZoneThermalMonitoringSummary> = {},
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
        thermal_monitoring: {
          start: windowStart,
          end: windowEnd,
          zones: monitoringZones,
        },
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

beforeEach(() => {
  get.mockReset();
  post.mockReset();
});
afterEach(() => vi.restoreAllMocks());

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
    expect(records.queryByRole('list')).toBeNull();
    expect(
      records.queryByRole('button', {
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
  'exposes the next scheduled day action in $language with the correct plural',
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
    const button = await records.findByRole('button', { name: expected });
    expect(records.getByText(t('pilotageTodayEmpty'))).toBeTruthy();
    await user.click(button);
    expect(onOpenOverview).toHaveBeenCalledExactlyOnceWith();
    expect(requestedPaths()).toEqual([todayPath, actionsPath]);
  },
);

it('renders one compact link row per location with no box list and keeps finished locations', async () => {
  const user = userEvent.setup();
  const onOpenZone = vi.fn();
  mockReads(
    [
      box(6, { thermal_zone: null, status: 'recorded' }),
      box(4, { thermal_zone: boreal, status: 'recorded' }),
      recorded,
      due,
      anotherDue,
    ],
    [],
    undefined,
    null,
    {
      [String(atlas.id)]: monitoringSummary(atlas.id),
      [String(boreal.id)]: monitoringSummary(boreal.id, {
        mean_temperature_c: 15.0,
        target_temperature_c: '15.0',
        rounded_deviation_c: '0.0',
        deviation_level: 'normal',
      }),
    },
  );
  renderWithLocale('en', (t) => today(t, { onOpenZone }));

  const records = within(
    screen.getByRole('region', { name: en('pilotageRecordsHeading') }),
  );
  const items = await records.findAllByRole('listitem');
  expect(items).toHaveLength(3);

  // No box codes or box links appear in the home daily readings block.
  expect(records.queryByText(due.global_code)).toBeNull();
  expect(records.queryByText(anotherDue.global_code)).toBeNull();

  // First row: Atlas (1 / 3), whole row is a link to /zones/8.
  const atlasLink = within(items[0]).getByRole('link');
  expect(atlasLink.getAttribute('href')).toBe('/zones/8');
  expect(atlasLink.getAttribute('data-complete')).toBe('false');
  const atlasMeter = within(atlasLink).getByRole('meter', {
    name: 'Boxes recorded at Atlas',
  });
  expect(atlasMeter.getAttribute('aria-valuenow')).toBe('1');
  expect(atlasMeter.getAttribute('aria-valuemax')).toBe('3');
  expect(within(atlasLink).getByText('1 / 3')).toBeTruthy();

  // Modified click does not hijack navigation.
  const nativeClick = vi.fn((event: Event) => {
    const prevented = event.defaultPrevented;
    event.preventDefault();
    return prevented;
  });
  window.addEventListener('click', nativeClick, { once: true });
  try {
    fireEvent.click(atlasLink, { ctrlKey: true });
  } finally {
    window.removeEventListener('click', nativeClick);
  }
  expect(nativeClick).toHaveReturnedWith(false);
  expect(onOpenZone).not.toHaveBeenCalled();

  await user.click(atlasLink);
  expect(onOpenZone).toHaveBeenCalledExactlyOnceWith(atlas.id);

  // Second row: finished location Boreal stays in list (1 / 1).
  const borealLink = within(items[1]).getByRole('link');
  expect(borealLink.getAttribute('href')).toBe('/zones/2');
  expect(borealLink.getAttribute('data-complete')).toBe('true');
  expect(within(borealLink).getByText('1 / 1')).toBeTruthy();

  // Third row: unlocated boxes appear last without a link.
  expect(within(items[2]).queryByRole('link')).toBeNull();
  expect(within(items[2]).getByText(en('noZone'))).toBeTruthy();
  expect(within(items[2]).getByText('1 / 1')).toBeTruthy();
});

it('orders location rows by the Locations page temperature order', async () => {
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

  const records = within(
    screen.getByRole('region', { name: en('pilotageRecordsHeading') }),
  );
  const links = await records.findAllByRole('link');
  expect(
    links.map((link) => link.querySelector(`.${rowStyles.name}`)?.textContent),
  ).toEqual(['Zone 5.0°C', 'Zone 10.0°C', 'Zone 30.0°C']);
});

it('applies fixed level colors to deviation and curve, and exposes level names to screen readers only', async () => {
  mockReads(
    [
      box(1, { thermal_zone: atlas }),
      box(2, { thermal_zone: boreal }),
      box(3, { thermal_zone: coral }),
    ],
    [],
    undefined,
    null,
    {
      [String(atlas.id)]: monitoringSummary(atlas.id, {
        mean_temperature_c: 25.3,
        target_temperature_c: '25.0',
        rounded_deviation_c: '0.3',
        deviation_level: 'normal',
      }),
      [String(boreal.id)]: monitoringSummary(boreal.id, {
        mean_temperature_c: 24.4,
        target_temperature_c: '25.0',
        rounded_deviation_c: '-0.6',
        deviation_level: 'watch',
      }),
      [String(coral.id)]: monitoringSummary(coral.id, {
        mean_temperature_c: 27.1,
        target_temperature_c: '25.0',
        rounded_deviation_c: '2.1',
        deviation_level: 'out',
      }),
    },
  );
  renderWithLocale('fr', (t) => today(t));

  const records = within(
    screen.getByRole('region', { name: fr('pilotageRecordsHeading') }),
  );
  const links = await records.findAllByRole('link');

  const expected = [
    {
      link: links[0],
      level: 'normal',
      levelClass: rowStyles.levelNormal,
      sparklineLevelClass: sparklineStyles.levelNormal,
      levelLabel: fr('temperatureLevelNormal'),
      deviation: '+0,3 °C',
    },
    {
      link: links[1],
      level: 'watch',
      levelClass: rowStyles.levelWatch,
      sparklineLevelClass: sparklineStyles.levelWatch,
      levelLabel: fr('temperatureLevelWatch'),
      deviation: '−0,6 °C',
    },
    {
      link: links[2],
      level: 'out',
      levelClass: rowStyles.levelOut,
      sparklineLevelClass: sparklineStyles.levelOut,
      levelLabel: fr('temperatureLevelOut'),
      deviation: '+2,1 °C',
    },
  ];

  for (const {
    link,
    level,
    levelClass,
    sparklineLevelClass,
    levelLabel,
    deviation,
  } of expected) {
    expect(link.getAttribute('data-level')).toBe(level);
    const deviationEl = link.querySelector(`.${rowStyles.deviation}`);
    expect(deviationEl?.classList.contains(levelClass)).toBe(true);
    expect(deviationEl?.textContent).toContain(deviation);
    const srOnly = deviationEl?.querySelector('.sr-only');
    expect(srOnly?.textContent).toContain(levelLabel);

    const curveSlot = link.querySelector(`.${sparklineStyles.curveSlot}`);
    expect(curveSlot?.classList.contains(sparklineLevelClass)).toBe(true);
    expect(curveSlot?.querySelector('svg')).toBeTruthy();
    expect(
      curveSlot?.querySelector(`line.${sparklineStyles.setpoint}`),
    ).toBeTruthy();
    expect(
      curveSlot?.querySelector(`path.${sparklineStyles.curveLine}`),
    ).toBeTruthy();
  }
});

it('displays server rounded_deviation_c verbatim without client rounding', async () => {
  expect(formatServerRoundedDeviation('0.54', 'en-GB')).toBe('+0.54 °C');
  expect(formatServerRoundedDeviation('-0.55', 'fr-FR')).toBe('−0,55 °C');
  expect(formatServerRoundedDeviation('0.0', 'fr-FR')).toBe('0,0 °C');

  mockReads([box(1, { thermal_zone: atlas })], [], undefined, null, {
    [String(atlas.id)]: monitoringSummary(atlas.id, {
      mean_temperature_c: 25.54,
      target_temperature_c: '25.0',
      rounded_deviation_c: '0.5',
      deviation_level: 'normal',
    }),
  });
  renderWithLocale('fr', (t) => today(t));

  const records = within(
    screen.getByRole('region', { name: fr('pilotageRecordsHeading') }),
  );
  const link = await records.findByRole('link');
  expect(link.textContent).toContain('25,5 °C');
  expect(link.textContent).toContain('Consigne 25 °C');
  expect(link.textContent).toContain('+0,5 °C');
});

it('handles unavailable 4-hour temperature, missing setpoint, and 0 °C as a real value', async () => {
  mockReads(
    [
      box(1, { thermal_zone: atlas }),
      box(2, { thermal_zone: boreal }),
      box(3, { thermal_zone: coral }),
    ],
    [],
    undefined,
    null,
    {
      // Unavailable (no readings in 4h)
      [String(atlas.id)]: monitoringSummary(atlas.id, {
        mean_temperature_c: null,
        target_temperature_c: '20.0',
        rounded_deviation_c: null,
        deviation_level: null,
        series: [],
      }),
      // No setpoint
      [String(boreal.id)]: monitoringSummary(boreal.id, {
        mean_temperature_c: 18.4,
        target_temperature_c: null,
        rounded_deviation_c: null,
        deviation_level: null,
        series: [[Date.parse('2026-04-15T09:00:00Z'), 18.4]],
      }),
      // 0 °C mean and 0 °C target
      [String(coral.id)]: monitoringSummary(coral.id, {
        mean_temperature_c: 0,
        target_temperature_c: '0.0',
        rounded_deviation_c: '0.0',
        deviation_level: 'normal',
        series: [[Date.parse('2026-04-15T09:00:00Z'), 0]],
      }),
    },
  );
  renderWithLocale('fr', (t) => today(t));

  const records = within(
    screen.getByRole('region', { name: fr('pilotageRecordsHeading') }),
  );
  const [unavailableLink, noSetpointLink, zeroLink] =
    await records.findAllByRole('link');

  // Unavailable: "Indisponible" + "Aucune mesure depuis 4 heures", no level, no SVG curve.
  expect(unavailableLink.getAttribute('data-level')).toBeNull();
  expect(
    within(unavailableLink).getByText(fr('pilotageTempUnavailable')),
  ).toBeTruthy();
  expect(
    within(unavailableLink).getByText(fr('pilotageTempNoReadings4h')),
  ).toBeTruthy();
  expect(unavailableLink.querySelector(`.${rowStyles.deviation}`)).toBeNull();
  expect(
    unavailableLink.querySelector(`.${sparklineStyles.curve}`),
  ).toBeNull();

  // No setpoint: mean shown, no setpoint, no deviation, no dashed line, neutral single dot.
  expect(noSetpointLink.getAttribute('data-level')).toBeNull();
  expect(noSetpointLink.textContent).toContain('18,4 °C');
  expect(noSetpointLink.textContent).not.toContain(fr('targetTemperature'));
  expect(noSetpointLink.querySelector(`.${rowStyles.deviation}`)).toBeNull();
  expect(
    noSetpointLink.querySelector(`line.${sparklineStyles.setpoint}`),
  ).toBeNull();
  expect(
    noSetpointLink.querySelector(`circle.${sparklineStyles.curveDot}`),
  ).toBeTruthy();

  // 0 °C: real value, never treated as missing.
  expect(zeroLink.getAttribute('data-level')).toBe('normal');
  expect(zeroLink.textContent).toContain('0,0 °C');
  expect(zeroLink.textContent).toContain('Consigne 0 °C');
  expect(
    zeroLink.querySelector(`line.${sparklineStyles.setpoint}`),
  ).toBeTruthy();
  expect(
    zeroLink.querySelector(`circle.${sparklineStyles.curveDot}`),
  ).toBeTruthy();
});

it('shows the recent actions panel with clickable box codes and personal journal trigger', async () => {
  const user = userEvent.setup();
  const onOpenBoxByCode = vi.fn();
  const onOpenPersonalJournal = vi.fn();
  mockReads(
    [],
    [
      action(1, 'TUB-NOR-1.001'),
      action(2, 'CSO-JKA-4.010'),
      action(3, 'AAL-FGU-12.100'),
      action(4, 'AUR-LAB-2.004'),
    ],
  );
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
    name: en('pilotageActionsSeeAll'),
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

it('reads each endpoint once per desktop mount and keeps finished location in list after recording zero', async () => {
  mockReads([due], [], undefined, null, {
    [String(atlas.id)]: monitoringSummary(atlas.id),
  });
  post.mockImplementation(async () => {
    mockReads([{ ...due, status: 'recorded' }], [], undefined, null, {
      [String(atlas.id)]: monitoringSummary(atlas.id),
    });
    return { id: 42, polyp_count: 0 };
  });

  function renderHome() {
    return renderWithLocale('en', (t) => <StrictMode>{today(t)}</StrictMode>);
  }

  const home = renderHome();
  const records = within(
    screen.getByRole('region', { name: en('pilotageRecordsHeading') }),
  );
  await records.findByRole('link');
  expect(records.getByRole('meter').getAttribute('aria-valuenow')).toBe('0');
  await actionsPanel().findByText(en('profileActionsEmpty'));
  expect(requestedPaths()).toEqual([todayPath, actionsPath]);
  home.unmount();

  const measurementPath = `/api/boxes/${due.id}/measurements/`;
  await apiPost(measurementPath, { polyp_count: 0 });
  expect(post).toHaveBeenCalledExactlyOnceWith(measurementPath, {
    polyp_count: 0,
  });
  renderHome();

  const recordsAfter = within(
    screen.getByRole('region', { name: en('pilotageRecordsHeading') }),
  );
  const link = await recordsAfter.findByRole('link');
  expect(link.getAttribute('data-complete')).toBe('true');
  expect(within(link).getByText('1 / 1')).toBeTruthy();
  const meter = within(link).getByRole('meter');
  expect(meter.getAttribute('aria-valuenow')).toBe('1');
  expect(meter.getAttribute('aria-valuemax')).toBe('1');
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
