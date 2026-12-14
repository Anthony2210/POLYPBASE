import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const frontendDirectory = fileURLToPath(new URL('../', import.meta.url));
const catalogs = Object.fromEntries(
  ['fr', 'en', 'ja'].map((lang) => [
    lang,
    `backend/locale/${lang}/LC_MESSAGES/django.po`,
  ]),
);
const utf8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
const escapes = {
  a: '\x07',
  b: '\b',
  f: '\f',
  n: '\n',
  r: '\r',
  t: '\t',
  v: '\v',
  '\\': '\\',
  '"': '"',
  "'": "'",
  '?': '?',
};

// PO numeric escapes encode bytes, which may span several quoted fragments.
function quotedBytes(text, fail) {
  // biome-ignore lint/suspicious/noControlCharactersInRegex: PO strings forbid literal ASCII controls, even after a backslash.
  const quoted = /^"((?:[^"\\\x00-\x1f]|\\[^\x00-\x1f])*)"$/.exec(text);
  if (!quoted) fail('expected a double-quoted PO string');
  const tokens =
    quoted[1].match(/[^\\]+|\\(?:[0-7]{1,3}|x[0-9a-fA-F]+|.)/gsu) ?? [];
  return tokens.map((token) => {
    if (!token.startsWith('\\')) return Buffer.from(token);
    const escapeCode = token.slice(1);
    if (Object.hasOwn(escapes, escapeCode))
      return Buffer.from(escapes[escapeCode]);
    const code = escapeCode.startsWith('x')
      ? Number.parseInt(escapeCode.slice(1), 16)
      : Number.parseInt(escapeCode, 8);
    if (!Number.isInteger(code) || code > 255)
      fail(`invalid PO escape ${token}`);
    return Buffer.from([code]);
  });
}

function messageKey(context, msgid, plural, index) {
  // Separate namespaces keep arbitrary legacy msgids from colliding with tuples.
  if (plural !== undefined) {
    return `django:gettext-plural:${JSON.stringify([context, msgid, plural, index])}`;
  }
  if (context !== null) {
    return `django:gettext-context:${JSON.stringify([context, msgid])}`;
  }
  return `django:gettext:${msgid}`;
}

function parseCatalog(bytes, path) {
  const messages = new Map();
  if (bytes === undefined) return messages;
  const decode = (input, line) => {
    try {
      return utf8.decode(input);
    } catch (error) {
      throw new Error(`${path}:${line}: invalid UTF-8 in PO catalog`, {
        cause: error,
      });
    }
  };
  let entry;
  let fragments;
  let fuzzy = false;
  function flush() {
    if (!entry) return;
    const { line, context, msgid, plural, translations } = entry;
    if (!msgid) throw new Error(`${path}:${line}: msgctxt has no msgid`);
    if (!translations.size)
      throw new Error(`${path}:${line}: msgid has no msgstr`);
    if (!entry.fuzzy) {
      const source = decode(Buffer.concat(msgid), line);
      const scope = context ? decode(Buffer.concat(context), line) : null;
      const pluralSource = plural
        ? decode(Buffer.concat(plural), line)
        : undefined;
      for (const [index, translation] of translations) {
        const value = decode(
          Buffer.concat(translation.fragments),
          translation.line,
        );
        if (!source && scope === null && pluralSource === undefined) continue;
        const key = messageKey(scope, source, pluralSource, index);
        if (messages.has(key)) {
          throw new Error(
            `${path}:${line}: duplicate PO identity ${JSON.stringify(key)}`,
          );
        }
        messages.set(key, { line, value });
      }
    }
    entry = fragments = undefined;
  }

  for (const [index, rawLine] of decode(bytes, 1).split('\n').entries()) {
    const line = rawLine.replace(/^[ \t]+|[ \t\r]+$/g, '');
    const number = index + 1;
    const fail = (message) => {
      throw new Error(`${path}:${number}: ${message}`);
    };
    if (!line || line.startsWith('#')) {
      flush();
      if (line.startsWith('#,'))
        fuzzy ||= line
          .slice(2)
          .split(/[,\s]+/)
          .includes('fuzzy');
      if (!line || line.startsWith('#~')) fuzzy = false;
      continue;
    }
    const directive =
      /^(msgctxt|msgid|msgid_plural|msgstr(?:\[([0-9]+)\])?)[ \t]+(.*)$/s.exec(
        line,
      );
    const field = directive?.[1];
    if (field === 'msgctxt' || field === 'msgid') {
      if (field === 'msgctxt' || entry?.msgid) flush();
      if (!entry) {
        entry = { line: number, fuzzy, translations: new Map() };
        fuzzy = false;
      }
      if (field === 'msgctxt') fragments = entry.context = [];
      else {
        entry.line = number;
        fragments = entry.msgid = [];
      }
    } else if (field === 'msgid_plural') {
      if (!entry?.msgid || entry.plural || entry.translations.size)
        fail('msgid_plural must follow msgid and precede its translations');
      fragments = entry.plural = [];
    } else if (field?.startsWith('msgstr')) {
      const indexed = directive[2] !== undefined;
      if (!entry?.msgid || indexed !== Boolean(entry.plural))
        fail('msgstr must follow msgid and be indexed only for plurals');
      const slot = indexed ? Number(directive[2]) : null;
      if (indexed && !Number.isSafeInteger(slot)) fail('invalid plural index');
      if (entry.translations.has(slot)) fail(`duplicate ${field}`);
      fragments = [];
      entry.translations.set(slot, { fragments, line: number });
    } else if (line.startsWith('"')) {
      if (!fragments) fail('orphan PO string continuation');
    } else {
      fail('unsupported PO syntax; expected a message directive');
    }
    fragments.push(...quotedBytes(directive ? directive[3] : line, fail));
  }
  flush();
  return messages;
}

function readEntries(read) {
  const entries = new Map();
  // Visit French first so the primary location prefers FR, then EN, then JA.
  for (const [lang, path] of Object.entries(catalogs)) {
    for (const [key, { value, line }] of parseCatalog(read(path), path)) {
      if (!entries.has(key)) {
        entries.set(key, {
          key,
          path,
          line,
          values: {},
          locations: {},
        });
      }
      const entry = entries.get(key);
      entry.locations[lang] = { path, line };
      if (value) entry.values[lang] = value;
    }
  }
  return entries;
}

/** Compare exact-base and working-tree PO entries without inferring translations from source IDs. */
export function readDjangoGlossaryEntries(base, directory = frontendDirectory) {
  const root = resolve(directory, '..');
  const git = (...args) =>
    execFileSync('git', ['--no-pager', ...args], { cwd: root });
  const commit = git(
    'rev-parse',
    '--verify',
    '--end-of-options',
    `${base}^{commit}`,
  )
    .toString()
    .trim();
  const basePaths = new Set(
    git(
      'ls-tree',
      '-r',
      '-z',
      '--name-only',
      commit,
      '--',
      ...Object.values(catalogs),
    )
      .toString()
      .split('\0'),
  );
  const before = readEntries((path) =>
    basePaths.has(path)
      ? git('cat-file', 'blob', `${commit}:${path}`)
      : undefined,
  );
  const current = readEntries((path) => {
    try {
      return readFileSync(resolve(root, path));
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
      return undefined;
    }
  });
  return { before, current };
}
