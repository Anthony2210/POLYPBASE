import assert from 'node:assert/strict';
import {
  cpSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { readSections, sha256 } from './i18n-sections.mjs';
import {
  buildCatalogTabs,
  readSheetSectionMetadata,
} from './i18n-sheet-catalog.mjs';
import { publishImport } from './i18n-sheet-import-pr.mjs';
import { applyImport, planImport } from './i18n-sheet-sync.mjs';

const fixture = fileURLToPath(
  new URL('./fixtures/i18n-sheet-sync/', import.meta.url),
);
const paths = [
  'frontend/src/i18n/sections/demo-widgets.ts',
  'frontend/src/i18n/status/demo-widgets.json',
];
const repo = 'example/polypbase';
const repoUrl = `https://github.com/${repo}`;
const branch = 'i18n/import-20261202';
const ref = `refs/heads/${branch}`;
const base = 'a'.repeat(40);
const head = 'b'.repeat(40);
const title = 'chore(i18n): import reviewed translations';
const fakeCorrection = 'ヘルプ: {name} (v2)';
const fakeRemark = 'Ask Reviewer Example before publishing';

function existingPr(number, branchName, repository = repo) {
  return { number, head: { ref: branchName, repo: { full_name: repository } } };
}

function scenario(
  t,
  {
    apply = true,
    onlyValidation = false,
    removal = false,
    french = false,
    sameDay = [],
    open = [],
    remoteBranch = false,
    remoteMain = base,
    extraStatus = '',
    failAt,
  } = {},
) {
  const root = mkdtempSync(join(tmpdir(), 'polypbase-sheet-publication-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const frontend = join(root, 'frontend');
  cpSync(fixture, frontend, { recursive: true });
  if (removal)
    writeFileSync(
      join(frontend, 'src', 'widget.ts'),
      "export const key = 'demoWidgetHint';",
    );
  const inventory = readSections(frontend);
  const { translations, reviewNotes } = buildCatalogTabs(
    inventory,
    readSheetSectionMetadata(frontend),
    { order: ['demo-widgets', 'demo-alpha'] },
  );
  const hint = translations.find((row) => row[1] === 'demoWidgetHint');
  hint.splice(5, 4, 'Fait', fakeRemark, fakeCorrection, 'Fait');
  const notice = translations.find((row) => row[1] === 'demoWidgetNotice');
  notice[5] = 'Fait';
  const { plans, refused } = planImport(
    { values: translations, reviewNotes },
    inventory,
  );
  assert.deepEqual(refused, []);
  const applied =
    !apply || french
      ? []
      : plans.filter(({ action }) => !onlyValidation || action === 'done');
  if (french) {
    // Start from the importer's output contract, independent of sheet planning.
    const key = 'demoWidgetDone';
    const entry = inventory.entries.get(key);
    const value = 'Le widget est prêt.';
    const [sectionPath, statusPath] = paths.map((path) => join(root, path));
    const source = readFileSync(sectionPath, 'utf8');
    writeFileSync(sectionPath, source.replace(entry.values.fr, value));
    const records = JSON.parse(readFileSync(statusPath, 'utf8'));
    records[key] = {
      fr: {
        status: 'validated',
        reviewer: 'french-reviewer',
        source_sha256: sha256(value),
        sheet_text_sha256: sha256(value),
      },
      en: { status: 'ai', source_sha256: sha256(value) },
      ja: { status: 'ai', source_sha256: sha256(entry.values.en) },
    };
    writeFileSync(statusPath, `${JSON.stringify(records, null, 2)}\n`);
    applied.push({ key, language: 'fr' });
  } else {
    applyImport(applied, frontend, { write: true });
  }
  const summaryPath = join(root, 'import.json');
  writeFileSync(
    summaryPath,
    JSON.stringify([
      ...applied.map(({ key, language }) => ({ key, language })),
      ...(removal
        ? [{ key: 'demoWidgetHint', language: 'fr', action: 'request-removal' }]
        : []),
    ]),
  );

  const status =
    paths
      .filter((path) => {
        const source = path.slice('frontend/'.length);
        return !readFileSync(join(frontend, source)).equals(
          readFileSync(join(fixture, source)),
        );
      })
      .map((path) => ` M ${path}\0`)
      .join('') + extraStatus;
  const calls = [];
  let committed = false;
  const run = (program, args) => {
    calls.push([program, ...args]);
    const operation =
      program === 'git'
        ? args.find((arg) =>
            [
              'status',
              'diff',
              'rev-parse',
              'ls-remote',
              'switch',
              'add',
              'commit',
              'push',
            ].includes(arg),
          )
        : program === 'gh'
          ? args[0]
          : program;
    if (operation === failAt)
      throw new Error(`Private subprocess diagnostic: ${fakeCorrection}`);
    switch (operation) {
      case 'status':
        return status;
      case 'api': {
        if (args.includes('POST')) {
          if (failAt === 'provenance') throw new Error(fakeCorrection);
          return '';
        }
        const query = new URLSearchParams(args.at(-1).split('?')[1]);
        return JSON.stringify(query.get('head') ? [sameDay] : [[], open]);
      }
      case 'rev-parse':
        return `${committed ? head : base}\n`;
      case 'ls-remote':
        return `${remoteMain}\trefs/heads/main\n${remoteBranch ? `${head}\t${ref}\n` : ''}`;
      case 'commit':
        committed = true;
        return '';
      case 'pr':
        return `${repoUrl}/pull/42\n`;
      case 'diff':

      case 'switch':
      case 'add':
      case 'push':
      case 'python3':
        return '';
      default:
        assert.fail(`Unexpected fake command: ${[program, ...args].join(' ')}`);
    }
  };
  const reportPath = join(root, 'report.md');
  const env = {
    GITHUB_REF: 'refs/heads/main',
    GITHUB_REPOSITORY: repo,
    GITHUB_RUN_ID: '123',
    GITHUB_SERVER_URL: 'https://github.com',
    GITHUB_STEP_SUMMARY: reportPath,
  };
  return {
    calls,
    env,
    summaryPath,
    report: () => readFileSync(reportPath, 'utf8'),
    publish: () =>
      publishImport({
        root,
        summaryPath,
        env,
        run,
        preflight: (directory, pairs) => {
          assert.equal(directory, frontend);
          calls.push(['preflight', ...pairs]);
          if (failAt === 'delta') throw new Error(fakeCorrection);
        },
        now: new Date('2026-12-01T22:30:00-03:00'),
      }),
  };
}

const mutations = (calls) =>
  calls.filter((args) =>
    args.some((arg) =>
      ['switch', 'add', 'commit', 'push', 'create'].includes(arg),
    ),
  );

test('publishes the fixture diff as a dated draft after validating its actual commit', (t) => {
  const { publish, calls, report } = scenario(t);
  publish();
  assert.deepEqual(
    mutations(calls).map((args) =>
      args.find((arg) =>
        ['switch', 'add', 'commit', 'push', 'create'].includes(arg),
      ),
    ),
    ['switch', 'add', 'commit', 'push', 'create'],
  );
  assert.deepEqual(calls.find((args) => args.includes('switch')).slice(-3), [
    'switch',
    '-c',
    branch,
  ]);
  assert.deepEqual(calls.find((args) => args.includes('add')).slice(-4), [
    'add',
    '--',
    ...paths,
  ]);
  assert.deepEqual(calls.find((args) => args.includes('commit')).slice(-3), [
    'commit',
    '-m',
    title,
  ]);
  const preflight = calls.findIndex(([program]) => program === 'preflight');
  assert.ok(preflight < calls.findIndex((args) => args.includes('switch')));
  assert.deepEqual(calls[preflight].slice(1).sort(), [
    'demoWidgetHint (en)',
    'demoWidgetHint (ja)',
    'demoWidgetNotice (en)',
  ]);
  const validator = calls.findIndex(([program]) => program === 'python3');
  const push = calls.findIndex((args) => args.includes('push'));
  assert.ok(
    calls.findIndex((args) => args.includes('commit')) < validator &&
      validator < push,
  );
  assert.deepEqual(calls[validator].slice(-4), [
    base,
    head,
    title,
    'github-actions[bot]',
  ]);
  assert.deepEqual(calls[push].slice(-4), [
    'push',
    `--force-with-lease=${ref}:`,
    'origin',
    `HEAD:${ref}`,
  ]);
  const draft = calls.at(-1);
  assert.deepEqual(calls[push + 1], [
    'gh',
    'api',
    '--method',
    'POST',
    `repos/${repo}/statuses/${head}`,
    '-f',
    'state=success',
    '-f',
    `context=i18n/sheet-import/${branch}`,
    '-f',
    `target_url=${repoUrl}/actions/runs/123#summary`,
  ]);
  assert.equal(calls[push + 2], draft);
  assert.deepEqual(draft.slice(0, -1), [
    'gh',
    'pr',
    'create',
    '--repo',
    repo,
    '--base',
    'main',
    '--head',
    branch,
    '--draft',
    '--title',
    title,
    '--body',
  ]);
  const body = draft.at(-1);
  assert.ok(body.includes(`${repoUrl}/actions/runs/123#summary`));
  const expectedPairs = [
    '- `demoWidgetHint (en)`',
    '- `demoWidgetHint (ja)`',
    '- `demoWidgetNotice (en)`',
  ].join('\n');
  assert.ok(body.includes(expectedPairs));
  assert.ok(report().includes(expectedPairs));
  assert.ok(report().includes('**3**'));
  assert.ok(report().includes(`${repoUrl}/pull/42`));
  for (const privateText of [fakeCorrection, fakeRemark, 'Reviewer Example']) {
    assert.ok(!(report() + body).includes(privateText));
  }
});

test('lists propagated twin keys and their original correction in the draft body', (t) => {
  const { publish, calls, summaryPath } = scenario(t);
  const rows = JSON.parse(readFileSync(summaryPath, 'utf8'));
  const propagated = rows.find((row) => row.key === 'demoWidgetNotice');
  propagated.propagatedFrom = 'demoWidgetHint';
  writeFileSync(summaryPath, JSON.stringify(rows));
  publish();
  const body = calls.find((args) => args.includes('--body')).at(-1);
  assert.ok(body.includes('- `demoWidgetHint (en)` → `demoWidgetNotice (en)`'));
});

test('publishes a French pair with only its owning section and sidecar, including dependent resets', (t) => {
  const { publish, calls, report } = scenario(t, { french: true });
  publish();
  assert.deepEqual(
    calls.find(([program]) => program === 'preflight'),
    ['preflight', 'demoWidgetDone (fr)'],
  );
  assert.deepEqual(calls.find((args) => args.includes('add')).slice(-4), [
    'add',
    '--',
    ...paths,
  ]);
  assert.match(report(), /demoWidgetDone \(fr\)/);

  const unexpected = scenario(t, {
    french: true,
    extraStatus: ' M frontend/src/i18n/status/demo-alpha.json\0',
  });
  assert.throws(unexpected.publish, /unexpected changes/);
  assert.equal(unexpected.calls.length, 1);
});

test('publishes a status-only approval without staging the unchanged translation file', (t) => {
  const { publish, calls } = scenario(t, { onlyValidation: true });
  publish();
  assert.deepEqual(calls.find((args) => args.includes('add')).slice(-3), [
    'add',
    '--',
    paths[1],
  ]);
});

test('accepts empty porcelain output for an empty or already-applied summary', (t) => {
  for (const rows of [[], [{ key: 'demoWidgetDone', language: 'en' }]]) {
    const { publish, calls, report, summaryPath } = scenario(t, {
      apply: false,
    });
    writeFileSync(summaryPath, JSON.stringify(rows));
    publish();
    assert.deepEqual(calls, [
      [
        'git',
        '--no-pager',
        'status',
        '--porcelain=v1',
        '-z',
        '--untracked-files=all',
        '--no-renames',
      ],
    ]);
    assert.match(report(), /No translation or review-status changes/);
  }
});

test('rejects porcelain output that is nonempty but missing the final NUL', (t) => {
  const { publish, calls } = scenario(t, { extraStatus: ` M ${paths[0]}` });
  assert.throws(publish, /Invalid Git status output/);
  assert.equal(calls.length, 1);
});

test('links to an existing same-day PR without changing it or its branch', (t) => {
  const { publish, calls, report } = scenario(t, {
    sameDay: [{ ...existingPr(19, branch), state: 'closed' }],
  });
  publish();
  assert.deepEqual(mutations(calls), []);
  const query = new URLSearchParams(
    calls
      .find(([program]) => program === 'gh')
      .at(-1)
      .split('?')[1],
  );
  assert.equal(query.get('state'), 'all');
  assert.equal(query.get('head'), `example:${branch}`);
  assert.ok(report().includes(`${repoUrl}/pull/19`));
});

test('avoids stacking a new draft when an older same-repo import PR is open', (t) => {
  const { publish, calls, report } = scenario(t, {
    open: [
      existingPr(20, branch, 'fork/polypbase'),
      existingPr(21, 'i18n/import-20261130'),
    ],
  });
  publish();
  assert.deepEqual(mutations(calls), []);
  assert.ok(report().includes(`${repoUrl}/pull/21`));
  assert.ok(!report().includes(`${repoUrl}/pull/20`));
});

test('leaves an orphaned dated branch untouched', (t) => {
  const { publish, calls } = scenario(t, { remoteBranch: true });
  assert.throws(publish, /already exists without a matching PR/);
  assert.deepEqual(mutations(calls), []);
});

test('does not publish from an outdated checkout of main', (t) => {
  const { publish, calls } = scenario(t, { remoteMain: head });
  assert.throws(publish, /no longer matches remote main/);
  assert.deepEqual(mutations(calls), []);
});

test('rejects publication on a non-main ref before running any commands', (t) => {
  const { publish, calls, env } = scenario(t);
  env.GITHUB_REF = 'refs/heads/MAIN';
  assert.throws(publish, /requires a main Actions run/);
  assert.deepEqual(calls, []);
});

test('rejects unexpected changes before querying GitHub or mutating Git', (t) => {
  for (const extraStatus of [
    '?? stray.txt\0',
    `M  ${paths[0]}\0`,
    ' M frontend/src/i18n/sections/index.ts\0',
  ]) {
    const { publish, calls } = scenario(t, { extraStatus });
    assert.throws(publish, /unexpected changes/);
    assert.equal(calls.length, 1);
  }
});

test('rejects invalid and private summary entries before publication', (t) => {
  for (const rows of [
    [{ key: fakeCorrection, language: 'ja' }],
    [{ key: 'demoWidgetDone', language: ['fr'] }],
    [{ key: 'demoWidgetHint', language: 'ja', correction: fakeCorrection }],
    [{ key: 'unknownFixtureKey', language: 'ja' }],
    Array(2).fill({ key: 'demoWidgetHint', language: 'ja' }),
  ]) {
    const { publish, calls, summaryPath, report } = scenario(t);
    writeFileSync(summaryPath, JSON.stringify(rows));
    assert.throws(
      publish,
      (error) =>
        /summary/i.test(error.message) &&
        !error.message.includes(fakeCorrection),
    );
    assert.deepEqual(calls, []);
    assert.ok(!report().includes(fakeCorrection));
  }
});

test('stops publication on failed discovery, validation, or branch creation', (t) => {
  for (const failAt of ['delta', 'api', 'python3', 'push']) {
    const { publish, calls } = scenario(t, { failAt });
    assert.throws(
      publish,
      (error) =>
        /delta check|Could not list pull requests|project validator|No existing branch was updated/.test(
          error.message,
        ) && !error.message.includes(fakeCorrection),
    );
    assert.equal(
      calls.some((args) => args.includes('push')),
      failAt === 'push',
    );
    assert.ok(!calls.some((args) => args.includes('create')));
  }
});

test('does not open a draft if the exact-head provenance could not be recorded', (t) => {
  const { publish, calls, report } = scenario(t, { failAt: 'provenance' });
  assert.throws(publish, /Could not record import provenance/);
  assert.ok(report().includes(`Created remote branch \`${branch}\``));
  assert.ok(!calls.some((args) => args.includes('create')));
});

test('reports the retained branch if draft creation fails after the push', (t) => {
  const { publish, calls, report } = scenario(t, { failAt: 'pr' });
  assert.throws(publish, /after pushing/);
  assert.ok(report().includes(`Created remote branch \`${branch}\``));
  assert.equal(calls.filter((args) => args.includes('push')).length, 1);
});

test('publishes a removal-only draft with repository usages and no catalog changes', (t) => {
  const fixture = scenario(t, { apply: false, removal: true });
  fixture.publish();
  const commit = fixture.calls.find((args) => args.includes('commit'));
  assert.ok(commit.includes('--allow-empty'));
  assert.ok(!fixture.calls.some((args) => args.includes('add')));
  const pr = fixture.calls.find((args) => args.includes('--draft'));
  const body = pr[pr.indexOf('--body') + 1];
  assert.match(body, /demoWidgetHint.*\(fr\).*src\/widget\.ts:1:/);
  assert.ok(!body.includes(fakeRemark));
  assert.ok(!body.includes(fakeCorrection));
});
