import assert from 'node:assert/strict';

import { execFileSync, spawnSync } from 'node:child_process';

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';

import { tmpdir } from 'node:os';

import { join } from 'node:path';

import { fileURLToPath } from 'node:url';

import test from 'node:test';

import { bannedPhrases } from './i18n-copy-banned-phrases.mjs';

import {
  changedKeys,
  formatIssue,
  formatSummary,
  HELP_KEY_SUFFIXES,
  isHelpKey,
  LABEL_LIMIT,
  HELP_LIMIT,
  lengthLimit,
  lintAll,
  lintBannedPhrases,
  lintChanged,
  lintEntry,
  lintLanguages,
  lintLength,
  lintMiddleDot,
  lintPlaceholders,
  placeholderNames,
} from './check-i18n-copy.mjs';

import {
  frontendDirectory,
  parseSections,
  sectionsDirectory,
  sha256,
  statusDirectory,
} from './i18n-sections.mjs';

const scriptPath = fileURLToPath(
  new URL('./check-i18n-copy.mjs', import.meta.url),
);

const pathOf = (name) => `${sectionsDirectory}/${name}`;

const statusPath = (slug) => `${statusDirectory}/${slug}.json`;

const values = { fr: 'Café {x}', en: 'Coffee {x}', ja: 'コーヒー {x}' };

const statuses = (copy, en = 'validated', ja = 'validated') => {
  const record = (source, status, reviewer) => ({
    status,
    source_sha256: sha256(copy[source]),
    ...(status === 'validated' ? { reviewer } : {}),
  });
  return {
    fr: record('fr', 'validated', 'french-reviewer'),
    en: record('fr', en, 'english-reviewer'),
    ...(Object.hasOwn(copy, 'ja')
      ? { ja: record('en', ja, 'japanese-reviewer') }
      : {}),
  };
};

const section = (
  slug,
  entries,
  reviews = Object.fromEntries(
    Object.entries(entries).map(([key, copy]) => [key, statuses(copy)]),
  ),
  exportName = slug,
) =>
  new Map([
    [
      pathOf(`${slug}.ts`),
      `export const ${exportName} = ${JSON.stringify(entries, null, 2)};\n`,
    ],
    [statusPath(slug), JSON.stringify(reviews)],
  ]);

const inventoryOf = (entries, slug = 'labels') =>
  parseSections(section(slug, entries));

const entry = (key, copy) => ({ key, values: copy });

function withTemporaryDirectory(callback) {
  const directory = mkdtempSync(join(tmpdir(), 'polypbase-i18n-copy-'));
  try {
    return callback(directory);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

function writeSectionFiles(directory, files) {
  mkdirSync(join(directory, sectionsDirectory), { recursive: true });
  mkdirSync(join(directory, statusDirectory), { recursive: true });
  for (const [file, source] of files)
    writeFileSync(join(directory, file), source);
}

test('keys are classified as help text by role suffix, everything else is a label', () => {
  for (const suffix of HELP_KEY_SUFFIXES)
    assert.ok(isHelpKey(`someKey${suffix}`), suffix);
  assert.ok(isHelpKey('csvReceiptHelp'));
  assert.ok(!isHelpKey('zoneLabel'));
  assert.ok(!isHelpKey('createBoxClose'));
  assert.equal(lengthLimit('zoneLabel'), LABEL_LIMIT);
  assert.equal(lengthLimit('shareWorkspaceHelp'), HELP_LIMIT);
  assert.equal(LABEL_LIMIT, 60);
  assert.equal(HELP_LIMIT, 140);
});

test('length rule flags labels over 60 and help text over 140, boundaries pass', () => {
  const long = (n) => ({
    fr: 'a'.repeat(n),
    en: 'b'.repeat(n),
    ja: 'c'.repeat(n),
  });
  assert.deepEqual(lintLength(entry('zoneLabel', long(60))), []);
  const labelIssues = lintLength(entry('zoneLabel', long(61)));
  assert.equal(labelIssues.length, 3);
  assert.ok(labelIssues.every((issue) => issue.rule === 'length'));
  assert.match(labelIssues[0].hint, /61 chars exceeds the 60-char label limit/);
  assert.deepEqual(lintLength(entry('zoneHelp', long(140))), []);
  const helpIssues = lintLength(entry('zoneHelp', long(141)));
  assert.equal(helpIssues.length, 3);
  assert.match(
    helpIssues[0].hint,
    /141 chars exceeds the 140-char help text limit/,
  );
});

test('banned phrase data file stays well-formed and extensible', () => {
  assert.ok(bannedPhrases.length >= 7);
  for (const { phrase, languages, why } of bannedPhrases) {
    assert.ok(phrase && phrase === phrase.toLowerCase(), phrase);
    assert.ok(typeof why === 'string' && why.length > 0, phrase);
    if (languages)
      for (const language of languages)
        assert.ok(['fr', 'en', 'ja'].includes(language), phrase);
  }
});

test('banned phrases flag the matching language, case-insensitively, with typographic apostrophes', () => {
  const cases = [
    ['fr', 'N’hésitez pas à revenir plus tard.', "n'hésitez pas"],
    ['fr', 'En toute simplicité, cliquez ici.', 'en toute simplicité'],
    [
      'fr',
      'Veuillez noter que le relevé est enregistré.',
      'veuillez noter que',
    ],
    ['en', 'Feel free to ask questions.', 'feel free to'],
    ['en', 'Please note that the box is archived.', 'please note that'],
    ['en', 'A seamless experience awaits.', 'seamless'],
    ['en', 'It syncs effortlessly.', 'effortlessly'],
    [
      'en',
      'Downloads remain subject to institution permissions.',
      'subject to',
    ],
    ['fr', 'Les téléchargements restent soumis aux autorisations.', 'soumis'],
  ];
  for (const [language, text, phrase] of cases) {
    const copy = { fr: 'Sûr', en: 'Safe', ja: '安全' };
    copy[language] = text;
    const issues = lintBannedPhrases(entry('someKey', copy));
    assert.equal(issues.length, 1, `${language}: ${text}`);
    assert.equal(issues[0].rule, 'banned-phrase');
    assert.equal(issues[0].language, language);
    assert.match(issues[0].hint, new RegExp(`"${phrase}"`));
  }
});

test('banned phrases do not fire in another language or inside a larger word', () => {
  assert.deepEqual(
    lintBannedPhrases(
      entry('someKey', {
        fr: 'Seamless integration',
        en: 'Intégration',
        ja: '統合',
      }),
    ),
    [],
  );
  assert.deepEqual(
    lintBannedPhrases(
      entry('someKey', { fr: 'Sûr', en: 'Seamlessly crafted', ja: '安全' }),
    ),
    [],
  );
  assert.deepEqual(lintBannedPhrases(entry('someKey', values)), []);
});

test('middle-dot rule flags U+00B7 in any language', () => {
  const issues = lintMiddleDot(
    entry('roleLabel', { fr: 'Lecteur·rice', en: 'Reader', ja: '読者' }),
  );
  assert.equal(issues.length, 1);
  assert.equal(issues[0].rule, 'middle-dot');
  assert.equal(issues[0].language, 'fr');
  assert.match(issues[0].hint, /U\+00B7/);
  assert.deepEqual(lintMiddleDot(entry('roleLabel', values)), []);
});

test('missing-language rule is a hard error only when asked, and lists each missing language', () => {
  const partial = entry('newKey', { fr: 'Nouveau', en: 'New' });
  const hard = lintLanguages(partial, 'error');
  assert.deepEqual(
    hard.map(({ language, rule, severity }) => ({ language, rule, severity })),
    [{ language: 'ja', rule: 'missing-language', severity: 'error' }],
  );
  assert.equal(lintLanguages(partial, 'warning')[0].severity, 'warning');
  assert.deepEqual(lintLanguages(entry('full', values)), []);
});

test('placeholders rule compares the sorted placeholder multiset with fr', () => {
  assert.deepEqual(placeholderNames('Déplacé vers {zone} le {date}'), [
    '{date}',
    '{zone}',
  ]);
  const mismatched = entry('moveHelp', {
    fr: 'Déplacé vers {zone} le {date}',
    en: 'Moved to {zone}',
    ja: '移動しました',
  });
  const issues = lintPlaceholders(mismatched, 'error');
  assert.equal(issues.length, 2);
  assert.ok(issues.every((issue) => issue.rule === 'placeholders'));
  assert.match(
    issues.find((i) => i.language === 'en').hint,
    /\[\{zone\}\] differ from fr \[\{date\}, \{zone\}\]/,
  );
  assert.deepEqual(lintPlaceholders(entry('ok', values)), []);
});

test('lintEntry combines every rule and keeps only warnings for non-new keys', () => {
  const dirty = entry('shareHelp', {
    fr: `N’hésitez pas · ${'a'.repeat(130)}`,
    en: `Feel free to ${'b'.repeat(130)}`,
  });
  const warnings = lintEntry(dirty);
  assert.ok(
    warnings.some((i) => i.rule === 'banned-phrase' && i.language === 'fr'),
  );
  assert.ok(
    warnings.some((i) => i.rule === 'banned-phrase' && i.language === 'en'),
  );
  assert.ok(warnings.some((i) => i.rule === 'middle-dot'));
  assert.ok(warnings.some((i) => i.rule === 'length'));
  assert.ok(
    warnings.some(
      (i) => i.rule === 'missing-language' && i.severity === 'warning',
    ),
  );
  const hard = lintEntry(dirty, { hard: true });
  assert.ok(
    hard.some((i) => i.rule === 'missing-language' && i.severity === 'error'),
  );
  assert.deepEqual(lintEntry(entry('clean', values)), []);
});

test('changedKeys keeps new and changed keys only, with the isNew flag', () => {
  const previous = inventoryOf({
    coffee: values,
    tea: { fr: 'Thé', en: 'Tea' },
    removed: values,
  });
  const current = inventoryOf({
    coffee: { ...values, en: 'Coffee {x} again' },
    tea: { fr: 'Thé', en: 'Tea' },
    added: values,
  });
  const changed = changedKeys(previous.entries, current.entries);
  assert.deepEqual([...changed.keys()].sort(), ['added', 'coffee']);
  assert.equal(changed.get('added').isNew, true);
  assert.equal(changed.get('coffee').isNew, false);
  assert.equal(changed.get('coffee').entry.values.en, 'Coffee {x} again');
});

test('delta lints only new or changed keys versus the origin/main merge base', () =>
  withTemporaryDirectory((root) => {
    const git = (...args) =>
      execFileSync('git', ['--no-pager', ...args], {
        cwd: root,
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
      }).trim();
    const directory = join(root, 'frontend');
    const write = (entries) =>
      writeSectionFiles(directory, section('labels', entries));
    const commit = (message) => {
      git('add', '--', 'frontend');
      git('-c', 'commit.gpgSign=false', 'commit', '-qm', message);
      return git('rev-parse', 'HEAD');
    };
    git('init', '-q');
    git('config', 'user.name', 'Synthetic Reviewer');
    git('config', 'user.email', 'reviewer@example.test');
    mkdirSync(join(root, 'no-hooks'));
    git('config', 'core.hooksPath', 'no-hooks');

    const longLabel = {
      fr: 'é'.repeat(80),
      en: 'e'.repeat(80),
      ja: 'j'.repeat(80),
    };
    const baseline = {
      coffee: values,
      tea: { fr: 'Thé', en: 'Tea' },
      legacyLongLabel: longLabel,
    };
    write(baseline);
    writeFileSync(
      join(directory, 'src', 'i18n', 'key-retirements.json'),
      JSON.stringify({ version: 1, keys: {}, removalFingerprints: {} }),
    );
    const fork = commit('baseline');

    const mainCopy = { ...baseline, coffee: { ...values, en: 'Main {x}' } };
    write(mainCopy);
    git('update-ref', 'refs/remotes/origin/main', commit('advance main'));
    git('checkout', '--detach', '-q', fork);

    const feature = {
      coffee: { ...values, en: 'Feature {x}' },
      tea: { fr: 'Thé', en: 'Tea blend' },
      legacyLongLabel: longLabel,
      newMissingJa: { fr: 'Nouveau', en: 'New' },
      newLongHelp: {
        fr: 'a'.repeat(150),
        en: 'b'.repeat(150),
        ja: 'c'.repeat(150),
      },
    };
    write(feature);

    const { base, changed, issues } = lintChanged({ directory });
    assert.equal(base, fork);
    assert.deepEqual([...changed.keys()].sort(), [
      'coffee',
      'newLongHelp',
      'newMissingJa',
      'tea',
    ]);
    assert.equal(changed.get('newMissingJa').isNew, true);
    assert.equal(changed.get('coffee').isNew, false);

    // Unchanged keys are not linted, even when they would violate a rule.
    assert.ok(!issues.some((issue) => issue.key === 'legacyLongLabel'));

    const newKeyErrors = issues.filter((issue) => issue.key === 'newMissingJa');
    assert.deepEqual(
      newKeyErrors.map(({ language, rule, severity }) => ({
        language,
        rule,
        severity,
      })),
      [{ language: 'ja', rule: 'missing-language', severity: 'error' }],
    );
    // A changed but existing key without JA stays a warning, not a hard error.
    const teaIssues = issues.filter((issue) => issue.key === 'tea');
    assert.deepEqual(
      teaIssues.map(({ rule, severity }) => ({ rule, severity })),
      [{ rule: 'missing-language', severity: 'warning' }],
    );
    // New help text over 140 chars is a length warning in every language.
    assert.deepEqual(
      issues
        .filter((issue) => issue.key === 'newLongHelp')
        .map(({ language, rule }) => ({ language, rule })),
      [
        { language: 'fr', rule: 'length' },
        { language: 'en', rule: 'length' },
        { language: 'ja', rule: 'length' },
      ],
    );
    // Coffee only changed its EN value: no rule fires on it.
    assert.ok(!issues.some((issue) => issue.key === 'coffee'));
  }));

test('delta against origin/main on the real catalog reports no hard errors', () => {
  const { changed, issues } = lintChanged();
  assert.ok(changed.size >= 0);
  assert.deepEqual(
    issues.filter((issue) => issue.severity === 'error'),
    [],
  );
});

test('--all lints the whole catalog and summarizes counts per rule', () => {
  const { inventory, issues } = lintAll();
  assert.ok(inventory.entries.size > 0);
  for (const issue of issues)
    assert.ok(inventory.entries.has(issue.key), issue.key);
  const summary = formatSummary('i18n copy lint --all', issues);
  assert.match(
    summary,
    /^i18n copy lint --all: \d+ issues \(length: \d+, banned-phrase: \d+, middle-dot: \d+, missing-language: \d+, placeholders: \d+\)$/,
  );
  for (const issue of issues.slice(0, 50))
    assert.match(
      formatIssue(issue),
      /^src\/i18n\/sections\/[a-z-]+\.ts:\d+: [a-zA-Z0-9]+\.(fr|en|ja) (length|banned-phrase|middle-dot|missing-language|placeholders) \(warning\): .+$/,
    );
});

test('CLI --all exits 0 and prints one line per issue plus the summary', () => {
  const result = spawnSync(process.execPath, [scriptPath, '--all'], {
    cwd: frontendDirectory,
    encoding: 'utf8',
  });
  assert.equal(result.status, 0, result.stderr);
  const lines = result.stdout.trim().split('\n');
  const summary = lines[lines.length - 1];
  assert.match(
    summary,
    /^i18n copy lint --all: \d+ keys: \d+ issues \(length: \d+, banned-phrase: \d+, middle-dot: \d+, missing-language: \d+, placeholders: \d+\)$/,
  );
  assert.ok(lines.length > 1);
  for (const line of lines.slice(0, -1))
    assert.match(
      line,
      /^src\/i18n\/sections\/[a-z-]+\.ts:\d+: [a-zA-Z0-9]+\.(fr|en|ja) [a-z-]+ \((warning|error)\): .+$/,
    );
});

test('CLI delta mode exits 0 on warnings and rejects unknown arguments', () => {
  const delta = spawnSync(process.execPath, [scriptPath], {
    cwd: frontendDirectory,
    encoding: 'utf8',
  });
  assert.equal(delta.status, 0, delta.stderr);
  assert.match(
    delta.stdout,
    /i18n copy lint \(delta vs [0-9a-f]{40}\): \d+ changed keys: \d+ issues/,
  );
  const bad = spawnSync(process.execPath, [scriptPath, '--nope'], {
    cwd: frontendDirectory,
    encoding: 'utf8',
  });
  assert.equal(bad.status, 1);
  assert.match(bad.stderr, /Usage: check-i18n-copy\.mjs \[--all\]/);
});
