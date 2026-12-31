import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import {
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from 'vitest';

import { createTranslator } from '../i18n';
import type {
  BoxLocation,
  FamilyChartBox,
  FamilyChartsResponse,
  LineageGraph,
  LineageGraphEdge,
  LineageGraphNode,
} from '../types';
import FamilyTimeline from './FamilyTimeline';

const loadFamilyCharts = vi.hoisted(() => vi.fn());
vi.mock('../api/familyCharts', () => ({
  FAMILY_CHART_BATCH_SIZE: 48,
  loadFamilyCharts,
}));

let isPhone = false;

beforeAll(() => {
  document.documentElement.lang = 'fr';
  vi.stubGlobal(
    'ResizeObserver',
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    },
  );
  Object.defineProperty(SVGSVGElement.prototype, 'getScreenCTM', {
    configurable: true,
    value: () => null,
  });
});

beforeEach(() => {
  isPhone = false;
  vi.stubGlobal('matchMedia', (query: string) => ({
    matches: isPhone && query.includes('max-width: 759px'),
    media: query,
    addEventListener() {},
    removeEventListener() {},
  }));
  loadFamilyCharts.mockReset();
  window.scrollBy = vi.fn();
  Element.prototype.scrollIntoView = vi.fn();
});

afterEach(() => vi.clearAllMocks());

const t = createTranslator('fr');

function node(
  id: number,
  overrides: Partial<LineageGraphNode> = {},
): LineageGraphNode {
  return {
    id,
    global_code: `LAB-DEM-1.${String(id).padStart(3, '0')}`,
    local_code: '',
    status: 'active',
    species_name: 'Aurelia demo',
    thermal_zone_id: 7,
    thermal_zone_name: 'Armoire 2, bas',
    organization_name: 'Demo',
    is_root: false,
    first_record_on: '2026-01-05',
    last_record_on: '2026-03-02',
    deactivated_on: null,
    ...overrides,
  };
}

function edge(
  source: number,
  target: number,
  date: string | null,
  extra: Partial<LineageGraphEdge> = {},
): LineageGraphEdge {
  return {
    id: source * 1000 + target,
    source,
    target,
    relationship_type: 'subculture',
    allocated_polyps: null,
    event: date
      ? {
          id: source * 1000 + target,
          event_date: date,
          reason: '',
          notes: '',
          user: null,
          user_identity: null,
        }
      : null,
    ...extra,
  };
}

function graph(
  rootId: number,
  nodes: LineageGraphNode[],
  edges: LineageGraphEdge[],
): LineageGraph {
  return {
    root_box_id: rootId,
    nodes: nodes.map((item) => ({ ...item, is_root: item.id === rootId })),
    edges,
    truncated: false,
    max_nodes: 250,
  };
}

const zone = { id: 7, name: 'Armoire 2, bas' } as BoxLocation['thermal_zone'];

function chartBox(
  id: number,
  counts: [string, number, number][],
  extra: Partial<FamilyChartBox> = {},
): FamilyChartBox {
  return {
    id,
    earliest_biological_measurement_on: counts[0]?.[0] ?? null,
    locations: [],
    movements: [],
    measurements: counts.map(([date, polyps, ephyrae]) => ({
      date,
      polyp_count: polyps,
      ephyrae_count: ephyrae,
      salinity_psu: null,
    })),
    historical_transitions: [],
    lifecycle_events: [],
    subcultures: [],
    temperature_periods: [],
    historical_temperatures: [],
    temperature_setpoints: [],
    average_temperature_c: null,
    location_setpoint_c: null,
    ...extra,
  };
}

function respond(boxes: FamilyChartBox[]) {
  loadFamilyCharts.mockImplementation(
    async (_root: number, ids: number[]): Promise<FamilyChartsResponse> => ({
      history_end_date: '2026-12-28',
      results: boxes.filter((box) => ids.includes(box.id)),
      temperatures_by_zone: {},
    }),
  );
}

// Mother 2 (inactive) gave 1.004 (open) and 1.003 on Dec 1; 1.004 gave 1.005.
const family = graph(
  4,
  [
    node(2, {
      status: 'inactive',
      deactivated_on: '2026-03-12',
      first_record_on: '2025-06-02',
    }),
    node(4, { first_record_on: '2025-12-01' }),
    node(3, {
      status: 'inactive',
      deactivated_on: '2026-07-08',
      first_record_on: '2025-12-01',
    }),
    node(5, {
      thermal_zone_name: 'Armoire 1',
      thermal_zone_id: 8,
      first_record_on: '2026-05-18',
    }),
  ],
  [
    edge(2, 4, '2025-12-01', { allocated_polyps: 40 }),
    edge(2, 3, '2025-12-01', { allocated_polyps: 0 }),
    edge(4, 5, '2026-05-18'),
  ],
);
const familyCharts = [
  chartBox(2, [
    ['2025-06-02', 20, 0],
    ['2025-12-01', 98, 11],
  ]),
  chartBox(4, [
    ['2025-12-01', 40, 0],
    ['2026-05-18', 12, 0],
  ]),
  chartBox(3, [['2025-12-01', 40, 0]]),
  chartBox(5, [['2026-05-18', 25, 0]]),
];

async function renderFamily(
  value: LineageGraph,
  boxes: FamilyChartBox[] = familyCharts,
) {
  respond(boxes);
  const onSelectBox = vi.fn<(id: number, code: string) => void>();
  const onOpenZone = vi.fn<(id: number) => void>();
  render(
    <FamilyTimeline
      graph={value}
      language="fr"
      t={t}
      onSelectBox={onSelectBox}
      onOpenZone={onOpenZone}
    />,
  );
  await waitFor(() => expect(loadFamilyCharts).toHaveBeenCalled());
  await waitFor(() =>
    expect(document.querySelector('.bio-trend-dot')).not.toBeNull(),
  );
  return { onSelectBox, onOpenZone };
}

function cell(code: string) {
  return screen
    .getByText(code, { selector: 'a, strong' })
    .closest('[data-family-box]') as HTMLElement;
}

function heading(code: string) {
  return within(cell(code)).getByRole('heading').textContent;
}

function diamond(code: string) {
  return cell(code).querySelector(
    '.bio-trend-event.is-subculture',
  ) as SVGGElement;
}

describe('FamilyTimeline', () => {
  it('shows a box without family as such', async () => {
    render(
      <FamilyTimeline
        graph={graph(1, [node(1)], [])}
        language="fr"
        t={t}
        onSelectBox={vi.fn()}
      />,
    );

    expect(
      screen.getByText('Aucune famille connue pour cette boîte'),
    ).toBeTruthy();
    expect(
      screen.getByText(
        'Sa mère est inconnue et aucun repiquage n’est enregistré.',
      ),
    ).toBeTruthy();
    expect(loadFamilyCharts).not.toHaveBeenCalled();
  });

  it('orders the cards and states each box origin without inventing values', async () => {
    const { onSelectBox, onOpenZone } = await renderFamily(family);

    const headings = screen
      .getAllByRole('heading', { level: 3 })
      .map((item) => item.textContent);
    expect(headings).toEqual(['Mère', 'Boîte actuelle', 'Sœur', 'Fille']);
    expect(
      within(cell('LAB-DEM-1.002')).getByText(
        /^Mère inconnue, inactive depuis le 12 mars 2026$/,
      ),
    ).toBeTruthy();
    expect(
      within(cell('LAB-DEM-1.004')).getByText(
        /^40 polypes reçus le 1 déc\. 2025$/,
      ),
    ).toBeTruthy();
    // A known zero allocation is a real count.
    expect(
      within(cell('LAB-DEM-1.003')).getByText(
        /^0 polypes reçus le 1 déc\. 2025, inactive/,
      ),
    ).toBeTruthy();
    // An unknown allocation states the date only.
    expect(
      within(cell('LAB-DEM-1.005')).getByText(/^Repiquée le 18 mai 2026$/),
    ).toBeTruthy();
    // Inactive boxes show no location; active ones open theirs.
    expect(
      within(cell('LAB-DEM-1.002')).queryByRole('button', { name: /Armoire/ }),
    ).toBeNull();
    await userEvent.click(
      within(cell('LAB-DEM-1.005')).getByRole('button', { name: 'Armoire 1' }),
    );
    expect(onOpenZone).toHaveBeenCalledWith(8);

    // The open box is not a link; another box opens.
    expect(within(cell('LAB-DEM-1.004')).queryByRole('link')).toBeNull();
    await userEvent.click(screen.getByRole('link', { name: 'LAB-DEM-1.002' }));
    expect(onSelectBox).toHaveBeenCalledWith(2, 'LAB-DEM-1.002');
  });

  it('states a recovered link', async () => {
    await renderFamily(
      graph(
        4,
        [node(2), node(4)],
        [edge(2, 4, null, { relationship_type: 'historical_import' })],
      ),
    );

    expect(
      within(cell('LAB-DEM-1.004')).getByText('Lien retrouvé et confirmé'),
    ).toBeTruthy();
    // A recovered link has no transplant date: no diamond on the mother.
    expect(diamond('LAB-DEM-1.002')).toBeNull();
  });

  it('shares one legend and one count scale across the cards', async () => {
    await renderFamily(family);

    // Each chart's own legend is hidden; the shared one drives them all.
    for (const legend of document.querySelectorAll(
      '.bio-trend-legend--footer',
    )) {
      expect(legend.hasAttribute('hidden')).toBe(true);
    }
    const ephyrae = screen.getByRole('button', { name: 'Éphyrules' });
    await userEvent.click(ephyrae);
    expect(ephyrae.getAttribute('aria-pressed')).toBe('false');
    expect(document.querySelectorAll('.bio-trend-dot.is-ephyrae')).toHaveLength(
      0,
    );

    // The smallest box (25 polyps) uses the family maximum (98), not its own.
    const topTick = (code: string) => {
      const labels = [
        ...cell(code).querySelectorAll(
          '.bio-trend-count-axis text, .bio-trend-value-label',
        ),
      ]
        .map((item) => item.textContent ?? '')
        .filter((text) => /^\d+$/.test(text))
        .map(Number);
      return Math.max(...labels);
    };
    expect(topTick('LAB-DEM-1.005')).toBe(topTick('LAB-DEM-1.002'));
    expect(topTick('LAB-DEM-1.005')).toBeGreaterThanOrEqual(98);
  });

  it('reads the stored mother count even without a loaded daughter chart', async () => {
    const date = '2026-03-02';
    const first = edge(1, 2, date, { allocated_polyps: 70 });
    const second = edge(1, 3, date, {
      event: first.event,
      allocated_polyps: 48,
    });
    await renderFamily(graph(2, [node(1), node(2), node(3)], [first, second]), [
      chartBox(1, [['2026-02-02', 20, 0]], {
        subcultures: [
          {
            id: 1002,
            effective_date: date,
            state_sequence: 4,
            polyp_count_before: 118,
            polyp_count_after: 0,
          },
        ],
      }),
      chartBox(2, [[date, 70, 0]]),
    ]);

    const mother = cell('LAB-DEM-1.001');
    const bridge = mother.querySelector('.bio-trend-subculture-bridge');
    expect(bridge).not.toBeNull();
    expect(Number(bridge?.getAttribute('y2'))).toBeGreaterThan(
      Number(bridge?.getAttribute('y1')),
    );
    expect(
      mother.querySelectorAll('.bio-trend-event.is-subculture'),
    ).toHaveLength(1);
    fireEvent.focus(diamond('LAB-DEM-1.001'));
    expect(
      document.querySelector('.bio-trend-reading-primary')?.textContent,
    ).toContain('118 → 0 polypes');

    await userEvent.click(
      screen.getByRole('button', { name: 'Courbes superposées' }),
    );
    expect(document.querySelector('.bio-trend-subculture-bridge')).toBeNull();
    expect(document.querySelector('.bio-trend-reading-primary')).toBeNull();
  });

  it('plots each same-day operation without combining counts or adding diamonds', async () => {
    const date = '2026-03-02';
    await renderFamily(
      graph(
        2,
        [node(1), node(2), node(3), node(4)],
        [edge(1, 2, date), edge(1, 3, date), edge(1, 4, date)],
      ),
      [
        chartBox(1, [['2026-02-02', 80, 0]], {
          subcultures: [
            {
              id: 1002,
              effective_date: date,
              state_sequence: 2,
              polyp_count_before: 118,
              polyp_count_after: 48,
            },
            {
              id: 1003,
              effective_date: date,
              state_sequence: 3,
              polyp_count_before: 48,
              polyp_count_after: 0,
            },
            {
              id: 1004,
              effective_date: date,
              state_sequence: 4,
              polyp_count_before: 0,
              polyp_count_after: null,
            },
          ],
        }),
        chartBox(2, [[date, 70, 0]]),
      ],
    );

    const mother = cell('LAB-DEM-1.001');
    const bridges = mother.querySelectorAll('.bio-trend-subculture-bridge');
    expect(bridges).toHaveLength(2);
    expect(bridges[0].getAttribute('y2')).toBe(bridges[1].getAttribute('y1'));
    expect(
      mother.querySelectorAll('.bio-trend-event.is-subculture'),
    ).toHaveLength(1);
    fireEvent.focus(diamond('LAB-DEM-1.001'));
    const reading = document.querySelector('.bio-trend-reading-primary');
    expect(reading?.textContent).toContain('Repiquage');
    expect(reading?.textContent).not.toContain('→');
  });

  it('selects a subculture from its diamond and clears it every other way', async () => {
    const user = userEvent.setup();
    await renderFamily(family);
    const pick = () =>
      diamond('LAB-DEM-1.002').querySelector(
        '.bio-trend-event-pick',
      ) as Element;

    // Only the diamond selects, never its line.
    await user.click(
      diamond('LAB-DEM-1.002').querySelector(
        '.bio-trend-event-line',
      ) as Element,
    );
    expect(heading('LAB-DEM-1.004')).toBe('Boîte actuelle');

    await user.click(pick());
    // Every daughter of that date is outlined and labelled; the rest is greyed.
    expect(heading('LAB-DEM-1.002')).toBe('Mère');
    expect(heading('LAB-DEM-1.004')).toBe('Fille');
    expect(heading('LAB-DEM-1.003')).toBe('Fille');
    expect(diamond('LAB-DEM-1.002').getAttribute('aria-pressed')).toBe('true');
    expect(cell('LAB-DEM-1.005').querySelector('article')?.className).toMatch(
      /dim/,
    );

    // The shared legend keeps the selection.
    await user.click(screen.getByRole('button', { name: 'Polypes' }));
    expect(heading('LAB-DEM-1.004')).toBe('Fille');
    // The same diamond clears it.
    await user.click(pick());
    expect(heading('LAB-DEM-1.004')).toBe('Boîte actuelle');

    // Enter on the focused diamond selects; Escape clears.
    diamond('LAB-DEM-1.002').focus();
    await user.keyboard('{Enter}');
    expect(heading('LAB-DEM-1.003')).toBe('Fille');
    await user.keyboard('{Escape}');
    expect(heading('LAB-DEM-1.003')).toBe('Sœur');

    // Space selects; a click on a coloured card clears.
    diamond('LAB-DEM-1.002').focus();
    await user.keyboard(' ');
    expect(heading('LAB-DEM-1.003')).toBe('Fille');
    await user.click(cell('LAB-DEM-1.004').querySelector('article') as Element);
    expect(heading('LAB-DEM-1.003')).toBe('Sœur');
  });

  it('lightly outlines the daughters while a diamond is hovered', async () => {
    await renderFamily(family);

    fireEvent.mouseEnter(diamond('LAB-DEM-1.002'));

    expect(cell('LAB-DEM-1.003').querySelector('article')?.className).toMatch(
      /related/,
    );
    expect(heading('LAB-DEM-1.003')).toBe('Sœur');
  });

  it('shows six boxes first and reveals a hidden daughter when selected', async () => {
    const user = userEvent.setup();
    const nodes = [node(1), ...[2, 3, 4, 5, 6, 7, 8].map((id) => node(id))];
    const large = graph(
      1,
      nodes,
      [2, 3, 4, 5, 6]
        .map((id) => edge(1, id, '2026-02-02'))
        .concat([edge(6, 7, '2026-03-02'), edge(6, 8, '2026-03-02')]),
    );
    await renderFamily(
      large,
      nodes.map((item) =>
        chartBox(item.id, [['2026-02-02', 10, 0]], {
          subcultures:
            item.id === 6
              ? [
                  {
                    id: 6007,
                    effective_date: '2026-03-02',
                    state_sequence: 2,
                    polyp_count_before: 20,
                    polyp_count_after: 12,
                  },
                ]
              : [],
        }),
      ),
    );

    const visibleMother = cell('LAB-DEM-1.006');
    expect(
      visibleMother.querySelectorAll('.bio-trend-subculture-bridge'),
    ).toHaveLength(1);
    expect(screen.getAllByRole('heading', { level: 3 })).toHaveLength(6);
    expect(
      screen.getByRole('button', {
        name: 'Afficher le reste de la famille (2 boîtes)',
      }),
    ).toBeTruthy();

    await user.click(
      diamond('LAB-DEM-1.006').querySelector(
        '.bio-trend-event-pick',
      ) as Element,
    );
    await act(async () => {});

    expect(screen.getAllByRole('heading', { level: 3 })).toHaveLength(8);
    expect(
      visibleMother.querySelectorAll('.bio-trend-subculture-bridge'),
    ).toHaveLength(1);
    expect(heading('LAB-DEM-1.007')).toBe('Fille');
    expect(heading('LAB-DEM-1.008')).toBe('Fille');
    expect(
      screen.queryByRole('button', { name: /Afficher le reste/ }),
    ).toBeNull();
  });

  it('overlays the curves, breaks them across a stop, and lists the boxes', async () => {
    const user = userEvent.setup();
    const stay = (id: number, start: string, end: string | null) => ({
      id,
      thermal_zone: zone,
      starts_at: `${start}T00:00:00Z`,
      ends_at: end ? `${end}T00:00:00Z` : null,
      end_date_unknown: false,
      notes: '',
    });
    await renderFamily(family, [
      ...familyCharts.filter((box) => box.id !== 4),
      chartBox(
        4,
        [
          ['2025-12-01', 40, 0],
          ['2026-01-05', 50, 0],
          ['2026-08-03', 60, 0],
        ],
        {
          average_temperature_c: 13.24,
          // No stay between March and August: the box was stopped.
          locations: [
            stay(1, '2025-12-01', '2026-03-01'),
            stay(2, '2026-08-01', null),
          ],
        },
      ),
    ]);

    await user.click(
      screen.getByRole('button', { name: 'Courbes superposées' }),
    );

    const svg = screen.getByRole('img', {
      name: 'Courbes de la famille depuis le premier relevé de chaque boîte',
    });
    // The selected box is drawn last, in two segments around its stop.
    const groups = svg.querySelectorAll(':scope > g:not(.bio-trend-time-tick)');
    const selectedGroup = groups[groups.length - 1];
    expect(selectedGroup.querySelectorAll('path.bio-trend-line')).toHaveLength(
      2,
    );
    expect(
      within(svg as unknown as HTMLElement).getByText('LAB-DEM-1.002'),
    ).toBeTruthy();

    const row = (code: string) =>
      screen.getByRole('article', {
        name: new RegExp(`^${code.replace('.', '\\.')}`),
      });
    expect(within(row('LAB-DEM-1.004')).getByText('13,2 °C')).toBeTruthy();
    // No measured day is unknown, never 0 °C.
    expect(within(row('LAB-DEM-1.002')).getByText('Inconnue')).toBeTruthy();
    expect(row('LAB-DEM-1.002').className).toMatch(/is-dead/);
    expect(within(row('LAB-DEM-1.002')).getByText('Inactive')).toBeTruthy();

    const motherButton = within(row('LAB-DEM-1.002')).getByRole('button', {
      name: 'LAB-DEM-1.002',
    });
    expect(motherButton.getAttribute('aria-pressed')).toBe('false');
    await user.click(row('LAB-DEM-1.002'));
    expect(motherButton.getAttribute('aria-pressed')).toBe('true');

    await user.click(screen.getByRole('button', { name: 'Température' }));
    expect(
      screen
        .getByRole('button', { name: 'Température' })
        .getAttribute('aria-pressed'),
    ).toBe('true');
  });

  it('falls back to the setpoint in the curves and the table, never in the mean', async () => {
    const user = userEvent.setup();
    const week = (start: string, end: string, value: string) => ({
      id: `setpoint-${start}`,
      source_kind: 'zone_setpoint' as const,
      temperature_c: value,
      iso_year: 2026,
      iso_week: 1,
      interval_start: start,
      interval_end: end,
      zone_id: 7,
      zone_name: 'Armoire 2, bas',
    });
    await renderFamily(family, [
      // Measured: the mean stays, the setpoint is not shown.
      chartBox(
        4,
        [
          ['2025-12-01', 40, 0],
          ['2025-12-15', 50, 0],
        ],
        {
          average_temperature_c: 13.24,
          location_setpoint_c: '12.0',
          temperature_setpoints: [week('2025-12-01', '2025-12-15', '12.0')],
        },
      ),
      // Inactive, never measured: its last location's setpoint, 0 °C kept.
      chartBox(2, [['2025-06-02', 20, 0]], { location_setpoint_c: '0.0' }),
      // Nothing known.
      chartBox(3, [['2025-12-01', 40, 0]]),
      chartBox(5, [['2026-05-18', 25, 0]], { location_setpoint_c: '15.0' }),
    ]);

    await user.click(
      screen.getByRole('button', { name: 'Courbes superposées' }),
    );
    const row = (code: string) =>
      screen.getByRole('article', {
        name: new RegExp(`^${code.replace('.', '\\.')}`),
      });
    expect(within(row('LAB-DEM-1.004')).getByText('13,2 °C')).toBeTruthy();
    expect(within(row('LAB-DEM-1.004')).queryByText(/Consigne/)).toBeNull();
    expect(row('LAB-DEM-1.002').textContent).toContain('Consigne 0,0 °C');
    expect(row('LAB-DEM-1.005').textContent).toContain('Consigne 15,0 °C');
    expect(within(row('LAB-DEM-1.003')).getByText('Inconnue')).toBeTruthy();

    await user.click(screen.getByRole('button', { name: 'Température' }));
    const svg = screen.getByRole('img', {
      name: 'Courbes de la famille depuis le premier relevé de chaque boîte',
    });
    // The selected box draws its setpoint days as one continuous curve.
    const groups = svg.querySelectorAll(':scope > g:not(.bio-trend-time-tick)');
    const selectedGroup = groups[groups.length - 1];
    expect(selectedGroup.querySelectorAll('path.bio-trend-line')).toHaveLength(
      1,
    );
    // 15 setpoint days, from the first record on.
    const line = selectedGroup.querySelector('path.bio-trend-line');
    expect(line?.getAttribute('d')?.match(/[ML]/g)).toHaveLength(15);
  });

  it('gives phones shortcuts and short view labels', async () => {
    isPhone = true;
    await renderFamily(family);

    expect(screen.getByRole('button', { name: 'Par boîte' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Superposées' })).toBeTruthy();
    const shortcuts = screen.getByRole('navigation', {
      name: 'Boîtes de la famille',
    });
    const buttons = within(shortcuts).getAllByRole('button');
    expect(buttons.map((item) => item.textContent)).toEqual([
      'Mère1.002',
      'Actuelle1.004',
      'Sœur1.003',
      'Fille1.005',
    ]);
    await userEvent.click(buttons[3]);
    expect(Element.prototype.scrollIntoView).toHaveBeenCalled();
    // Phone header lines are stacked, the second one capitalized by CSS.
    expect(
      within(cell('LAB-DEM-1.002')).getByText(
        'inactive depuis le 12 mars 2026',
      ),
    ).toBeTruthy();
  });
});
