import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import vm from 'node:vm';
import * as jsxRuntime from 'react/jsx-runtime';
import ts from 'typescript';
import { loadI18n } from './i18n-runtime-test-helper.mjs';

const read = (path) => readFileSync(new URL(path, import.meta.url), 'utf8');
function compile(source, globals = {}, dependencies = {}) {
  const exports = {};
  const { outputText } = ts.transpileModule(source, {
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2022,
      jsx: ts.JsxEmit.ReactJSX,
    },
  });
  vm.runInNewContext(outputText, {
    exports,
    ...globals,
    require(name) {
      if (name === 'react/jsx-runtime') return jsxRuntime;
      assert.ok(
        Object.hasOwn(dependencies, name),
        `Unexpected dependency: ${name}`,
      );
      return dependencies[name];
    },
  });
  return exports;
}
function functions(path, names, globals) {
  const source = read(path);
  const ast = ts.createSourceFile(
    path,
    source,
    ts.ScriptTarget.Latest,
    true,
    ts.ScriptKind.TSX,
  );
  const selected = names.map((name) => {
    const node = ast.statements.find(
      (node) => ts.isFunctionDeclaration(node) && node.name?.text === name,
    );
    assert.ok(node, `Missing function ${name} in ${path}`);
    return node.getText(ast);
  });
  return compile(
    `${selected.join('\n')}\nexport { ${names.join(', ')} };`,
    globals,
  );
}
const identity = compile(read('../src/utils/userIdentity.ts'));
const catalogs = loadI18n().translations;
const createTranslator = (language) => (key) => catalogs[language][key] ?? key;
const timeline = compile(read('../src/utils/biologicalTimeline.ts'));
const current = Object.freeze({
  first_name: '  ÉQUIPE-TEST ',
  last_name: ' du  Groupe-Témoin ',
  email: 'team-fixture@example.org',
});
const readable = 'Équipe-Test DU GROUPE-TÉMOIN';
const raw = 'legacy.tech-42';

const cases = [
  [
    {
      first_name: '  LAB  TECH ',
      last_name: '',
      email: 'fallback@example.org',
    },
    'Lab Tech',
  ],
  [
    {
      first_name: '',
      last_name: ' du groupe-témoin ',
      email: 'fallback@example.org',
    },
    'DU GROUPE-TÉMOIN',
  ],
  [
    { first_name: '', last_name: '', email: '  Person.Name@example.org ' },
    'Person.Name@example.org',
  ],
  [
    {
      first_name: 'test-éQUIPE d’ÉTÉ',
      last_name: 'de l’équipe test',
      email: '',
    },
    'Test-Équipe D’Été DE L’ÉQUIPE TEST',
  ],
  [current, readable],
  [{ first_name: '  ', last_name: '\t', email: ' ' }, ''],
  [null, ''],
  [undefined, ''],
];
for (const [value, expected] of cases) {
  test(`structured identity: ${expected || 'absent'} preserves name boundaries`, () => {
    const before = JSON.stringify(value);
    assert.equal(identity.formatReadableUserIdentity(value), expected);
    assert.equal(JSON.stringify(value), before);
  });
}
test('unknown raw compatibility fields cannot supply a readable identity', () => {
  assert.equal(
    identity.formatReadableUserIdentity({
      first_name: '',
      last_name: '',
      email: '',
      username: raw,
      full_name: 'Untrusted Name',
    }),
    '',
  );
});

const members = functions(
  '../src/components/AdminView.tsx',
  ['getMemberDisplayName'],
  identity,
);
test('member display uses the structured formatter, never full_name guessing', () => {
  for (const [value, expected] of cases.filter(([value]) => value)) {
    const account = { ...value, full_name: raw, username: raw };
    assert.equal(members.getMemberDisplayName(account), expected);
  }
  assert.doesNotMatch(
    read('../src/components/AdminView.tsx'),
    /\.full_name|displayName\.split/,
  );
});
const chart = functions(
  '../src/components/BiologicalTrendChart.tsx',
  ['buildMeasurementDetailLines'],
  {
    ...identity,
    findChartLocationAtDate: () => null,
    chartBiologicalValues: (point) => [
      { kind: 'polyps', label: 'Polyps', value: String(point.polypCount) },
    ],
  },
);
for (const language of ['fr', 'en']) {
  const t = createTranslator(language);
  test(`${language}: measurement and subculture chart details ignore raw enteredBy and preserve zero`, () => {
    for (const user_identity of [current, null, undefined]) {
      for (const point of [
        { polypCount: 0 },
        { kind: 'subculture', polypCount: 0 },
      ]) {
        const lines = chart.buildMeasurementDetailLines(
          { ...point, enteredBy: raw, user_identity },
          {
            polyps: t('polyps'),
            enteredBy: t('historyEnteredBy'),
            historicalUser: t('historicalUser'),
          },
          [],
        );
        assert.equal(
          lines.find((line) => line.kind === 'user').value,
          user_identity ? readable : t('historicalUser'),
        );
        assert.equal(lines[0].value, '0');
        assert.equal(JSON.stringify(lines).includes(raw), false);
      }
    }
  });
  test(`${language}: only the explicit Box-creation measurement relabels its observer line`, () => {
    const labels = {
      polyps: t('polyps'),
      ephyrae: t('ephyraeFull'),
      enteredBy: t('historyEnteredBy'),
      initialObservedBy: t('historyInitialObservedBy'),
      historicalUser: t('historicalUser'),
    };
    const readings = [
      {
        id: 1,
        measured_on: '2026-10-01',
        polyp_count: 0,
        ephyrae_count: 0,
        user_identity: current,
        origin: 'box_creation',
      },
      {
        id: 2,
        measured_on: '2026-10-08',
        polyp_count: 4,
        ephyrae_count: 0,
        user_identity: current,
        origin: 'direct_entry',
      },
      // The earliest legacy record is never treated as an initial measurement.
      {
        id: 3,
        measured_on: '2026-01-01',
        polyp_count: 9,
        ephyrae_count: 0,
        user_identity: current,
        origin: 'legacy_unclassified',
      },
    ];
    const data = timeline.prepareBiologicalChartData(
      readings,
      [],
      timeline.getBiologicalTimelineLabels(t),
    );
    const byId = new Map(data.measurements.map((point) => [point.id, point]));
    assert.deepEqual(
      [1, 2, 3].map((id) => byId.get(id).isInitial),
      [true, false, false],
    );
    const userLine = (point) =>
      chart
        .buildMeasurementDetailLines(point, labels, [])
        .find((line) => line.kind === 'user');
    assert.equal(userLine(byId.get(1)).label, t('historyInitialObservedBy'));
    assert.equal(
      userLine(byId.get(1)).value,
      readable,
      'the real observer stays displayed',
    );
    for (const id of [2, 3])
      assert.equal(userLine(byId.get(id)).label, t('historyEnteredBy'));
    const values = chart.buildMeasurementDetailLines(byId.get(1), labels, []);
    assert.equal(values[0].value, '0', 'an initial count of 0 stays a real 0');
    // A subculture state never takes the initial label.
    assert.equal(
      userLine({
        kind: 'subculture',
        polypCount: 3,
        user_identity: current,
        isInitial: true,
      }).label,
      t('historyEnteredBy'),
    );
  });
  test(`${language}: timeline and export preview carry structured authors, not legacy labels`, () => {
    const measurement = {
      id: 1,
      measured_on: '2026-10-01',
      polyp_count: 0,
      ephyrae_count: 0,
      user: raw,
      user_identity: current,
    };
    const data = timeline.prepareBiologicalChartData(
      [measurement],
      [
        {
          kind: 'subculture',
          id: 2,
          effective_date: '2026-10-02',
          polyp_count_after: 0,
          user_identity: current,
          author: { username: raw },
        },
      ],
      timeline.getBiologicalTimelineLabels(t),
    );
    assert.equal(data.measurements[0].user_identity, current);
    assert.equal(data.polypStates[0].user_identity, current);
    assert.equal(JSON.stringify(data).includes(raw), false);
    const source = read('../src/components/ExportsView.tsx');
    assert.match(source, /user_identity: measurement\.user_identity/);
    assert.match(
      source,
      /historicalUser: translations\[language\]\.historicalUser/,
    );
    assert.doesNotMatch(source, /enteredBy: measurement\.user/);
  });
}

test('all confirmed author consumers use structured identities without directory resolution', () => {
  for (const path of [
    '../src/utils/boxDetailsHistory.ts',
    '../src/components/BiologicalTrendChart.tsx',
    '../src/components/ExportsView.tsx',
  ]) {
    const source = read(path);
    assert.match(source, /user_identity/);
    assert.doesNotMatch(
      source,
      /(?:measurement|movement|event|linkedEntry|entry|record)\??\.(?:user|user_display)\b|author\?\.username/,
    );
  }
  const journalRowSource = read('../src/components/JournalRow.tsx');
  assert.match(journalRowSource, /resolveJournalPerson/);
  // Older rows show only the server-sanitised recorded text, never a raw
  // description or metadata, and the type does not declare either field.
  assert.match(journalRowSource, /entry\.recorded_text/);
  for (const path of [
    '../src/components/JournalRow.tsx',
    '../src/components/AuditJournalView.tsx',
    '../src/components/BoxModificationsPanel.tsx',
  ]) {
    const source = read(path);
    assert.doesNotMatch(source, /entry\.user\b|entry\.user_display\b|email/);
    assert.doesNotMatch(source, /\.description\b|\.metadata\b/);
  }
  assert.doesNotMatch(
    read('../src/utils/auditJournal.ts'),
    /^\s*(?:description|metadata|email)\??:/m,
  );
  assert.doesNotMatch(
    read('../src/utils/biologicalTimeline.ts'),
    /enteredBy:|author\?\.username/,
  );
});
