import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { frontendDirectory } from './i18n-sections.mjs';

export const duplicateExceptionsPath = 'src/i18n/duplicate-exceptions.json';

const keyPattern = /^[A-Za-z][A-Za-z0-9_]*$/;

function isPlainObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function assertExactFields(value, expected, label) {
  if (!isPlainObject(value)) throw new Error(`${label}: expected an object`);
  for (const field of expected) {
    if (!Object.hasOwn(value, field))
      throw new Error(`${label}: missing ${field}`);
  }
  for (const field of Object.keys(value)) {
    if (!expected.includes(field))
      throw new Error(`${label}: unexpected ${field}`);
  }
}

export function parseDuplicateExceptions(
  source,
  path = duplicateExceptionsPath,
) {
  let data;
  try {
    data = JSON.parse(source);
  } catch (error) {
    throw new Error(`${path}: invalid JSON: ${error.message}`, {
      cause: error,
    });
  }
  assertExactFields(data, ['version', 'groups'], path);
  if (data.version !== 1)
    throw new Error(`${path}: unsupported duplicate exceptions schema version`);
  if (!Array.isArray(data.groups))
    throw new Error(`${path}: groups must be an array`);

  const seenKeys = new Set();
  const groups = [];
  for (let index = 0; index < data.groups.length; index++) {
    const group = data.groups[index];
    const label = `${path}: groups[${index}]`;
    assertExactFields(group, ['keys', 'reason'], label);
    if (!Array.isArray(group.keys) || group.keys.length < 2)
      throw new Error(`${label}: keys must list at least two translation keys`);
    for (const key of group.keys) {
      if (typeof key !== 'string' || !keyPattern.test(key))
        throw new Error(`${label}: invalid key ${JSON.stringify(key)}`);
      if (seenKeys.has(key))
        throw new Error(
          `${label}: key ${key} is already listed in an exception`,
        );
      seenKeys.add(key);
    }
    const sorted = [...group.keys].sort();
    if (group.keys.some((key, i) => key !== sorted[i]))
      throw new Error(`${label}: keys must be sorted alphabetically`);
    if (
      typeof group.reason !== 'string' ||
      !group.reason.trim() ||
      /[\r\n]/.test(group.reason)
    ) {
      throw new Error(
        `${label}: reason must be a non-empty single-line string`,
      );
    }
    groups.push({ keys: sorted, reason: group.reason });
  }
  return { version: 1, groups };
}

export function readDuplicateExceptions(directory = frontendDirectory) {
  const source = readFileSync(
    resolve(directory, duplicateExceptionsPath),
    'utf8',
  );
  return parseDuplicateExceptions(source, duplicateExceptionsPath);
}

/** Normalize text for duplicate detection only (NFC, trimmed, collapsed whitespace; case kept). */
export function normalizeDuplicateText(value) {
  return value
    .normalize('NFC')
    .trim()
    .replace(/[\s\u00a0\u202f]+/g, ' ');
}

function duplicatePairKey(values) {
  return JSON.stringify([
    normalizeDuplicateText(values.fr),
    normalizeDuplicateText(values.en),
  ]);
}

/** Group entries sharing normalized FR and EN values (size >= 2). */
export function findDuplicateGroups(inventory) {
  const byPair = new Map();
  for (const entry of inventory.entries.values()) {
    const pairKey = duplicatePairKey(entry.values);
    const list = byPair.get(pairKey) ?? [];
    list.push(entry);
    byPair.set(pairKey, list);
  }
  return [...byPair.values()]
    .filter((entries) => entries.length > 1)
    .map((entries) => {
      const sorted = [...entries].sort((a, b) =>
        a.key < b.key ? -1 : a.key > b.key ? 1 : 0,
      );
      return {
        fr: sorted[0].values.fr,
        en: sorted[0].values.en,
        keys: sorted.map((entry) => entry.key),
        entries: sorted,
      };
    })
    .sort((a, b) =>
      a.keys[0] < b.keys[0] ? -1 : a.keys[0] > b.keys[0] ? 1 : 0,
    );
}

/** Fail on any undeclared FR+EN duplicate or stale exception entry. */
export function checkDuplicates(
  inventory,
  exceptions,
  path = duplicateExceptionsPath,
) {
  const errors = [];
  const actualGroups = findDuplicateGroups(inventory);
  const actualBySignature = new Map(
    actualGroups.map((group) => [group.keys.join('\0'), group]),
  );
  const exceptionsBySignature = new Map();
  const exceptionsByKey = new Map();

  for (const group of exceptions.groups) {
    const signature = group.keys.join('\0');
    exceptionsBySignature.set(signature, group);
    for (const key of group.keys) exceptionsByKey.set(key, group);

    const missing = group.keys.filter((key) => !inventory.entries.has(key));
    if (missing.length) {
      errors.push(
        `${path}: stale exception [${group.keys.join(', ')}]: ${missing.join(', ')} not in catalog; update or remove this exception`,
      );
      continue;
    }
    const pairs = new Set(
      group.keys.map((key) =>
        duplicatePairKey(inventory.entries.get(key).values),
      ),
    );
    if (pairs.size > 1) {
      errors.push(
        `${path}: stale exception [${group.keys.join(', ')}]: FR/EN values no longer match; update or remove this exception`,
      );
      continue;
    }
    if (!actualBySignature.has(signature)) {
      const actual = actualGroups.find((candidate) =>
        group.keys.every((key) => candidate.keys.includes(key)),
      );
      if (!actual) {
        errors.push(
          `${path}: stale exception [${group.keys.join(', ')}]: keys no longer form a duplicate group; remove this exception`,
        );
      }
    }
  }

  for (const group of actualGroups) {
    const signature = group.keys.join('\0');
    if (exceptionsBySignature.has(signature)) continue;
    const matchedException = group.keys
      .map((key) => exceptionsByKey.get(key))
      .find(Boolean);
    const pairLabel = `${JSON.stringify(group.fr)} / ${JSON.stringify(group.en)}`;
    if (matchedException) {
      const declared = new Set(matchedException.keys);
      const undeclared = group.keys.filter((key) => !declared.has(key));
      if (undeclared.length) {
        errors.push(
          `duplicate FR+EN (${pairLabel}): undeclared key(s) ${undeclared.join(', ')} duplicate existing [${matchedException.keys.join(', ')}]; reuse an existing key (search with \`npm run i18n:find\`) or update ${path} with a one-line reason`,
        );
        continue;
      }
    }
    errors.push(
      `duplicate FR+EN (${pairLabel}): [${group.keys.join(', ')}]; reuse an existing key (search with \`npm run i18n:find\`) or declare a deliberate exception with a one-line reason in ${path}`,
    );
  }

  return errors;
}
