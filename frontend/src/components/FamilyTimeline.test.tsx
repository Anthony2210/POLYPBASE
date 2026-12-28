import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { createTranslator } from '../i18n';
import type {
  LineageGraph,
  LineageGraphEdge,
  LineageGraphNode,
} from '../types';
import FamilyTimeline from './FamilyTimeline';

let isPhone = false;

beforeEach(() => {
  isPhone = false;
  Object.defineProperty(window, 'matchMedia', {
    configurable: true,
    value: (query: string) => ({
      matches: isPhone && query.includes('max-width: 759px'),
      media: query,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    }),
  });
});

afterEach(() => vi.restoreAllMocks());

const t = createTranslator('fr');

function node(
  id: number,
  overrides: Partial<LineageGraphNode> = {},
): LineageGraphNode {
  const records = overrides.records ?? [
    {
      id: id * 10,
      measured_on: '2026-01-05',
      polyp_count: 12,
      ephyrae_count: 0,
      polyp_count_estimated: null,
      ephyrae_count_estimated: null,
      is_initial: false,
    },
  ];
  return {
    id,
    global_code: `AFA-1.${String(id).padStart(3, '0')}`,
    local_code: '',
    status: 'inactive',
    species_name: 'Aurelia familia',
    thermal_zone_name: null,
    organization_name: 'Alpha',
    is_root: false,
    first_record_on: records[0]?.measured_on ?? null,
    last_record_on: records[records.length - 1]?.measured_on ?? null,
    deactivated_on: null,
    lifecycle_events: [],
    setpoint_thermal_zone_name: null,
    setpoint_temperature_c: null,
    ...overrides,
    records,
  };
}

function edge(
  source: number,
  target: number,
  extra: Partial<LineageGraphEdge> = {},
): LineageGraphEdge {
  return {
    id: source * 1000 + target,
    source,
    target,
    relationship_type: 'subculture',
    allocated_polyps: null,
    event: {
      id: target,
      event_date: '2026-02-02',
      reason: '',
      notes: '',
      user: null,
      user_identity: null,
    },
    ...extra,
  };
}

function renderFamily(
  graph: LineageGraph,
  onSelectBox = vi.fn<(id: number, code: string) => void>(),
) {
  render(
    <FamilyTimeline
      graph={graph}
      language="fr"
      t={t}
      onSelectBox={onSelectBox}
    />,
  );
  return onSelectBox;
}

function family(
  rootId: number,
  nodes: LineageGraphNode[],
  edges: LineageGraphEdge[],
) {
  return {
    root_box_id: rootId,
    nodes: nodes.map((item) => ({ ...item, is_root: item.id === rootId })),
    edges,
    truncated: false,
    max_nodes: 250,
  } satisfies LineageGraph;
}

const sisters = family(
  2,
  [
    node(1, {
      setpoint_temperature_c: '0.0',
      setpoint_thermal_zone_name: 'Froid',
    }),
    node(2, {
      status: 'active',
      records: [
        {
          id: 21,
          measured_on: '2026-02-02',
          polyp_count: 0,
          ephyrae_count: 0,
          polyp_count_estimated: null,
          ephyrae_count_estimated: null,
          is_initial: true,
        },
      ],
    }),
    node(3),
  ],
  [
    edge(1, 2, { allocated_polyps: 0 }),
    edge(1, 3, { relationship_type: 'historical_import', event: null }),
  ],
);

function rowButton(code: string) {
  return screen.getByRole('button', {
    name: new RegExp(`^${code.replace('.', '\\.')}`),
  });
}

describe('FamilyTimeline', () => {
  it('shows one selectable row per box with sisters and the open box selected', () => {
    renderFamily(sisters);

    expect(rowButton('AFA-1.001').getAttribute('aria-pressed')).toBe('false');
    expect(rowButton('AFA-1.002').getAttribute('aria-pressed')).toBe('true');
    expect(rowButton('AFA-1.003')).toBeTruthy();
    // A zero setpoint and a zero count are real values.
    expect(rowButton('AFA-1.001').getAttribute('aria-label')).toMatch(
      /Consigne 0,0 °C/,
    );
    expect(rowButton('AFA-1.002').getAttribute('aria-label')).toMatch(
      /Polypes 0/,
    );
    expect(screen.getByText('Lien retrouvé et confirmé')).toBeTruthy();
    // The open box is already open: no button to open it again.
    expect(
      screen.queryByRole('button', { name: 'Ouvrir la boîte' }),
    ).toBeNull();
  });

  it('selects a row with the keyboard and opens it only from the summary', async () => {
    const user = userEvent.setup();
    const onSelectBox = renderFamily(sisters);

    rowButton('AFA-1.001').focus();
    await user.keyboard('{Enter}');

    expect(rowButton('AFA-1.001').getAttribute('aria-pressed')).toBe('true');
    expect(onSelectBox).not.toHaveBeenCalled();
    const summary = screen
      .getByRole('heading', { name: 'AFA-1.001' })
      .closest('section') as HTMLElement;
    expect(within(summary).getByText('Froid, 0,0 °C')).toBeTruthy();
    expect(within(summary).getByText('AFA-1.002, AFA-1.003')).toBeTruthy();

    await user.click(
      within(summary).getByRole('button', { name: 'Ouvrir la boîte' }),
    );
    expect(onSelectBox).toHaveBeenCalledWith(1, 'AFA-1.001');
  });

  it('keeps a known zero allocation and shows nothing for an unknown one', () => {
    renderFamily(sisters);
    const table = screen.getByRole('table', { name: 'Données de la famille' });
    const cells = (code: string) =>
      within(
        within(table)
          .getByRole('rowheader', { name: new RegExp(code) })
          .closest('tr') as HTMLElement,
      ).getAllByRole('cell');

    expect(cells('AFA-1.002')[7].textContent).toBe('0');
    expect(cells('AFA-1.003')[7].textContent).toBe('');
  });

  it('shows a lifecycle break in the text history table', () => {
    const records = [
      {
        id: 11,
        measured_on: '2026-01-05',
        polyp_count: 12,
        ephyrae_count: 0,
        polyp_count_estimated: null,
        ephyrae_count_estimated: null,
        is_initial: false,
      },
      {
        id: 12,
        measured_on: '2026-01-12',
        polyp_count: 9,
        ephyrae_count: 0,
        polyp_count_estimated: null,
        ephyrae_count_estimated: null,
        is_initial: false,
      },
    ];
    const stopped = node(1, {
      records,
      lifecycle_events: [
        { kind: 'deactivation', occurred_at: '2026-01-08T10:00:00Z' },
        { kind: 'reactivation', occurred_at: '2026-01-10T10:00:00Z' },
      ],
    });
    renderFamily(family(1, [stopped, node(2)], [edge(1, 2)]));

    const table = screen.getByRole('table', { name: 'Données de la famille' });
    const row = within(table)
      .getByRole('rowheader', { name: /AFA-1\.001/ })
      .closest('tr') as HTMLElement;
    const history = within(row).getAllByRole('cell')[4];

    expect(history.textContent).toContain(
      '5 janv. 2026: 12 | 12 janv. 2026: 9',
    );
  });

  it('switches to the overlaid curves and keeps the selection', async () => {
    const user = userEvent.setup();
    renderFamily(sisters);

    await user.click(
      screen.getByRole('button', { name: 'Courbes superposées' }),
    );

    expect(
      screen
        .getByRole('button', { name: 'Courbes superposées' })
        .getAttribute('aria-pressed'),
    ).toBe('true');
    expect(
      screen
        .getByRole('button', { name: 'AFA-1.002' })
        .getAttribute('aria-pressed'),
    ).toBe('true');
    await user.click(screen.getByRole('button', { name: 'AFA-1.003' }));
    expect(screen.getByRole('heading', { name: 'AFA-1.003' })).toBeTruthy();
  });

  it('explains a box without family', () => {
    renderFamily(family(1, [node(1)], []));

    expect(screen.getByText('Mère inconnue')).toBeTruthy();
    expect(
      screen.getByText('Aucun repiquage enregistré pour cette boîte.'),
    ).toBeTruthy();
  });

  it('shows the nearest boxes of a large family first, then the rest', async () => {
    const user = userEvent.setup();
    const nodes = Array.from({ length: 16 }, (_, index) => node(index + 1));
    const edges = nodes.slice(1).map((item, index) => edge(index + 1, item.id));
    renderFamily({ ...family(1, nodes, edges), truncated: true });

    expect(
      screen.getByText(
        'La famille est très grande. Seuls les 250 premiers éléments sont affichés.',
      ),
    ).toBeTruthy();
    expect(
      screen
        .getAllByRole('listitem')
        .filter((item) => item.querySelector('button[aria-label]')),
    ).toHaveLength(12);
    expect(screen.queryByRole('button', { name: /^AFA-1\.016/ })).toBeNull();

    await user.click(
      screen.getByRole('button', { name: 'Afficher les 4 autres boîtes' }),
    );
    expect(rowButton('AFA-1.016')).toBeTruthy();
  });

  it('lists mother, sisters and daughters on a phone', async () => {
    isPhone = true;
    const user = userEvent.setup();
    const onSelectBox = renderFamily(
      family(
        2,
        [node(1), node(2), node(3), node(4)],
        [edge(1, 2), edge(1, 3), edge(2, 4)],
      ),
    );

    expect(screen.queryByRole('button', { name: 'Frise' })).toBeNull();
    const section = (title: string) =>
      screen
        .getByRole('heading', { name: title })
        .closest('section') as HTMLElement;
    expect(within(section('Mère')).getByText('AFA-1.001')).toBeTruthy();
    expect(within(section('Sœurs')).getByText('AFA-1.003')).toBeTruthy();
    await user.click(within(section('Filles')).getByRole('button'));
    expect(onSelectBox).toHaveBeenCalledWith(4, 'AFA-1.004');
  });

  it('says so on a phone when the mother and daughters are unknown', () => {
    isPhone = true;
    renderFamily(family(1, [node(1)], []));

    expect(screen.getByText('Mère inconnue')).toBeTruthy();
    expect(
      screen.getByText('Aucun repiquage enregistré pour cette boîte.'),
    ).toBeTruthy();
    expect(screen.queryByRole('heading', { name: 'Sœurs' })).toBeNull();
  });
});
