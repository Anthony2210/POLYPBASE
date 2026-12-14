import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { readDjangoGlossaryEntries } from './i18n-glossary-django.mjs';

const catalogPath = (lang) => `backend/locale/${lang}/LC_MESSAGES/django.po`;
const key = (msgid) => `django:gettext:${msgid}`;

test('unions the PO inputs separately at the exact base and in the worktree', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'polypbase-glossary-po-'));
  t.after(() => rmSync(root, { force: true, recursive: true }));
  const frontend = join(root, 'frontend');
  mkdirSync(frontend);
  const git = (...args) =>
    execFileSync('git', ['--no-pager', '-c', 'core.autocrlf=false', ...args], {
      cwd: root,
    })
      .toString()
      .trim();
  const write = (lang, text) => {
    const path = join(root, catalogPath(lang));
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, text);
  };
  git('init', '--quiet');
  write(
    'fr',
    'msgid "Label"\nmsgstr "Avant"\n\nmsgid "Removed"\nmsgstr "Retiré"\n',
  );
  write(
    'en',
    'msgid "Label"\nmsgstr "Before"\n\nmsgid "Base only"\nmsgstr "Old translation"\n',
  );
  git('add', '--', 'backend');
  const base = git(
    '-c',
    'user.name=Test',
    '-c',
    'user.email=test@example.invalid',
    '-c',
    'commit.gpgsign=false',
    'commit-tree',
    git('write-tree'),
    '-m',
    'Fixture base',
  );

  write(
    'fr',
    String.raw`msgid ""
msgstr ""
"Language: fr\n"

#, fuzzy, python-format
#| msgid "Previous"
msgid "Fuzzy"
msgstr "Not active"

#~ msgid "Obsolete"
#~ msgstr "Not active"

msgid "Label"
msgstr "Après"
#: example.py:3
msgid ""
"Long "
"label"
msgstr ""
"\303"
"\251tiquette \"longue\"\n"
"suite"
msgid "New"
msgstr "Nouveau"
`.replaceAll('\n', '\r\n'),
  );
  write(
    'en',
    'msgid "Label"\nmsgstr "After"\n\nmsgid "Only in English"\nmsgstr "Index"\n',
  );
  git('add', '--', 'backend');
  write(
    'en',
    'msgid "Label"\nmsgstr "Worktree"\n\nmsgid "Only in English"\nmsgstr "English translation"\n',
  );
  write(
    'ja',
    '#, fuzzy\nmsgid "Label"\nmsgstr "未確認"\n\nmsgid "Long label"\nmsgstr "長いラベル"\n\nmsgid "Only in Japanese"\nmsgstr "日本語の翻訳"\n\nmsgid "Untranslated"\nmsgstr ""\n',
  );

  const { before, current } = readDjangoGlossaryEntries(base, frontend);
  assert.deepEqual(
    [...before.keys()],
    ['Label', 'Removed', 'Base only'].map(key),
  );
  assert.deepEqual(before.get(key('Base only')).values, {
    fr: 'Base only',
    en: 'Old translation',
  });
  assert.deepEqual(before.get(key('Label')).values, {
    fr: 'Avant',
    en: 'Before',
  });
  assert.deepEqual(
    [...current.keys()],
    [
      'Label',
      'Long label',
      'New',
      'Only in English',
      'Only in Japanese',
      'Untranslated',
    ].map(key),
  );
  assert.deepEqual(current.get(key('Only in English')), {
    key: key('Only in English'),
    path: catalogPath('en'),
    line: 4,
    values: { fr: 'Only in English', en: 'English translation' },
    locations: { en: { path: catalogPath('en'), line: 4 } },
  });
  assert.deepEqual(current.get(key('Only in Japanese')), {
    key: key('Only in Japanese'),
    path: catalogPath('ja'),
    line: 8,
    values: { fr: 'Only in Japanese', ja: '日本語の翻訳' },
    locations: { ja: { path: catalogPath('ja'), line: 8 } },
  });
  assert.deepEqual(current.get(key('Untranslated')).values, {
    fr: 'Untranslated',
  });
  assert.deepEqual(current.get(key('Label')).values, {
    fr: 'Après',
    en: 'Worktree',
  });
  assert.deepEqual(current.get(key('Long label')), {
    key: key('Long label'),
    path: catalogPath('fr'),
    line: 16,
    values: { fr: 'étiquette "longue"\nsuite', ja: '長いラベル' },
    locations: {
      fr: { path: catalogPath('fr'), line: 16 },
      ja: { path: catalogPath('ja'), line: 5 },
    },
  });

  for (const [invalid, message] of [
    ['"raw\tcontrol"', 'expected a double-quoted PO string'],
    ['"backslash\\\tcontrol"', 'expected a double-quoted PO string'],
    ['"embedded "quote"', 'expected a double-quoted PO string'],
    [String.raw`"\400"`, 'invalid PO escape'],
    ['"\\\u2028"', 'invalid PO escape'],
  ]) {
    write('fr', `msgid "Label"\nmsgstr ${invalid}\n`);
    assert.throws(() => readDjangoGlossaryEntries(base, frontend), {
      message: new RegExp(
        `^${catalogPath('fr').replaceAll('.', '\\.')}:2: ${message}`,
      ),
    });
  }
});

test('reads the repository runtime Django PO inventory from HEAD and the worktree', () => {
  const { before, current } = readDjangoGlossaryEntries('HEAD');
  for (const snapshot of [before, current]) {
    const label = snapshot.get(key('No Box matches the given query.'));
    assert.ok(
      label,
      'expected a Django message keyed by its French catalog msgid',
    );
    assert.equal(label.path, catalogPath('fr'));
    assert.ok(label.line > 1);
    assert.ok(label.values.fr);
    assert.ok(snapshot.size > 1);
    assert.ok(!snapshot.has(key('')));
    const pending = snapshot.get(key('À vérifier'));
    assert.ok(pending);
    assert.equal(pending.values.fr, 'À vérifier');
    assert.equal(pending.values.en, 'Pending');
    assert.equal(pending.path, catalogPath('en'));
    assert.equal(pending.line, pending.locations.en.line);
  }
});
