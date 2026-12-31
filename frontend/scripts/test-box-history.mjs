import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import vm from 'node:vm';
import ts from 'typescript';
import * as scales from 'd3-scale';
import * as shapes from 'd3-shape';
import { resourceClient } from './resource-test-harness.mjs';
import { loadI18n } from './i18n-runtime-test-helper.mjs';

const read = (path) =>
  readFileSync(new URL(`../src/${path}`, import.meta.url), 'utf8');
function load(path, imports = {}, globals = {}) {
  const exports = {};
  const code = ts.transpileModule(read(path), {
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2022,
      jsx: ts.JsxEmit.ReactJSX,
    },
  }).outputText;
  vm.runInNewContext(code, {
    exports,
    Date,
    AbortController,
    ...globals,
    require(name) {
      assert.ok(name in imports, `Unexpected import ${name}`);
      return imports[name];
    },
  });
  return exports;
}
const history = load('utils/boxHistory.ts');
const details = load('utils/boxDetailsHistory.ts', {
  './boxHistory': history,
  './userIdentity': load('utils/userIdentity.ts'),
});
const { fr, en } = loadI18n().translations;
const t = (key) => en[key];
const origin = { id: 1, name: 'Origin' },
  destination = { id: 2, name: 'Destination' };
const event = (id, kind, at, evidence = {}, extra = {}) => ({
  id,
  kind,
  occurred_at: at,
  temporal_precision: at ? 'exact' : 'unresolved',
  iso_year: null,
  iso_week: null,
  from_thermal_zone: origin,
  to_thermal_zone: destination,
  actor: null,
  provenance: 'box_movement',
  evidence,
  reconciliation_status: 'recorded',
  recorded_movement_id: null,
  can_correct: false,
  notes: '',
  ...extra,
});
const location = {
  id: 4,
  starts_at: '2026-07-06T08:00:00Z',
  ends_at: '2026-07-06T09:00:00Z',
  thermal_zone: destination,
  end_date_unknown: false,
};
const movements = [
  event(
    'movement:1',
    'ordinary',
    location.starts_at,
    { period_pairing_reliable: true },
    { recorded_movement_id: 1 },
  ),
  event(
    'movement:2',
    'ordinary',
    location.ends_at,
    { period_pairing_reliable: true },
    { recorded_movement_id: 2 },
  ),
];
const boundaries = ['start', 'end'].map((boundary, index) =>
  event(
    `location:4:${boundary}`,
    'location_evidence',
    index ? location.ends_at : location.starts_at,
    {
      location_id: 4,
      boundary,
      period_pairing_reliable: true,
      paired_movement_id: index + 1,
    },
  ),
);
const evidence = [...movements, ...boundaries];
const project = (events = evidence, locations = [location], dates = []) =>
  history.projectBoxHistory(events, locations, dates, t);

function inactiveGap(start = location.starts_at, end = location.ends_at) {
  const interval = {
    deactivation_event_id: 'lifecycle:1',
    reactivation_event_id: 'lifecycle:2',
    previous_location_id: 3,
    next_location_id: 4,
    reactivation_movement_id: 2,
    starts_at: start,
    ends_at: end,
    duration_seconds: (Date.parse(end) - Date.parse(start)) / 1000,
    measurement_overlap_possible: false,
    masking_eligible: true,
  };
  const proof = {
    inactive_pairing_reliable: true,
    inactive_interval: interval,
  };
  const events = [
    event('lifecycle:1', 'deactivation', start, proof, {
      provenance: 'lifecycle_audit',
    }),
    event(
      'lifecycle:2',
      'reactivation',
      end,
      { ...proof, lifecycle_pairing_reliable: true, paired_movement_id: 2 },
      { provenance: 'lifecycle_audit' },
    ),
    event('movement:2', 'reactivation', end, {}, { recorded_movement_id: 2 }),
  ];
  const locations = [
    { ...location, id: 3, starts_at: '2025-01-01T00:00:00Z', ends_at: start },
    { ...location, starts_at: end, ends_at: null },
  ];
  return { events, locations, interval };
}
const gap = inactiveGap();
const gapProject = (
  events = gap.events,
  locations = gap.locations,
  dates = [],
) => project(events, locations, dates);

test('an exact unclassified BoxMovement survives unresolved periods without changing source data', () => {
  const recorded = event(
    'movement:105',
    'unclassified',
    '2026-10-05T15:36:00+02:00',
    { period_pairing_reliable: false, recorded_via_polypbase: true },
    {
      recorded_movement_id: 105,
      can_correct: true,
      notes: 'Original note',
      actor: { first_name: 'History', last_name: 'Recorder' },
    },
  );
  const before = JSON.stringify(recorded);
  const events = project(
    [recorded, { ...recorded, id: 'duplicate:105' }],
    [],
  ).events;
  assert.equal(events.length, 1);
  assert.equal(events[0].kind, 'movement');
  assert.equal(events[0].instant, recorded.occurred_at);
  assert.equal(events[0].title, en.movementKindOrdinary);
  assert.equal(events[0].detail, 'Origin → Destination');
  assert.equal(
    events[0].temperatureStep,
    undefined,
    'no inferred temperature correspondence',
  );
  assert.equal(
    history.historyKindLabel(recorded, t),
    'Carried out via POLYPBASE',
  );
  assert.equal(
    history.historyKindLabel({ ...recorded, evidence: {} }, t),
    en.movementKindUnclassified,
  );
  assert.equal(
    history.historyKindLabel({ ...recorded, provenance: 'other' }, t),
    en.movementKindUnclassified,
  );
  assert.equal(
    project(
      [{ ...recorded, occurred_at: null, temporal_precision: 'unresolved' }],
      [],
    ).events.length,
    0,
  );
  assert.equal(
    project([{ ...recorded, provenance: 'other' }], []).events.length,
    0,
  );
  assert.equal(JSON.stringify(recorded), before);
});

test('short active stays and ordinary move markers are never masked', () => {
  const before = JSON.stringify(evidence);
  assert.equal(project().locations.length, 1);
  assert.equal(project().events.length, 2);
  assert.equal(project().maskedLocationIds.size, 0);
  assert.equal(JSON.stringify(evidence), before);
});

test('even reciprocal short-gap masking evidence retains real lifecycle markers and location periods', () => {
  const before = JSON.stringify(gap);
  assert.deepEqual(
    Array.from(gapProject().events, (row) => row.kind),
    ['deactivation', 'reactivation'],
  );
  assert.deepEqual(
    Array.from(gapProject().events, (row) => row.instant),
    [gap.events[0].occurred_at, gap.events[2].occurred_at],
  );
  assert.equal(gapProject().locations.length, 2);
  assert.equal(gapProject().maskedLocationIds.size, 0);
  assert.equal(JSON.stringify(gap), before);
  assert.equal(gapProject([...gap.events].reverse()).events.length, 2);
  for (const changed of [
    gap.events.filter((row) => row.id !== 'lifecycle:2'),
    gap.events.map((row) =>
      row.id !== 'lifecycle:2'
        ? row
        : { ...row, reconciliation_status: 'unresolved' },
    ),
    gap.events.map((row) =>
      row.id !== 'lifecycle:2'
        ? row
        : { ...row, temporal_precision: 'unresolved' },
    ),
    gap.events.map((row) => ({
      ...row,
      evidence: { ...row.evidence, inactive_pairing_reliable: false },
    })),

    gap.events.map((row) =>
      row.id !== 'lifecycle:2'
        ? row
        : {
            ...row,
            evidence: {
              ...row.evidence,
              inactive_interval: { ...gap.interval, previous_location_id: 999 },
            },
          },
    ),
    ...gap.events.map((row) => [...gap.events, row]),
  ])
    assert.ok(gapProject(changed).events.length > 0);
  for (const patch of [
    { masking_eligible: false },
    { measurement_overlap_possible: true },
    { measurement_overlap_possible: undefined },
    { duration_seconds: 10 },
    { starts_at: '2026-07-06' },
  ]) {
    const changed = gap.events.map((row) => ({
      ...row,
      evidence: {
        ...row.evidence,
        inactive_interval: { ...gap.interval, ...patch },
      },
    }));
    assert.ok(gapProject(changed).events.length > 0);
  }
  assert.ok(
    gapProject(
      gap.events,
      gap.locations.map((row) => ({ ...row, end_date_unknown: true })),
    ).events.length > 0,
  );
});

test('boundary and uncertain records including zero/zero never affect lifecycle marker visibility', () => {
  for (const date of [
    '2026-07-06',
    '2026-07-06T08:30:00Z',
    location.starts_at,
    location.ends_at,
    'invalid',
  ]) {
    const record = { measured_on: date, polyp_count: 0, ephyrae_count: 0 };
    assert.equal(
      gapProject(gap.events, gap.locations, [record.measured_on]).events.length,
      2,
    );
    assert.equal(record.polyp_count, 0);
    assert.equal(record.ephyrae_count, 0);
  }
  assert.equal(
    gapProject(gap.events, gap.locations, ['2026-07-07']).events.length,
    2,
  );
  // A legacy-unverified record can cover the whole week, even outside its displayed day.
  const legacy = gap.events.map((row) => ({
    ...row,
    evidence: {
      ...row.evidence,
      inactive_interval: {
        ...gap.interval,
        measurement_overlap_possible: true,
        masking_eligible: false,
      },
    },
  }));
  assert.equal(
    gapProject(legacy, gap.locations, ['2026-07-05']).events.length,
    2,
  );
});

test('lifecycle markers survive one-second, zero-length, 24h and DST gaps in the same zone', () => {
  for (const [start, end] of [
    ['2026-07-06T08:00:00Z', '2026-07-06T08:00:01Z'],
    ['2026-07-06T08:00:00Z', '2026-07-07T08:00:00Z'],
    ['2026-07-06T08:00:00Z', '2026-07-07T07:59:59Z'],
    ['2026-03-28T12:00:00+01:00', '2026-03-29T12:00:00+02:00'],
    ['2026-10-24T12:00:00+02:00', '2026-10-25T12:00:00+01:00'],
    ['2026-07-06T08:00:00Z', '2026-07-06T08:00:00Z'],
  ]) {
    const fixture = inactiveGap(start, end);
    const projected = gapProject(fixture.events, fixture.locations);
    assert.equal(projected.events.length, 2);
    assert.deepEqual(
      Array.from(projected.events, (row) => row.instant),
      [start, end],
    );
    assert.equal(projected.locations[0].endsAt, start);
    assert.equal(projected.locations[1].startsAt, end);
  }
});

test('lifecycle titles and location labels take precedence over provenance without inventing a transfer', () => {
  for (const [catalog, exit, entry, reactivation] of [
    [fr, 'Sortie de Origin', 'Entrée en Destination', 'Réactivation'],
    [en, 'Exit from Origin', 'Entry into Destination', 'Reactivation'],
  ]) {
    const translate = (key) => catalog[key];
    const stopped = event('stop', 'deactivation', location.starts_at, {
      recorded_via_polypbase: true,
    });
    const resumed = event('resume', 'reactivation', location.ends_at, {
      recorded_via_polypbase: true,
    });
    assert.equal(
      history.historyKindLabel(stopped, translate),
      catalog.historyDeactivation,
    );
    assert.equal(history.historyKindLabel(resumed, translate), reactivation);
    assert.equal(history.historyLocationLabel(stopped, translate), exit);
    assert.equal(history.historyLocationLabel(resumed, translate), entry);
    assert.equal(
      history.historyLocationLabel(
        { ...stopped, from_thermal_zone: null },
        translate,
      ),
      '',
    );
    assert.equal(
      history.historyLocationLabel(
        { ...resumed, to_thermal_zone: null },
        translate,
      ),
      '',
    );
    assert.equal(
      history.historyLocationLabel(
        event('move', 'ordinary', location.starts_at),
        translate,
      ),
      'Origin → Destination',
    );
    const markers = history.projectBoxHistory(
      [stopped, resumed],
      [],
      [],
      translate,
    ).events;
    assert.deepEqual(
      Array.from(markers, (row) => row.detail),
      [exit, entry],
    );
    assert.deepEqual(
      Array.from(markers, (row) => row.title),
      [catalog.historyDeactivation, reactivation],
    );
  }
});

test('week reconstructions remain intervals across ISO year rollover, with no fake instant', () => {
  const historical = event(
    'historical:1',
    'historical_reconstruction',
    null,
    {},
    {
      temporal_precision: 'iso_week',
      iso_year: 2026,
      iso_week: 1,
      reconciliation_status: 'accepted',
      can_correct: false,
    },
  );
  const plotted = project([historical]).events[0];
  assert.equal(plotted.date, '2026-01-01');
  assert.equal(plotted.intervalStart, '2025-12-29');
  assert.equal(plotted.title, 'Movement');
  assert.equal(historical.occurred_at, null);
  assert.equal(plotted.intervalEnd, '2026-01-04');
  assert.equal(plotted.instant, undefined);
  assert.equal(plotted.temporalLabel, 'Week 1 of 2026');
  assert.equal(
    history.historyWeekLabel(historical, (key) => fr[key]),
    'Semaine 1 de 2026',
  );
});

test('reconstruction notes use real ISO week bounds in both locales, including month and year changes', () => {
  for (const [year, week, frRange, enRange] of [
    [2026, 38, '14 au 20 septembre 2026', '14 to 20 September 2026'],
    [
      2026,
      40,
      '28 septembre au 4 octobre 2026',
      '28 September to 4 October 2026',
    ],
    [
      2026,
      1,
      '29 décembre 2025 au 4 janvier 2026',
      '29 December 2025 to 4 January 2026',
    ],
  ]) {
    const source = event(
      'historical',
      'historical_reconstruction',
      null,
      {},
      {
        temporal_precision: 'iso_week',
        reconciliation_status: 'accepted',
        iso_year: year,
        iso_week: week,
      },
    );
    for (const [language, catalog, range] of [
      ['fr', fr, frRange],
      ['en', en, enRange],
    ]) {
      assert.equal(
        history.historyReconstructionNote(
          source,
          language,
          (key) => catalog[key],
        ),
        `${catalog.historyAcceptedReconstruction} ${range}.`,
      );
    }
    assert.equal(source.occurred_at, null);
  }
});

test('invalid ISO weeks and stored or proposed weeks never establish a historical chart date', () => {
  for (const patch of [
    { iso_year: null },
    { iso_week: null },
    { iso_week: 0 },
    { iso_week: 54 },
    { iso_week: 1.5 },
    { iso_year: 2025, iso_week: 53 },
    { reconciliation_status: 'blocked' },
    { reconciliation_status: 'unresolved' },
    { temporal_precision: 'unresolved' },
  ]) {
    const source = event(
      'historical',
      'historical_reconstruction',
      null,
      {
        stored_iso_year: 2026,
        stored_iso_week: 1,
        proposed_iso_year: 2026,
        proposed_iso_week: 1,
      },
      {
        temporal_precision: 'iso_week',
        reconciliation_status: 'accepted',
        iso_year: 2026,
        iso_week: 1,
        ...patch,
      },
    );
    assert.equal(project([source]).events.length, 0);
    assert.equal(
      history.historyReconstructionNote(source, 'en', t),
      en.historyReconstructionUnresolved,
    );
  }
});

test('unresolved persisted reconstructions never become accepted chart intervals', () => {
  const unresolved = event(
    'historical:1',
    'historical_reconstruction',
    null,
    { accepted_at: '2026-01-01' },
    {
      temporal_precision: 'iso_week',
      iso_year: 2026,
      iso_week: 1,
      reconciliation_status: 'unresolved',
    },
  );
  assert.equal(project([unresolved]).events.length, 0);
  assert.equal(
    project([{ ...unresolved, temporal_precision: 'unresolved' }]).events
      .length,
    0,
  );
});

test('history groups interleave weeks and exact events chronologically without assigning week instants', () => {
  const weekly = (id, week) =>
    event(
      id,
      'historical_reconstruction',
      null,
      {},
      {
        temporal_precision: 'iso_week',
        iso_year: 2026,
        iso_week: week,
        reconciliation_status: 'accepted',
      },
    );
  const rows = [
    event('old', 'ordinary', '2025-12-25T10:00:00Z'),
    weekly('week2', 2),
    event('new', 'ordinary', '2026-01-12T10:00:00Z'),
    weekly('week1', 1),
    event('week2-exact', 'ordinary', '2026-01-06T10:00:00Z'),
    event('unknown', 'location_evidence', null),
  ];
  const before = JSON.stringify(rows);
  const result = history.historyTimelineEntries(rows, [], []);
  assert.deepEqual(
    Array.from(result, (row) => row.id),
    ['new', 'week2', 'week2-exact', 'week1', 'old'],
  );
  assert.equal(result[1].occurred_at, null);
  assert.equal(JSON.stringify(rows), before);
  assert.deepEqual(
    Array.from(
      history.historyTimelineEntries([...rows].reverse(), [], []),
      (row) => row.id,
    ),
    Array.from(result, (row) => row.id),
  );
});

const candidate = (id, status, extra = {}) => ({
  id,
  box_id: 7,
  iso_year: 2026,
  iso_week: 1,
  from_thermal_zone_id: 1,
  to_thermal_zone_id: 2,
  reconciliation_status: status,
  classification: status === 'review_required' ? 'eligible' : status,
  blockers: status === 'blocked' ? ['measurement_week_inconsistent'] : [],
  evidence: {
    attributed_week_start: '2025-12-29',
    destination_week_start: '2026-01-05',
  },
  ...extra,
});

const diagnosticEvent = (item, provenance = 'transition_candidate') =>
  event(
    `${provenance}:${item.id}`,
    'location_evidence',
    null,
    {
      ...item.evidence,
      blockers: item.blockers,
      classification: item.classification,
      proposed_iso_year: item.iso_year ?? null,
      proposed_iso_week: item.iso_week ?? null,
    },
    { provenance, reconciliation_status: item.reconciliation_status },
  );

test('pending transition helpers require explicit provenance without making standalone timeline rows', () => {
  const pending = candidate('pending', 'blocked', {
    evidence: {
      origin_location_id: 3,
      destination_location_id: 4,
      represented_movement_ids: [],
    },
  });
  const rows = history.historyTimelineEntries(
    [],
    [pending],
    [location, { ...location, thermal_zone: origin }],
  );
  assert.equal(rows.length, 0);
  const diagnostic = diagnosticEvent(pending);
  assert.equal(history.isUnconfirmedHistoryTransition(diagnostic), true);
  assert.equal(diagnostic.temporal_precision, 'unresolved');
  assert.equal(diagnostic.occurred_at, null);
  assert.equal(diagnostic.iso_week, null);
  assert.equal(project([diagnostic]).events.length, 0);
  const assessment = { ...diagnostic, provenance: 'transition_assessment' };
  assert.equal(history.isUnconfirmedHistoryTransition(assessment), true);
  for (const patch of [
    { provenance: 'box_location' },
    { kind: 'qualification', provenance: 'box_movement' },
    { evidence: {} },
    { evidence: { represented_movement_ids: [1] } },
    { evidence: { ...assessment.evidence, mismatched_movement_ids: [9] } },
    {
      evidence: {
        ...assessment.evidence,
        classification: 'initial_assignment',
      },
      provenance: 'transition_assessment',
    },
    {
      evidence: { represented_movement_ids: [] },
      provenance: 'transition_assessment',
    },
  ])
    assert.equal(
      history.isUnconfirmedHistoryTransition({ ...assessment, ...patch }),
      false,
    );
});

const originPeriod = {
  ...location,
  id: 3,
  starts_at: '2025-12-29T00:00:00+01:00',
  thermal_zone: origin,
};
const provenRecord = {
  origin_location_id: 3,
  destination_location_id: 4,
  represented_movement_ids: [],
  attributed_week_start: '2025-12-29',
  destination_week_start: '2026-01-05',
  measurement_weeks: ['2025-12-29', '2026-01-05'],
  measurement_ids: [0, 1],
};
const potentialRow = (evidence = provenRecord, blockers = []) =>
  diagnosticEvent(candidate('potential', 'blocked', { evidence, blockers }));
const originWeek = (row, periods = [originPeriod, location]) => {
  const week = history.potentialTransitionOriginWeek(row, periods);
  return week && { ...week };
};

test('the origin record week is cited only when the record itself is proven', () => {
  assert.deepEqual(originWeek(potentialRow()), { year: 2026, week: 1 });
  assert.equal(
    history.potentialTransitionNote(
      potentialRow(),
      [originPeriod, location],
      t,
    ),
    en.historyPotentialAfterRecord
      .replace('{week}', '1')
      .replace('{year}', '2026'),
  );
  // The destination record may be missing without weakening the origin record.
  assert.deepEqual(
    originWeek(
      potentialRow(
        {
          ...provenRecord,
          measurement_weeks: ['2025-12-29'],
          measurement_ids: [0],
        },
        ['adjacent_measurement_evidence_missing'],
      ),
    ),
    { year: 2026, week: 1 },
  );
  // A mid-week boundary is still after the origin record once the origin period covers its week.
  assert.deepEqual(
    originWeek(
      potentialRow(provenRecord, ['whole_week_period_evidence_required']),
    ),
    { year: 2026, week: 1 },
  );
});

test('unproven origin records fall back to a sentence without chronological order', () => {
  const unproven = [
    // The backend sets attributed_week_start even when the origin record is absent.
    potentialRow(
      {
        ...provenRecord,
        measurement_weeks: ['2026-01-05'],
        measurement_ids: [1],
      },
      ['adjacent_measurement_evidence_missing'],
    ),
    potentialRow(
      { ...provenRecord, measurement_weeks: [], measurement_ids: [] },
      ['adjacent_measurement_evidence_missing'],
    ),
    potentialRow({ ...provenRecord, attributed_week_start: undefined }),
    potentialRow({ ...provenRecord, attributed_week_start: '2026-01-05' }),
    ...[
      'measurement_week_inconsistent',
      'measurement_environment_attribution_unresolved',
      'period_continuity_unresolved',
      'multiple_period_transitions_in_week',
      'future_period_boundary',
      'invalid_or_foreign_period',
      'new_backend_reason',
    ].map((reason) => potentialRow(provenRecord, [reason])),
  ];
  for (const row of unproven) {
    assert.equal(originWeek(row), null);
    assert.equal(
      history.potentialTransitionNote(row, [originPeriod, location], t),
      en.historyPotentialUnordered,
    );
  }
  assert.equal(originWeek(potentialRow(), [location]), null);
  // The origin period must already cover the whole record week.
  assert.equal(
    originWeek(potentialRow(), [
      { ...originPeriod, starts_at: '2025-12-31T00:00:00+01:00' },
      location,
    ]),
    null,
  );
  assert.equal(
    originWeek(potentialRow(), [
      { ...originPeriod, starts_at: '2025-12-29T00:00:01+01:00' },
      location,
    ]),
    null,
  );
  assert.equal(
    originWeek({
      ...potentialRow(),
      evidence: { ...potentialRow().evidence, proposed_iso_week: 54 },
    }),
    null,
  );
});

test('a persisted movement or receipt absorbs its diagnostic instead of showing a second movement', () => {
  const recorded = event(
    'movement:7',
    'ordinary',
    '2026-01-05T00:00:00+01:00',
    {},
    { recorded_movement_id: 7 },
  );
  const blocked = candidate('represented', 'blocked', {
    evidence: { ...provenRecord, represented_movement_ids: [7] },
  });
  const missing = candidate('assessment', 'blocked', {
    classification: 'ambiguous',
    iso_week: 2,
    evidence: {
      ...provenRecord,
      represented_movement_ids: [7],
      measurement_weeks: [],
    },
  });
  const before = JSON.stringify([recorded, blocked, missing]);
  const rows = history.historyTimelineEntries(
    [recorded],
    [blocked],
    [originPeriod, location],
    [missing],
  );
  assert.equal(rows.length, 1);
  assert.equal(rows[0].id, recorded.id);
  assert.equal(rows[0].recorded_movement_id, 7);
  assert.deepEqual(
    [...rows[0].evidence.reconciliation_diagnostics].map((row) => row.id),
    ['transition_candidate:represented', 'transition_assessment:assessment'],
  );
  assert.deepEqual(
    [...rows[0].evidence.reconciliation_diagnostics[0].evidence.blockers],
    ['measurement_week_inconsistent'],
  );
  assert.equal(JSON.stringify([recorded, blocked, missing]), before);

  const receipt = event(
    'historical:1',
    'historical_reconstruction',
    null,
    { origin_location_id: 3, destination_location_id: 4 },
    { reconciliation_status: 'unresolved' },
  );
  const receiptRows = history.historyTimelineEntries(
    [receipt],
    [candidate('changed', 'blocked', { evidence: provenRecord })],
    [originPeriod, location],
  );
  assert.equal(receiptRows.length, 1);
  assert.equal(receiptRows[0].id, receipt.id);
  assert.equal(receiptRows[0].evidence.reconciliation_diagnostics.length, 1);

  // Without a persisted target, diagnostics must not invent timeline rows.
  const orphan = history.historyTimelineEntries(
    [],
    [blocked],
    [originPeriod, location],
    [missing],
  );
  assert.equal(orphan.length, 0);
});

const sourceObservation = (year, week, start) => ({
  reading_id: week,
  biological_measurement_id: week,
  iso_year: year,
  iso_week: week,
  week_start: start,
  environment_temperature_c: '15',
  association_status: 'confirmed',
  sources: [],
});
const sourceTransition = (status, extra = {}) => ({
  id: `historical-transition:${status}`,
  box_id: 7,
  status,
  from_environment_c: '15',
  to_environment_c: '10',
  from_thermal_zone: origin,
  to_thermal_zone: destination,
  origin_observation: sourceObservation(2026, 7, '2026-02-09'),
  destination_observation: sourceObservation(2026, 8, '2026-02-16'),
  representation: null,
  blockers: [],
  planner_candidate_ids: [],
  adds_location_history: true,
  ...extra,
});

test('an established source transition replaces its exact planner candidate and keeps it in provenance', () => {
  const planned = candidate('linked', 'blocked', { evidence: provenRecord });
  const unrelated = candidate('unrelated', 'blocked', {
    evidence: { ...provenRecord, origin_location_id: 99 },
  });
  const transition = sourceTransition('established', {
    planner_candidate_ids: ['linked'],
    representation: { kind: 'location_periods' },
  });
  const rows = history.historyTimelineEntries(
    [],
    [planned, unrelated],
    [originPeriod, location],
    [],
    [transition],
  );
  assert.deepEqual(
    [...rows].map((row) => row.id),
    ['historical-transition:established'],
  );
  const row = [...rows].find((item) => item.kind === 'historical_transition');
  assert.equal(row.occurred_at, null);
  assert.equal(row.temporal_precision, 'observation_interval');
  assert.deepEqual(
    [...row.evidence.reconciliation_diagnostics].map((item) => item.id),
    ['transition_candidate:linked'],
  );
  assert.equal(
    project(rows, []).events.length,
    0,
    'no exact chart marker is derived from an observation interval',
  );
});

test('an already represented source transition attaches to its target or emits no row when missing', () => {
  const recorded = event(
    'movement:7',
    'ordinary',
    '2026-02-17T09:00:00+01:00',
    {},
    { recorded_movement_id: 7 },
  );
  const transition = sourceTransition('already_represented', {
    representation: { kind: 'box_movement', event_id: 'movement:7' },
    adds_location_history: false,
  });
  const rows = history.historyTimelineEntries(
    [recorded],
    [],
    [],
    [],
    [transition],
  );
  assert.equal(rows.length, 1);
  assert.equal(rows[0].occurred_at, recorded.occurred_at);
  assert.equal(rows[0].evidence.historical_source_transitions.length, 1);
  assert.equal(
    history.historyTimelineEntries([], [], [], [], [transition]).length,
    0,
  );
});

test('each displayed temperature change adds one reconstructed row unless a recorded movement covers it', () => {
  const shown = [
    sourceTransition('established'),
    sourceTransition('environment_only', {
      from_thermal_zone: null,
      to_thermal_zone: null,
    }),
    sourceTransition('review', { blockers: ['source_not_validated'] }),
    sourceTransition('review', { blockers: ['location_period_conflict'] }),
  ];
  const hidden = [
    sourceTransition('review', {
      representation: { kind: 'box_movement', event_id: 'movement:9' },
      blockers: ['source_not_validated'],
    }),
    ...[
      'observation_environment_from_other_box',
      'source_box_identity_mismatch',
      'source_box_identity_unavailable',
      'observation_week_inconsistent',
      'observations_conflict_in_week',
    ].map((reason) => sourceTransition('review', { blockers: [reason] })),
    sourceTransition('review', { blockers: ['conflicting_recorded_movement'] }),
    sourceTransition('review', { blockers: ['multiple_recorded_candidates'] }),
    sourceTransition('review', {
      from_thermal_zone: null,
      to_thermal_zone: null,
      blockers: [
        'location_mapping_unavailable',
        'recorded_location_data_not_comparable',
      ],
    }),
    sourceTransition('review', {
      from_thermal_zone: null,
      to_thermal_zone: null,
      blockers: [
        'location_mapping_ambiguous',
        'source_not_validated',
        'recorded_location_data_not_comparable',
      ],
    }),
    sourceTransition('review', {
      blockers: ['observation_measurement_not_canonical'],
    }),
    sourceTransition('review', {
      origin_observation: {
        ...sourceObservation(2026, 7, '2026-02-09'),
        association_status: 'pending_review',
      },
    }),
    sourceTransition('already_represented', {
      representation: { kind: 'box_movement', event_id: 'missing' },
    }),
    sourceTransition('already_represented'),
  ];
  const before = JSON.stringify([shown, hidden]);
  for (const transition of shown)
    assert.equal(
      history.historyTimelineEntries([], [], [], [], [transition]).length,
      1,
      JSON.stringify(transition),
    );
  for (const transition of hidden)
    assert.equal(
      history.historyTimelineEntries([], [], [], [], [transition]).length,
      0,
      JSON.stringify(transition),
    );
  assert.deepEqual(
    [...history.reconstructedHistoricalMovements([...shown, ...hidden])].map(
      (item) => shown.indexOf(item),
    ),
    [0, 1, 2, 3],
  );
  assert.equal(JSON.stringify([shown, hidden]), before);
});

test('the Overview and box page draw the same reconstructed movement markers', () => {
  // December 7, 2026: marker parity between both charts, from one shared mapper.
  const transitions = [
    sourceTransition('established'),
    sourceTransition('review', {
      blockers: ['observation_measurement_not_canonical'],
    }),
  ];
  const boxPage = history.projectBoxHistory([], [], [], t, transitions).events;
  const overview = history.applyHistoricalTransitions(
    history.projectRecordedMovements([], t),
    transitions,
    t,
  );
  assert.equal(boxPage.length, 1);
  assert.deepEqual(
    JSON.parse(JSON.stringify(overview)),
    JSON.parse(JSON.stringify(boxPage)),
  );
});

test('the Overview draws the box page deactivation marker from the same projection', () => {
  const stopped = {
    id: 'lifecycle:1',
    kind: 'deactivation',
    temporal_precision: 'exact',
    occurred_at: '2026-02-20T08:00:00Z',
    iso_year: 2026,
    iso_week: 8,
    from_thermal_zone: { id: 1, name: 'Origin' },
    to_thermal_zone: null,
    actor: null,
    provenance: 'lifecycle_audit',
    evidence: {},
    reconciliation_status: 'recorded',
    recorded_movement_id: null,
    can_correct: false,
    notes: '',
  };
  const boxPage = history.projectBoxHistory([stopped], [], [], t).events;
  const overview = history.applyHistoricalTransitions(
    [
      ...history.projectRecordedMovements([], t),
      ...history.projectBoxHistory([stopped], [], [], t).events,
    ],
    [],
    t,
  );
  assert.equal(boxPage.length, 1);
  assert.equal(boxPage[0].kind, 'deactivation');
  assert.deepEqual(
    JSON.parse(JSON.stringify(overview)),
    JSON.parse(JSON.stringify(boxPage)),
  );
});

test('the chart marks each reconstructed movement between its weeks and steps the temperature there', () => {
  const transition = sourceTransition('established');
  const { events } = history.projectBoxHistory([], [], [], t, [transition]);
  assert.equal(events.length, 1);
  const [marker] = events;
  assert.equal(marker.kind, 'historical_movement');
  assert.equal(marker.title, en.movementEvent);
  // After the origin week (9-15 Feb) and before the destination week starts: never inside a temperature week.
  assert.equal(marker.date, '2026-02-16');
  assert.equal(marker.instant, undefined);
  assert.deepEqual(
    { ...marker.temperatureStep },
    { fromReadingId: 7, toReadingId: 8 },
  );
  assert.equal(marker.detail, 'Origin → Destination');
  assert.equal(
    marker.temporalLabel,
    'Carried out between the records from weeks 7 and 8 of 2026.',
  );
  // A gap between observations puts the marker in the middle of the unobserved weeks.
  const gap = sourceTransition('established', {
    destination_observation: sourceObservation(2026, 11, '2026-03-09'),
  });
  assert.equal(
    history.projectBoxHistory([], [], [], t, [gap]).events[0].date,
    '2026-02-26',
  );
  // Unresolved locations keep the temperature categories as the route.
  const categories = sourceTransition('environment_only', {
    from_thermal_zone: null,
    to_thermal_zone: null,
  });
  assert.equal(
    history.projectBoxHistory([], [], [], t, [categories]).events[0].detail,
    '15 °C → 10 °C',
  );
  for (const hidden of [
    sourceTransition('review', { blockers: ['conflicting_recorded_movement'] }),
    sourceTransition('already_represented'),
  ])
    assert.equal(
      history.projectBoxHistory([], [], [], t, [hidden]).events.length,
      0,
    );
});

test('a recorded movement representing a temperature change carries its step without a second marker', () => {
  const recorded = event(
    'movement:7',
    'ordinary',
    '2026-02-17T09:00:00+01:00',
    {},
    { recorded_movement_id: 7 },
  );
  const transition = sourceTransition('already_represented', {
    representation: { kind: 'box_movement', event_id: 'movement:7' },
  });
  const before = JSON.stringify([recorded, transition]);
  const { events } = history.projectBoxHistory([recorded], [], [], t, [
    transition,
  ]);
  assert.deepEqual(
    [...events].map((item) => `${item.id}|${item.kind}`),
    ['movement:7|movement'],
  );
  assert.equal(events[0].instant, recorded.occurred_at);
  assert.deepEqual(
    { ...events[0].temperatureStep },
    { fromReadingId: 7, toReadingId: 8 },
  );
  assert.equal(JSON.stringify([recorded, transition]), before);
});

test('explicit recorded representations retain safe steps during source validation review', () => {
  const recorded = event(
    'movement:7',
    'ordinary',
    '2026-02-20T09:00:00+01:00',
    {},
    { recorded_movement_id: 7 },
  );
  for (const status of ['already_represented', 'review']) {
    for (const blockers of [[], ['source_not_validated']]) {
      const transition = sourceTransition(status, {
        blockers,
        representation: { kind: 'box_movement', event_id: recorded.id },
      });
      const input = freezeEvidence([recorded, transition]);
      const before = JSON.stringify(input);
      const markers = history.projectBoxHistory([recorded], [], [], t, [
        transition,
      ]).events;
      assert.equal(markers.length, 1, 'no second movement is reconstructed');
      assert.equal(markers[0].id, recorded.id);
      assert.equal(markers[0].instant, recorded.occurred_at);
      assert.deepEqual(
        { ...markers[0].temperatureStep },
        { fromReadingId: 7, toReadingId: 8 },
      );
      assert.equal(JSON.stringify(input), before);
    }
  }
});

test('represented steps reject unsafe observations, ambiguous claims and inferred owners without hiding the event', () => {
  const recorded = event(
    'movement:7',
    'ordinary',
    '2026-02-20T09:00:00+01:00',
    {},
    { recorded_movement_id: 7 },
  );
  const base = sourceTransition('review', {
    representation: { kind: 'box_movement', event_id: recorded.id },
  });
  const unsafe = [
    ...[
      'observation_environment_from_other_box',
      'source_box_identity_mismatch',
      'source_box_identity_unavailable',
      'observation_week_inconsistent',
      'observations_conflict_in_week',
      'observation_measurement_not_canonical',
      'observation_association_not_confirmed',
      'observation_temperature_invalid',
      'observation_source_value_conflict',
      'conflicting_recorded_movement',
      'multiple_recorded_candidates',
      'recorded_location_data_not_comparable',
      'location_mapping_ambiguous',
      'new_backend_blocker',
    ].map((reason) => ({
      ...base,
      blockers: ['source_not_validated', reason],
    })),
    ...['origin_observation', 'destination_observation'].flatMap((side) => [
      { ...base, [side]: null },
      ...[
        { association_status: 'pending_review' },
        { reading_id: 0 },
        { biological_measurement_id: null },
        { week_start: '2026-02-10' },
        { iso_week: 54 },
        { environment_temperature_c: '' },
      ].map((patch) => ({ ...base, [side]: { ...base[side], ...patch } })),
    ]),
    { ...base, destination_observation: base.origin_observation },
    {
      ...base,
      origin_observation: base.destination_observation,
      destination_observation: base.origin_observation,
    },
    { ...base, representation: { kind: 'box_movement', event_id: 'missing' } },
    {
      ...base,
      representation: { kind: 'location_periods', event_id: recorded.id },
    },
  ];
  for (const transition of unsafe) {
    const markers = history.projectBoxHistory([recorded], [], [], t, [
      transition,
    ]).events;
    assert.equal(markers.length, 1);
    assert.equal(markers[0].id, recorded.id);
    assert.equal(
      markers[0].temperatureStep,
      undefined,
      JSON.stringify(transition),
    );
  }
  const ambiguous = history.projectBoxHistory([recorded], [], [], t, [
    base,
    { ...base, id: 'rival' },
  ]).events;
  assert.equal(ambiguous[0].temperatureStep, undefined);
  const duplicateOwners = history.projectBoxHistory(
    [recorded, { ...recorded, recorded_movement_id: 8 }],
    [],
    [],
    t,
    [base],
  ).events;
  assert.equal(duplicateOwners.length, 2);
  assert.ok(
    duplicateOwners.every((marker) => marker.temperatureStep === undefined),
  );
  const sameTime = { ...recorded, id: 'movement:8', recorded_movement_id: 8 };
  const linked = history.projectBoxHistory([sameTime, recorded], [], [], t, [
    base,
  ]).events;
  assert.equal(
    linked[0].temperatureStep,
    undefined,
    'time coincidence never links a representation',
  );
  assert.deepEqual(
    { ...linked[1].temperatureStep },
    { fromReadingId: 7, toReadingId: 8 },
  );
});

test('hiding technical evidence preserves every recorded kind, unresolved receipts and correction data without mutation', () => {
  const recorded = [
    'ordinary',
    'initial_location',
    'qualification',
    'unclassified',
    'deactivation',
    'reactivation',
  ].map((kind, index) =>
    event(
      `movement:${index + 1}`,
      kind,
      '2026-02-17T09:00:00+01:00',
      { revision: 3, original: { kept: true } },
      {
        recorded_movement_id: index + 1,
        can_correct: true,
        actor: { first_name: 'Original', last_name: 'Author' },
        notes: 'Correction preserved',
      },
    ),
  );
  const receipt = event(
    'historical:unresolved',
    'historical_reconstruction',
    null,
    {
      accepted_at: '2026-01-05T09:00:00Z',
      accepted_by: { first_name: 'Reviewer' },
      origin_location_id: 3,
      destination_location_id: 4,
    },
    { reconciliation_status: 'unresolved' },
  );
  const events = [...recorded, receipt, ...boundaries];
  const candidates = [
    candidate('linked', 'blocked', {
      evidence: { ...provenRecord, represented_movement_ids: [1] },
    }),
    candidate('orphan', 'review_required'),
  ];
  const assessments = [
    candidate('assessment', 'blocked', {
      evidence: { represented_movement_ids: [1] },
    }),
  ];
  const transitions = [
    sourceTransition('review', { blockers: ['conflicting_recorded_movement'] }),
    sourceTransition('already_represented', {
      representation: { kind: 'box_movement', event_id: 'missing' },
    }),
  ];
  const periods = [originPeriod, location];
  const inputs = [events, candidates, periods, assessments, transitions];
  const before = JSON.stringify(inputs);
  freezeEvidence(inputs);
  const rows = history.historyTimelineEntries(
    events,
    candidates,
    periods,
    assessments,
    transitions,
  );
  assert.deepEqual(
    [...rows].map((row) => row.id).sort(),
    [...recorded, receipt].map((row) => row.id).sort(),
  );
  for (const source of recorded) {
    const row = rows.find((item) => item.id === source.id);
    for (const field of [
      'kind',
      'occurred_at',
      'recorded_movement_id',
      'can_correct',
      'notes',
      'actor',
    ])
      assert.deepEqual(row[field], source[field]);
    assert.equal(row.evidence.revision, 3);
    assert.equal(row.evidence.original.kept, true);
  }
  assert.equal(
    rows.find((row) => row.id === recorded[0].id).evidence
      .reconciliation_diagnostics.length,
    2,
  );
  assert.deepEqual(
    rows.find((row) => row.id === receipt.id).evidence.accepted_by,
    receipt.evidence.accepted_by,
  );
  assert.equal(JSON.stringify(inputs), before);
});

test('interval labels use observation weeks only, including across ISO years', () => {
  assert.equal(
    history.zoneHistoricalIntervalLabel(
      {
        from_iso_year: 2026,
        from_iso_week: 7,
        to_iso_year: 2026,
        to_iso_week: 8,
      },
      t,
    ),
    'Between weeks 7 and 8 of 2026',
  );
  assert.equal(
    history.zoneHistoricalIntervalLabel(
      {
        from_iso_year: 2025,
        from_iso_week: 52,
        to_iso_year: 2026,
        to_iso_week: 1,
      },
      t,
    ),
    'Between week 52 of 2025 and week 1 of 2026',
  );
});

test('accepted and already represented candidates do not duplicate persisted events or invent reconstruction rows', () => {
  const events = [
    event(
      'historical:1',
      'historical_reconstruction',
      null,
      {},
      {
        reconciliation_status: 'accepted',
        temporal_precision: 'iso_week',
        iso_year: 2026,
        iso_week: 1,
      },
    ),
    event('movement:1', 'ordinary', '2026-01-05T00:00:00+01:00'),
  ];
  const candidates = [
    candidate('accepted', 'accepted'),
    candidate('recorded', 'already_represented'),
  ];
  assert.equal(
    history.historyTimelineEntries(events, candidates, []).length,
    2,
  );
  assert.equal(history.historyTimelineEntries([], candidates, []).length, 0);
});

test('planner candidates of every status remain hidden without a represented timeline row', () => {
  const candidates = [
    'blocked',
    'review_required',
    'accepted',
    'already_represented',
    'unknown',
  ].map((status) => candidate(status, status));
  const rows = history.historyTimelineEntries([], candidates, []);
  assert.equal(rows.length, 0);
  assert.equal(project(rows, []).events.length, 0);
});

test('missing-week and missing-location assessments never become standalone timeline rows', () => {
  const assessments = [
    candidate('missing-week', 'blocked', {
      classification: 'insufficient_evidence',
      blockers: ['adjacent_measurement_evidence_missing'],
    }),
    {
      id: 'no-locations',
      box_id: 7,
      classification: 'insufficient_evidence',
      reconciliation_status: 'blocked',
      blockers: ['location_history_missing'],
      evidence: {},
    },
  ];
  const before = JSON.stringify(assessments);
  const rows = history.historyTimelineEntries([], [], [], assessments);
  assert.equal(rows.length, 0);
  assert.equal(project(rows, []).events.length, 0);
  assert.equal(JSON.stringify(assessments), before);
});

test('initial assignment assessments and all technical period rows stay hidden without mutating sources', () => {
  const initial = {
    id: 'initial',
    box_id: 7,
    classification: 'initial_assignment',
    reconciliation_status: 'not_applicable',
    blockers: [],
    evidence: {
      location_id: 4,
      stored_start: location.starts_at,
      physical_occurrence_proven: false,
    },
  };
  const before = JSON.stringify([boundaries, location, initial]);
  const rows = history.historyTimelineEntries(
    boundaries,
    [],
    [location],
    [initial],
  );
  assert.equal(rows.length, 0);
  assert.equal(JSON.stringify([boundaries, location, initial]), before);
  assert.equal(
    history.historyTimelineEntries([], [], [location], [initial]).length,
    0,
  );
});

test('all final backend blockers have localized labels with a conservative unknown-code fallback', () => {
  const codes = [
    'measurement_environment_attribution_unresolved',
    'measurement_week_inconsistent',
    'recorded_period_link_mismatch',
    'multiple_recorded_representations',
    'historical_receipt_evidence_changed',
    'historical_receipt_audit_unresolved',
    'historical_and_recorded_event_coexist',
    'location_history_missing',
  ];
  for (const catalog of [fr, en]) {
    for (const code of codes) {
      const label = history.historyBlockerLabel(code, (key) => catalog[key]);
      assert.ok(label);
      assert.notEqual(label, code);
      assert.notEqual(label, catalog.historyReasonUnknown);
    }
    assert.equal(
      history.historyBlockerLabel('future_new_reason', (key) => catalog[key]),
      catalog.historyReasonUnknown,
    );
  }
});

test('chart kinds exclude initial, qualification, unclassified, unresolved and period evidence', () => {
  const events = [
    'ordinary',
    'deactivation',
    'reactivation',
    'initial_location',
    'qualification',
    'unclassified',
    'location_evidence',
  ].map((kind) => event(kind, kind, location.starts_at));
  events.push(event('unresolved', 'ordinary', null));
  assert.deepEqual(
    Array.from(project(events, []).events, (row) => row.kind),
    ['movement', 'deactivation', 'reactivation'],
  );
});

test('only explicitly paired reactivation sources collapse, never timestamp coincidences', () => {
  const move = event(
    'movement:5',
    'reactivation',
    location.starts_at,
    {},
    { recorded_movement_id: 5 },
  );
  const audit = event(
    'lifecycle:6',
    'reactivation',
    location.starts_at,
    { lifecycle_pairing_reliable: true, paired_movement_id: 5 },
    { provenance: 'lifecycle_audit' },
  );
  assert.equal(project([move, audit], []).events.length, 1);
  assert.equal(
    project([move, { ...audit, evidence: {} }], []).events.length,
    1,
  );
});

test('unpaired lifecycle audits preserve a date explicitly sourced from the audit receipt', () => {
  for (const kind of ['reactivation', 'qualification']) {
    const recordedAt = '2026-02-11T13:00:00Z';
    const audit = event(
      'lifecycle:6',
      kind,
      recordedAt,
      {
        lifecycle_date_source: 'audit_recorded_at',
        recorded_at: recordedAt,
        paired_movement_id: null,
        lifecycle_pairing_reliable: false,
      },
      {
        provenance: 'lifecycle_audit',
        from_thermal_zone: null,
        to_thermal_zone: null,
      },
    );
    const [row] = history.historyTimelineEntries([audit], [], []);
    assert.equal(row.occurred_at, recordedAt);
    assert.equal(row.recorded_movement_id, null);
    assert.equal(row.to_thermal_zone, null);
    const chartEvents = project([audit], []).events;
    if (kind === 'reactivation') {
      assert.equal(chartEvents.length, 1);
      assert.equal(chartEvents[0].instant, recordedAt);
    } else {
      assert.equal(chartEvents.length, 0, 'qualification is not a resumption');
    }
  }
});

test('Details shows a dated unpaired reactivation, but keeps only its claimed live movement row', () => {
  const recordedAt = '2026-07-06T09:30:00Z';
  const audit = event(
    'lifecycle:6',
    'reactivation',
    recordedAt,
    {
      lifecycle_date_source: 'audit_recorded_at',
      recorded_at: recordedAt,
      claimed_movement_id: 5,
      paired_movement_id: null,
      lifecycle_pairing_reliable: false,
    },
    {
      provenance: 'lifecycle_audit',
      from_thermal_zone: null,
      to_thermal_zone: null,
    },
  );
  const movement = event(
    'movement:5',
    'reactivation',
    recordedAt,
    {},
    {
      recorded_movement_id: 5,
      from_thermal_zone: null,
      to_thermal_zone: null,
    },
  );
  const historyState = (events) => ({
    events,
    candidates: [],
    assessments: [],
    historicalTransitions: [],
    startingLocation: null,
  });
  const buildRows = (events) =>
    details
      .buildBoxDetailsRows({
        measurements: [],
        timeline: [],
        incoming: [],
        history: historyState(events),
        locations: [],
        language: 'en',
        t,
      })
      .filter((row) => row.kind === 'move');
  const unpairedRows = buildRows([audit]);
  assert.equal(unpairedRows.length, 1);
  assert.equal(unpairedRows[0].eventKind, 'reactivation');
  assert.equal(unpairedRows[0].eventLabel, en.historyReactivation);
  assert.equal(unpairedRows[0].dateTime, recordedAt);
  assert.equal(unpairedRows[0].to, undefined);

  const qualification = event(
    'lifecycle:8',
    'qualification',
    recordedAt,
    {
      lifecycle_date_source: 'audit_recorded_at',
      recorded_at: recordedAt,
      paired_movement_id: null,
      lifecycle_pairing_reliable: false,
    },
    {
      provenance: 'lifecycle_audit',
      from_thermal_zone: null,
      to_thermal_zone: null,
    },
  );
  assert.equal(buildRows([qualification]).length, 0);

  const duplicateAudit = { ...audit, id: 'lifecycle:7' };
  for (const events of [
    [audit, movement],
    [audit, duplicateAudit, movement],
  ]) {
    const duplicateRows = buildRows(events);
    assert.equal(duplicateRows.length, 1);
    assert.equal(duplicateRows[0].id, 'move:movement:5');
    assert.equal(duplicateRows[0].eventKind, 'reactivation');
    const chartMarkers = project(events, []).events;
    assert.equal(chartMarkers.length, 1);
    assert.equal(chartMarkers[0].id, movement.id);
  }
  assert.equal(audit.evidence.paired_movement_id, null);
});

test('timeline collapses unique explicit lifecycle pairs without losing correction or audit evidence', () => {
  for (const kind of ['reactivation', 'qualification']) {
    const move = event(
      'movement:5',
      kind,
      location.starts_at,
      {},
      {
        recorded_movement_id: 5,
        can_correct: true,
        notes: 'Original movement note',
      },
    );
    const audit = event(
      'lifecycle:6',
      kind,
      location.starts_at,
      { lifecycle_pairing_reliable: true, paired_movement_id: 5 },
      { provenance: 'lifecycle_audit' },
    );
    const inputs = [move, audit];
    const before = JSON.stringify(inputs);
    const rows = history.historyTimelineEntries(inputs, [], []);
    assert.equal(rows.length, 1);
    assert.equal(rows[0].id, move.id);
    assert.equal(rows[0].can_correct, true);
    assert.equal(rows[0].recorded_movement_id, 5);
    assert.equal(rows[0].notes, move.notes);
    assert.equal(rows[0].evidence.paired_lifecycle_events[0].id, audit.id);
    assert.equal(JSON.stringify(inputs), before);
    for (const unpaired of [
      { ...audit, evidence: {} },
      { ...audit, occurred_at: location.ends_at },
      { ...audit, kind: 'unclassified' },
    ])
      assert.equal(
        history.historyTimelineEntries([move, unpaired], [], []).length,
        2,
      );
    assert.equal(
      history.historyTimelineEntries(
        [move, audit, { ...audit, id: 'lifecycle:7' }],
        [],
        [],
      ).length,
      3,
    );
  }
});

function freezeEvidence(value) {
  if (value && typeof value === 'object' && !Object.isFrozen(value)) {
    Object.values(value).forEach(freezeEvidence);
    Object.freeze(value);
  }
  return value;
}

function assertUnresolvedAudit(row, source) {
  assert.equal(row.id, source.id);
  assert.equal(row.kind, source.kind);
  assert.equal(row.temporal_precision, 'unresolved');
  assert.equal(row.reconciliation_status, 'unresolved');
  assert.equal(row.occurred_at, null);
  assert.equal(row.iso_year, null);
  assert.equal(row.iso_week, null);
  assert.equal(
    JSON.stringify(row.evidence.source_event),
    JSON.stringify(source),
  );
  assert.equal(row.evidence.source_event.occurred_at, source.occurred_at);
  for (const [key, value] of Object.entries(source.evidence)) {
    assert.equal(JSON.stringify(row.evidence[key]), JSON.stringify(value));
  }
}

const lifecycleMove = (kind = 'reactivation') =>
  event(
    'movement:5',
    kind,
    location.starts_at,
    { revision: 4, original: { kept: true } },
    {
      recorded_movement_id: 5,
      can_correct: true,
      actor: {
        first_name: 'Original',
        last_name: 'Author',
        email: 'author@example.test',
      },
      notes: 'Original note',
    },
  );
const lifecycleAudit = (id = 'lifecycle:6', kind = 'reactivation') =>
  event(
    id,
    kind,
    location.starts_at,
    {
      lifecycle_pairing_reliable: true,
      paired_movement_id: 5,
      audit_id: id,
      recorded_at: '2026-07-08T12:00:00Z',
      original: { kept: true },
    },
    {
      provenance: 'lifecycle_audit',
      iso_year: 2026,
      iso_week: 28,
      notes: 'Audit note',
    },
  );

for (const kind of ['reactivation', 'qualification']) {
  test(`${kind}: competing audit claims keep complete unresolved sources and the recorded movement`, () => {
    const move = lifecycleMove(kind);
    const audits = [
      lifecycleAudit('lifecycle:6', kind),
      lifecycleAudit('lifecycle:7', kind),
    ];
    const input = freezeEvidence([move, ...audits]);
    const before = JSON.stringify(input);
    for (const events of [input, [...input].reverse()]) {
      const rows = history.historyTimelineEntries(events, [], []);
      assert.equal(rows.length, 3);
      assert.equal(
        rows.find((row) => row.id === move.id),
        move,
      );
      for (const audit of audits)
        assertUnresolvedAudit(
          rows.find((row) => row.id === audit.id),
          audit,
        );
      const plotted = project(events, []).events;
      assert.deepEqual(
        Array.from(plotted, (row) => row.id),
        kind === 'reactivation' ? [move.id] : [],
      );
      if (kind === 'reactivation') {
        assert.equal(plotted[0].kind, 'reactivation');
        assert.equal(plotted[0].instant, move.occurred_at);
      }
    }
    assert.equal(JSON.stringify(input), before);
  });

  test(`${kind}: one audit matching multiple movement rows cannot certify or collapse either row`, () => {
    const move = lifecycleMove(kind),
      audit = lifecycleAudit('lifecycle:6', kind);
    const input = freezeEvidence([
      move,
      { ...move, id: 'movement:duplicate' },
      audit,
    ]);
    const before = JSON.stringify(input);
    const rows = history.historyTimelineEntries(input, [], []);
    assert.equal(rows.length, 3);
    assertUnresolvedAudit(
      rows.find((row) => row.id === audit.id),
      audit,
    );
    for (const recorded of input.slice(0, 2))
      assert.equal(
        rows.find((row) => row.id === recorded.id),
        recorded,
      );
    assert.deepEqual(
      Array.from(project(input, []).events, (row) => row.id),
      kind === 'reactivation' ? [move.id, 'movement:duplicate'] : [],
    );
    assert.equal(JSON.stringify(input), before);
  });

  test(`${kind}: unique valid pair shares the recorded identity, time and complete evidence in both projections`, () => {
    const move = lifecycleMove(kind),
      audit = lifecycleAudit('lifecycle:6', kind);
    const input = freezeEvidence([audit, move]);
    const before = JSON.stringify(input);
    const rows = history.historyTimelineEntries(input, [], []);
    assert.equal(rows.length, 1);
    const { evidence: combinedEvidence, ...recorded } = rows[0];
    const { evidence: sourceEvidence, ...original } = move;
    assert.equal(JSON.stringify(recorded), JSON.stringify(original));
    assert.equal(
      JSON.stringify(combinedEvidence),
      JSON.stringify({ ...sourceEvidence, paired_lifecycle_events: [audit] }),
    );
    const plotted = project(input, []).events;
    assert.deepEqual(
      Array.from(plotted, (row) => row.id),
      kind === 'reactivation' ? [move.id] : [],
    );
    if (kind === 'reactivation') {
      assert.equal(plotted[0].kind, kind);
      assert.equal(plotted[0].instant, rows[0].occurred_at);
    }
    assert.equal(JSON.stringify(input), before);
  });
}

test('missing and contradictory references never certify lifecycle occurrences or use audit recording time', () => {
  const move = lifecycleMove(),
    audit = lifecycleAudit();
  const variants = [
    { ...audit, evidence: {} },
    ...[null, undefined, '5', 0, -5, 999].map((id) => ({
      ...audit,
      evidence: { ...audit.evidence, paired_movement_id: id },
    })),
    {
      ...audit,
      evidence: { ...audit.evidence, lifecycle_pairing_reliable: false },
    },
    { ...audit, occurred_at: location.ends_at },
    { ...audit, occurred_at: null, temporal_precision: 'unresolved' },
    { ...audit, occurred_at: '2026-07-06' },
    { ...audit, kind: 'qualification' },
    { ...audit, reconciliation_status: 'unresolved' },
  ];
  for (const unpaired of variants) {
    const input = freezeEvidence([move, unpaired]);
    const before = JSON.stringify(input);
    const rows = history.historyTimelineEntries(input, [], []);
    assert.equal(rows.length, 2);
    assert.equal(
      rows.find((row) => row.id === move.id),
      move,
    );
    assertUnresolvedAudit(
      rows.find((row) => row.id === audit.id),
      unpaired,
    );
    assert.deepEqual(
      Array.from(project(input, []).events, (row) => row.id),
      [move.id],
    );
    assert.equal(JSON.stringify(input), before);
  }
  const rows = history.historyTimelineEntries([audit], [], []);
  assertUnresolvedAudit(rows[0], audit);
  assert.equal(project([audit], []).events.length, 0);
});

test('a contradictory competing claim blocks a valid-looking pair before time or kind validation', () => {
  const move = lifecycleMove(),
    audit = lifecycleAudit();
  for (const rival of [
    { ...lifecycleAudit('lifecycle:7'), occurred_at: location.ends_at },
    { ...lifecycleAudit('lifecycle:7'), kind: 'qualification' },
    {
      ...lifecycleAudit('lifecycle:7'),
      evidence: { paired_movement_id: 5, lifecycle_pairing_reliable: false },
    },
    {
      ...lifecycleAudit('lifecycle:7'),
      temporal_precision: 'unresolved',
      occurred_at: null,
    },
  ]) {
    const rows = history.historyTimelineEntries([move, audit, rival], [], []);
    assert.equal(rows.length, 3);
    assertUnresolvedAudit(
      rows.find((row) => row.id === audit.id),
      audit,
    );
    assertUnresolvedAudit(
      rows.find((row) => row.id === rival.id),
      rival,
    );
    assert.deepEqual(
      Array.from(project([move, audit, rival], []).events, (row) => row.id),
      [move.id],
    );
  }
});

test('ambiguous reactivation pairing preserves recorded events, gaps and unresolved audit sources', () => {
  for (const rival of [
    { ...gap.events[1], id: 'lifecycle:competing' },
    {
      ...gap.events[1],
      id: 'lifecycle:contradictory',
      occurred_at: '2026-07-06T10:00:00Z',
    },
    { ...gap.events[2], id: 'movement:duplicate' },
  ]) {
    const input = freezeEvidence([...gap.events, rival]);
    const before = JSON.stringify({ input, locations: gap.locations });
    const rows = history.historyTimelineEntries(input, [], gap.locations);
    assert.equal(rows.length, 4);
    for (const audit of input.filter(
      (row) =>
        row.provenance === 'lifecycle_audit' && row.kind === 'reactivation',
    )) {
      assertUnresolvedAudit(
        rows.find((row) => row.id === audit.id),
        audit,
      );
    }
    const projected = gapProject(input);
    assert.equal(
      projected.events.filter((row) => row.kind === 'deactivation').length,
      1,
    );
    assert.deepEqual(
      Array.from(
        projected.events.filter((row) => row.kind === 'reactivation'),
        (row) => row.id,
      ),
      input
        .filter((row) => row.provenance === 'box_movement')
        .map((row) => row.id),
    );
    assert.equal(projected.locations.length, 2);
    assert.equal(projected.maskedLocationIds.size, 0);
    assert.equal(JSON.stringify({ input, locations: gap.locations }), before);
  }
});

const chart = load('components/BiologicalTrendChart.tsx', {
  react: {},
  'react-dom': { createPortal: (node) => node },
  'react/jsx-runtime': {},
  'd3-scale': scales,
  'd3-shape': shapes,
  '../utils/userIdentity': load('utils/userIdentity.ts'),
  '../utils/dateFormat': load('utils/dateFormat.ts'),
  '../utils/chartBiology': load('utils/chartBiology.ts', {
    './environmentFormat': load('utils/environmentFormat.ts'),
  }),
  '../utils/chartLocations': load('utils/chartLocations.ts'),
  './BiologicalTrendChart.module.css': { default: { root: 'root' } },
  './ProbeSeriesPalette.module.css': { default: { root: 'palette-root' } },
  '../utils/temperatureGeometry': load('utils/temperatureGeometry.ts'),
  '../utils/environmentFormat': load('utils/environmentFormat.ts'),
});
test('week intervals overlap and clip at a chart window without changing their evidence date', () => {
  const events = project(
    [
      event(
        'historical:1',
        'historical_reconstruction',
        null,
        {},
        {
          temporal_precision: 'iso_week',
          iso_year: 2026,
          iso_week: 1,
          reconciliation_status: 'accepted',
        },
      ),
    ],
    [],
  ).events;
  const geometry = chart.buildGeometry(
    [],
    [],
    events,
    '2026-01-01',
    '2026-01-10',
    false,
  );
  assert.equal(geometry.eventPoints.length, 1);
  assert.equal(geometry.eventPoints[0].x, geometry.xPosition('2026-01-01'));
  assert.equal(geometry.eventPoints[0].event.date, '2026-01-01');
  assert.equal(geometry.eventPoints[0].event.intervalStart, '2025-12-29');
  const partial = chart.buildGeometry(
    [],
    [],
    events,
    '2025-12-29',
    '2025-12-30',
    false,
  );
  assert.equal(
    partial.eventPoints.length,
    1,
    'week remains visible even when its midpoint is outside the window',
  );
  assert.equal(partial.eventPoints[0].x, partial.xPosition('2025-12-30'));
  assert.equal(chart.formatEventDate(events[0]), 'Week 1 of 2026');
});

test('timestamp range and daily placement agree near local midnight', () => {
  const at = '2026-01-01T23:30:00-08:00';
  const day = history.localHistoryDay(at);
  const geometry = chart.buildGeometry(
    [],
    [],
    [{ id: 1, kind: 'movement', date: at, instant: at, title: 'Movement' }],
    day,
    '2026-01-10',
    false,
  );
  assert.equal(geometry.eventPoints[0].x, geometry.xPosition(day));
});

function hookHarness() {
  let slots = [],
    cursor = 0,
    pending = [],
    cleanups = [],
    props = { boxId: 7, key: {} };
  let value;
  const requests = [];
  const client = resourceClient({
    fetch: (url, options) =>
      new Promise((resolve) => requests.push({ url, options, resolve })),
  });
  const react = {
    useState(initial) {
      const i = cursor++;
      if (!(i in slots)) slots[i] = initial;
      return [
        slots[i],
        (next) => {
          slots[i] = typeof next === 'function' ? next(slots[i]) : next;
        },
      ];
    },
    useMemo(fn, deps) {
      const i = cursor++;
      if (!slots[i] || deps.some((dep, index) => dep !== slots[i].deps[index]))
        slots[i] = { deps, value: fn() };
      return slots[i].value;
    },
    useEffect(fn, deps) {
      const i = cursor++;
      if (!slots[i] || deps.some((dep, index) => dep !== slots[i][index])) {
        slots[i] = deps;
        pending.push(() => {
          cleanups[i]?.();
          cleanups[i] = fn();
        });
      }
    },
  };
  const { useBoxHistory } = load('hooks/useBoxHistory.ts', {
    react,
    '../api/client': client,
    '../utils/boxHistory': history,
  });
  const render = () => {
    cursor = 0;
    value = useBoxHistory(props.boxId, props.key);
    pending.splice(0).forEach((fn) => {
      fn();
    });
    return value;
  };
  return {
    requests,
    client,
    render,
    set: (next) => {
      props = { ...props, ...next };
      return render();
    },
    get value() {
      return value;
    },
  };
}
const tick = () => new Promise((resolve) => setTimeout(resolve, 0));
const respond = (
  request,
  events = movements,
  status = 200,
  candidates,
  assessments,
) =>
  request.resolve({
    ok: status === 200,
    status,
    text: async () => JSON.stringify({ events, candidates, assessments }),
  });

test('starting location follows the authorized history scope and clears on errors or legacy responses', async () => {
  const h = hookHarness();
  const initial = {
    observed_on: '2024-04-01',
    thermal_zone: { id: 10, name: 'Zone 10.0°C' },
  };
  h.render();
  h.requests[0].resolve({
    ok: true,
    status: 200,
    text: async () =>
      JSON.stringify({ events: [], starting_location: initial }),
  });
  await tick();
  assert.equal(
    JSON.stringify(h.render().startingLocation),
    JSON.stringify(initial),
  );
  h.set({ boxId: 8 });
  assert.equal(h.value.startingLocation, null);
  respond(h.requests[1], [], 503);
  await tick();
  assert.equal(h.render().startingLocation, null);
  h.value.retry();
  h.render();
  respond(h.requests[2], []);
  await tick();
  assert.equal(h.render().startingLocation, null);
  h.set({ key: {} });
  h.requests[3].resolve({
    ok: true,
    status: 200,
    text: async () =>
      JSON.stringify({ events: [], starting_location: { invalid: true } }),
  });
  await tick();
  assert.equal(h.render().failed, true);
});

test('week-precision starting location is retained without synthesizing an observation day', async () => {
  const h = hookHarness();
  const initial = {
    observed_on: null,
    temporal_precision: 'iso_week',
    iso_year: 2026,
    iso_week: 7,
    thermal_zone: { id: 15, name: 'Zone 15.0°C' },
    represented_movement_id: null,
  };
  h.render();
  h.requests[0].resolve({
    ok: true,
    status: 200,
    text: async () =>
      JSON.stringify({ events: movements, starting_location: initial }),
  });
  await tick();
  const result = h.render();
  assert.equal(result.failed, false);
  assert.equal(
    JSON.stringify(result.startingLocation),
    JSON.stringify(initial),
  );
  assert.equal(result.events.length, movements.length);
  h.set({ boxId: 8 });
  assert.equal(h.value.startingLocation, null);
});

test('malformed starting weeks cannot create an exact date or silently discard movement failures', async () => {
  const week = {
    observed_on: null,
    temporal_precision: 'iso_week',
    iso_year: 2026,
    iso_week: 7,
    thermal_zone: { id: 15, name: 'Zone 15.0°C' },
  };
  for (const invalid of [
    { ...week, iso_week: 0 },
    { ...week, iso_year: 2021, iso_week: 53 },
    { ...week, iso_week: 7.5 },
    { ...week, iso_year: '2026' },
    { ...week, observed_on: '2026-02-09' },
    { ...week, temporal_precision: 'legacy_unverified' },
    { ...week, represented_movement_id: -1 },
    { ...week, thermal_zone: { id: 0, name: 'Unknown' } },
  ]) {
    const h = hookHarness();
    h.render();
    h.requests[0].resolve({
      ok: true,
      status: 200,
      text: async () =>
        JSON.stringify({ events: movements, starting_location: invalid }),
    });
    await tick();
    assert.equal(h.render().failed, true, JSON.stringify(invalid));
    assert.equal(h.value.startingLocation, null);
  }
});

test('optional candidates and assessments are retained and cleared on scope changes, failure and legacy responses', async () => {
  const h = hookHarness();
  h.render();
  const candidates = [
    {
      id: 'candidate',
      blockers: ['source_location_provenance_unresolved'],
      evidence: { physical_occurrence_proven: false },
    },
  ];
  const assessments = [
    {
      id: 'missing-week',
      box_id: 7,
      classification: 'insufficient_evidence',
      reconciliation_status: 'blocked',
      blockers: ['adjacent_measurement_evidence_missing'],
      evidence: {},
    },
  ];
  respond(h.requests[0], [], 200, candidates, assessments);
  await tick();
  assert.equal(h.render().candidates[0].id, 'candidate');
  assert.equal(
    h.value.candidates[0].evidence.physical_occurrence_proven,
    false,
  );
  assert.equal(h.value.assessments[0].classification, 'insufficient_evidence');
  h.set({ boxId: 8 });
  assert.equal(h.value.candidates.length, 0);
  assert.equal(h.value.assessments.length, 0);
  respond(h.requests[1], [], 503);
  await tick();
  assert.equal(h.render().candidates.length, 0);
  assert.equal(h.value.assessments.length, 0);
  h.value.retry();
  h.render();
  respond(h.requests[2], []);
  await tick();
  assert.equal(h.render().candidates.length, 0);
  assert.equal(h.value.assessments.length, 0);
});

test('malformed assessments fail conservatively rather than silently discarding diagnostics', async () => {
  const h = hookHarness();
  h.render();
  respond(h.requests[0], [], 200, [], { invalid: true });
  await tick();
  assert.equal(h.render().failed, true);
  assert.equal(h.value.assessments.length, 0);
});

test('history status never shows a partial banner for evidence, candidates, assessments or transitions', () => {
  const jsx = (type, props) => ({ type, props });
  const Status = load('components/BoxHistoryStatus.tsx', {
    './BoxHistoryStatus.module.css': { default: { status: 'history-status' } },
    'react/jsx-runtime': { jsx, jsxs: jsx },
    '../i18n': {
      createTranslator: (language) => (key) =>
        (language === 'fr' ? fr : en)[key],
    },
  }).default;
  const state = { events: [], loading: false, failed: false, retry() {} };
  for (const language of ['fr', 'en']) {
    const status = Status({
      language,
      history: {
        ...state,
        assessments: [{ classification: 'insufficient_evidence' }],
      },
    });
    assert.equal(status, null);
    assert.equal(
      Status({
        language,
        history: {
          ...state,
          assessments: [{ classification: 'initial_assignment' }],
        },
      }),
      null,
    );
    assert.equal(
      Status({
        language,
        history: { ...state, candidates: [candidate('accepted', 'accepted')] },
      }),
      null,
    );
    assert.equal(
      Status({
        language,
        history: { ...state, candidates: [candidate('blocked', 'blocked')] },
      }),
      null,
    );
    const absorbed = sourceTransition('established', {
      planner_candidate_ids: ['blocked'],
    });
    assert.equal(
      Status({
        language,
        history: {
          ...state,
          candidates: [candidate('blocked', 'blocked')],
          historicalTransitions: [absorbed],
        },
      }),
      null,
    );
    assert.equal(
      Status({
        language,
        history: {
          ...state,
          historicalTransitions: [sourceTransition('review')],
        },
      }),
      null,
    );
    assert.equal(
      Status({
        language,
        history: {
          ...state,
          events: [event('receipt', 'historical_reconstruction', null)],
        },
      }),
      null,
    );
  }
});

test('showPartial is ignored while loading, errors and retry remain available', () => {
  const jsx = (type, props) => ({ type, props });
  const Status = load('components/BoxHistoryStatus.tsx', {
    './BoxHistoryStatus.module.css': { default: { status: 'history-status' } },
    'react/jsx-runtime': { jsx, jsxs: jsx },
    '../i18n': {
      createTranslator: (language) => (key) =>
        (language === 'fr' ? fr : en)[key],
    },
  }).default;
  for (const language of ['fr', 'en']) {
    const catalog = language === 'fr' ? fr : en;
    let retries = 0;
    const state = {
      events: [event('unknown', 'location_evidence', null)],
      candidates: [candidate('blocked', 'blocked')],
      assessments: [{ classification: 'insufficient_evidence' }],
      loading: false,
      failed: false,
      retry() {
        retries++;
      },
    };
    const before = JSON.stringify(state);
    assert.equal(
      Status({ language, history: state, showPartial: false }),
      null,
    );
    assert.equal(
      JSON.stringify(state),
      before,
      'evidence remains available to movement history',
    );
    assert.equal(Status({ language, history: state }), null);
    assert.equal(Status({ language, history: state, showPartial: true }), null);
    for (const showPartial of [undefined, false, true]) {
      const loading = Status({
        language,
        history: { ...state, loading: true },
        showPartial,
      });
      assert.equal(loading.props.role, 'status');
      assert.equal(
        loading.props.children[0].props.children,
        catalog.historyLoading,
      );
      const failed = Status({
        language,
        history: { ...state, failed: true },
        showPartial,
      });
      assert.equal(failed.props.role, 'status');
      assert.equal(
        failed.props.children[0].props.children,
        catalog.historyFailed,
      );
      const retry = failed.props.children[1];
      assert.equal(retry.props.children, catalog.reloadAction);
      assert.equal(retry.props.type, 'button');
      retry.props.onClick();
    }
    assert.equal(retries, 3);
  }
});

test('history uses the organization client, scopes results, supports errors/retry and refresh after correction', async () => {
  const h = hookHarness();
  assert.equal(h.render().loading, true);
  assert.equal(h.requests[0].url, '/api/boxes/7/history/');
  assert.equal(h.requests[0].options.headers.get('X-Organization-Id'), '1');
  respond(h.requests[0]);
  await tick();
  assert.equal(h.render().events.length, 2);
  h.set({ key: {} });
  assert.equal(h.value.events.length, 0);
  respond(h.requests[1], [], 503);
  await tick();
  assert.equal(h.render().failed, true);
  h.value.retry();
  h.render();
  respond(h.requests[2], []);
  await tick();
  assert.equal(h.render().failed, false);
  assert.equal(h.value.loading, false);
  h.set({ boxId: 8 });
  h.client.setActiveOrganizationContext(2);
  h.render();
  respond(h.requests[3], movements, 200, [], [{ id: 'stale-assessment' }]);
  await tick();
  assert.equal(h.render().events.length, 0);
  assert.equal(h.value.assessments.length, 0);
  respond(
    h.requests[4],
    [movements[0]],
    200,
    [],
    [{ id: 'current-assessment' }],
  );
  await tick();
  assert.equal(h.render().events.length, 1);
  assert.equal(h.value.assessments[0].id, 'current-assessment');
  assert.equal(h.requests[4].options.headers.get('X-Organization-Id'), '2');
});

test('tracking and export preview consume the same projection and do not map all recorded kinds to movements', () => {
  for (const path of [
    'components/BoxTrackingChart.tsx',
    'components/ExportsView.tsx',
  ]) {
    const source = read(path);
    assert.match(source, /projectBoxHistory\(/);
    assert.match(source, /useBoxHistory\(/);
    assert.doesNotMatch(source, /events=\{.*movements\.map/);
  }
});

test('a reconstructed movement in Details spans its two weeks, within a year and across two', () => {
  const rowsFor = (from, to) =>
    details
      .buildBoxDetailsRows({
        measurements: [],
        history: {
          events: [],
          candidates: [],
          assessments: [],
          historicalTransitions: [
            sourceTransition('established', {
              origin_observation: sourceObservation(...from),
              destination_observation: sourceObservation(...to),
              representation: { kind: 'location_periods' },
            }),
          ],
          startingLocation: null,
        },
        locations: [originPeriod, location],
        language: 'en',
        t,
      })
      .filter((row) => row.kind === 'move');

  const [within] = rowsFor([2026, 33, '2026-08-10'], [2026, 34, '2026-08-17']);
  // Monday of the first week to Sunday of the last; no single day invented.
  assert.deepEqual(
    { ...within.dateRange },
    {
      start: '2026-08-10',
      end: '2026-08-23',
    },
  );
  assert.equal(within.dateTime, undefined);
  assert.equal(within.estimatedDate, true);
  assert.equal(within.eventLabel, en.movementEvent);
  // The full sentence stays for screen readers; order, years and search
  // fields are those of before.
  assert.equal(
    within.dateLabel,
    'Carried out between the records from weeks 33 and 34 of 2026.',
  );
  assert.equal(within.orderDate, '2026-08-17');
  assert.deepEqual([...within.years], ['2026', '2026']);
  assert.deepEqual([...within.searchable], ['Origin', 'Destination']);

  const [across] = rowsFor([2026, 53, '2026-12-28'], [2027, 1, '2027-01-04']);
  assert.deepEqual(
    { ...across.dateRange },
    {
      start: '2026-12-28',
      end: '2027-01-10',
    },
  );
  assert.deepEqual([...across.years], ['2026', '2027']);
  assert.equal(
    across.dateLabel,
    'Carried out between the record from week 53 of 2026 and the record from week 1 of 2027.',
  );
});
