import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { readDjangoGlossaryEntries } from './i18n-glossary-django.mjs';

const catalogPath = (lang) => `backend/locale/${lang}/LC_MESSAGES/django.po`;
const key = (msgid) => `django:gettext:${msgid}`;

function createCatalogFixture(t) {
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
  const commit = () => {
    git('add', '--', 'backend');
    return git(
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
  };
  return { frontend, git, write, commit };
}

test('unions the PO inputs separately at the exact base and in the worktree', (t) => {
  const { frontend, git, write, commit } = createCatalogFixture(t);
  write(
    'fr',
    'msgid "Label"\nmsgstr "Avant"\n\nmsgid "Removed"\nmsgstr "Retiré"\n',
  );
  write(
    'en',
    'msgid "Label"\nmsgstr "Before"\n\nmsgid "Base only"\nmsgstr "Old translation"\n',
  );
  const base = commit();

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

msgid "Blank in French"
msgstr ""
`.replaceAll('\n', '\r\n'),
  );
  write(
    'en',
    'msgid "Label"\nmsgstr "After"\n\nmsgid "Only in English"\nmsgstr "Index"\n',
  );
  git('add', '--', 'backend');
  write(
    'en',
    'msgid "Label"\nmsgstr "Worktree"\n\nmsgid "Only in English"\nmsgstr "English translation"\n\nmsgid "Blank in French"\nmsgstr "Explicit English translation"\n',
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
      'Blank in French',
      'Only in English',
      'Only in Japanese',
      'Untranslated',
    ].map(key),
  );
  assert.deepEqual(current.get(key('Only in English')), {
    key: key('Only in English'),
    path: catalogPath('en'),
    line: 4,
    values: { en: 'English translation' },
    locations: { en: { path: catalogPath('en'), line: 4 } },
  });
  assert.deepEqual(current.get(key('Only in Japanese')), {
    key: key('Only in Japanese'),
    path: catalogPath('ja'),
    line: 8,
    values: { ja: '日本語の翻訳' },
    locations: { ja: { path: catalogPath('ja'), line: 8 } },
  });
  assert.deepEqual(current.get(key('Untranslated')).values, {});
  assert.deepEqual(current.get(key('Blank in French')).values, {
    en: 'Explicit English translation',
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

test('keeps context and plural identities separate and aligns explicit indexes', (t) => {
  const { frontend, write, commit } = createCatalogFixture(t);
  write(
    'fr',
    String.raw`msgid "Item"
msgstr "Élément"
msgctxt ""
msgid "Item"
msgstr "Article"
msgctxt ""
"menu:"
"\"action\""
msgid "Item"
msgstr "Entrée"
msgctxt "menu:another"
msgid "Item"
msgstr "Objet"

msgid "Item"
msgid_plural "Items"
msgstr[0] "Pièce"
msgstr[1] ""
msgstr[2] "Pièces"

msgctxt "menu:\"action\""
msgid "Item"
msgid_plural ""
"Item "
"choices"
msgstr[0] "Choix"
`,
  );
  write(
    'en',
    String.raw`msgctxt "menu:\"action\""
msgid "Item"
msgstr "Menu item"

msgid "Item"
msgid_plural "Items"
msgstr[2] ""
msgstr[1] ""
"Many "
"items"
msgstr[0] "One item"

msgctxt "menu:\"action\""
msgid "Item"
msgid_plural "Item choices"
msgstr[0] "One choice"
msgstr[1] "Many choices"
`,
  );
  write(
    'ja',
    `msgid "Item"
msgid_plural "Items"
msgstr[0] "項目"
msgstr[3] "複数"

msgid "Item"
msgid_plural "Different items"
msgstr[0] "別項目"
`,
  );
  const { before, current } = readDjangoGlossaryEntries(commit(), frontend);
  for (const snapshot of [before, current]) {
    assert.deepEqual(
      Object.fromEntries(
        [...snapshot].map(([id, entry]) => [id, entry.values]),
      ),
      {
        'django:gettext:Item': { fr: 'Élément' },
        'django:gettext-context:["","Item"]': { fr: 'Article' },
        'django:gettext-context:["menu:\\"action\\"","Item"]': {
          fr: 'Entrée',
          en: 'Menu item',
        },
        'django:gettext-context:["menu:another","Item"]': { fr: 'Objet' },
        'django:gettext-plural:[null,"Item","Items",0]': {
          fr: 'Pièce',
          en: 'One item',
          ja: '項目',
        },
        'django:gettext-plural:[null,"Item","Items",1]': { en: 'Many items' },
        'django:gettext-plural:[null,"Item","Items",2]': { fr: 'Pièces' },
        'django:gettext-plural:[null,"Item","Items",3]': { ja: '複数' },
        'django:gettext-plural:["menu:\\"action\\"","Item","Item choices",0]': {
          fr: 'Choix',
          en: 'One choice',
        },
        'django:gettext-plural:["menu:\\"action\\"","Item","Item choices",1]': {
          en: 'Many choices',
        },
        'django:gettext-plural:[null,"Item","Different items",0]': {
          ja: '別項目',
        },
      },
    );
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
    assert.equal(pending.values.fr, undefined);
    assert.equal(pending.values.en, 'Needs review');
    assert.equal(pending.path, catalogPath('en'));
    assert.equal(pending.line, pending.locations.en.line);
  }
});
