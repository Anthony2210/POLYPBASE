import { resolve } from 'node:path';

import { fileURLToPath } from 'node:url';

import { bannedPhrases } from './i18n-copy-banned-phrases.mjs';

import { readMergeBase } from './check-i18n-sections.mjs';

import {
  analyzeRetirements,
  readRetirements,
} from './i18n-key-retirements.mjs';
import { frontendDirectory, readSections } from './i18n-sections.mjs';

// Copy lint for user-facing i18n text. Warns about copy that looks AI-written
// or breaks consistency; only hard errors fail. See
// docs/reference/terminology-i18n.md#copy-lint.

export const LANGUAGES = ['fr', 'en', 'ja'];

export const LABEL_LIMIT = 60;

export const HELP_LIMIT = 140;

// Keys are named <section><noun><role suffix>; the role suffix tells labels
// (Title, Label, Placeholder, buttons, plain nouns) from running help text.
export const HELP_KEY_SUFFIXES = [
  'Help',
  'Hint',
  'Description',
  'Tooltip',
  'Note',
  'Notes',
  'Message',
  'Intro',
  'Summary',
  'Text',
  'Warning',
  'Error',
  'Forbidden',
  'Empty',
  'Banner',
  'Notice',
  'Info',
  'Caption',
  'Details',
];

export const RULE_IDS = [
  'length',
  'banned-phrase',
  'middle-dot',
  'missing-language',
  'placeholders',
];

export const MIDDLE_DOT = '·';

export function isHelpKey(key) {
  return HELP_KEY_SUFFIXES.some((suffix) => key.endsWith(suffix));
}

export function lengthLimit(key) {
  return isHelpKey(key) ? HELP_LIMIT : LABEL_LIMIT;
}

export function lintLength(entry) {
  const limit = lengthLimit(entry.key);
  const kind = isHelpKey(entry.key) ? 'help text' : 'label';
  return Object.entries(entry.values)
    .filter(([, value]) => value.length > limit)
    .map(([language, value]) => ({
      key: entry.key,
      language,
      rule: 'length',
      severity: 'warning',
      hint: `${value.length} chars exceeds the ${limit}-char ${kind} limit; shorten`,
    }));
}

const normalize = (text) => text.toLowerCase().replace(/[‘’‛`]/g, "'");

const escapeRegExp = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

const phrasePatterns = new Map(
  bannedPhrases.map(({ phrase }) => [
    phrase,
    new RegExp(
      `(?<![\\p{L}\\p{N}])${escapeRegExp(normalize(phrase))}(?![\\p{L}\\p{N}])`,
      'u',
    ),
  ]),
);

export function lintBannedPhrases(entry) {
  const issues = [];
  for (const [language, value] of Object.entries(entry.values)) {
    const text = normalize(value);
    for (const { phrase, languages, why } of bannedPhrases) {
      if (languages && !languages.includes(language)) continue;
      if (phrasePatterns.get(phrase).test(text))
        issues.push({
          key: entry.key,
          language,
          rule: 'banned-phrase',
          severity: 'warning',
          hint: `contains "${phrase}" (${why}); rephrase`,
        });
    }
  }
  return issues;
}

export function lintMiddleDot(entry) {
  return Object.entries(entry.values)
    .filter(([, value]) => value.includes(MIDDLE_DOT))
    .map(([language]) => ({
      key: entry.key,
      language,
      rule: 'middle-dot',
      severity: 'warning',
      hint: 'U+00B7 middle dot in inclusive writing; rephrase (also a hard error in check-i18n-sections)',
    }));
}

export function lintLanguages(entry, severity = 'error') {
  return LANGUAGES.filter(
    (language) => !Object.hasOwn(entry.values, language),
  ).map((language) => ({
    key: entry.key,
    language,
    rule: 'missing-language',
    severity,
    hint: `no ${language} value; provide FR, EN and JA for a new key`,
  }));
}

export function placeholderNames(value) {
  return [...(value.match(/\{[A-Za-z_][A-Za-z0-9_]*\}/g) ?? [])].sort();
}

export function lintPlaceholders(entry, severity = 'error') {
  const reference = placeholderNames(entry.values.fr ?? '');
  const issues = [];
  for (const [language, value] of Object.entries(entry.values)) {
    if (language === 'fr') continue;
    const actual = placeholderNames(value);
    if (JSON.stringify(actual) !== JSON.stringify(reference))
      issues.push({
        key: entry.key,
        language,
        rule: 'placeholders',
        severity,
        hint: `placeholders [${actual.join(', ')}] differ from fr [${reference.join(', ')}]`,
      });
  }
  return issues;
}

// `hard` marks the hard errors (missing language, placeholder mismatch); it is
// set for new keys in delta mode. Everything else stays a warning.
export function lintEntry(entry, { hard = false, merged = false } = {}) {
  const severity = hard ? 'error' : 'warning';
  return [
    ...lintLength(entry),
    ...lintBannedPhrases(entry),
    ...lintMiddleDot(entry),
    ...lintLanguages(entry, merged ? 'warning' : severity),
    ...lintPlaceholders(entry, severity),
  ];
}

// New or changed keys versus the merge-base inventory. Deleted keys carry no
// copy to lint and are ignored.
export function changedKeys(previousEntries, currentEntries) {
  const changed = new Map();
  for (const [key, entry] of currentEntries) {
    const before = previousEntries.get(key);
    const isNew = !before;
    const isChanged =
      !isNew &&
      LANGUAGES.some(
        (language) =>
          (before.values[language] ?? null) !==
          (entry.values[language] ?? null),
      );
    if (isNew || isChanged) changed.set(key, { entry, isNew });
  }
  return changed;
}

const withLocation = (issues, entry) =>
  issues.map((issue) => ({ ...issue, path: entry.path, line: entry.line }));

export function lintChanged({ directory = frontendDirectory } = {}) {
  const { base, inventory: previous } = readMergeBase(directory);
  const current = readSections(directory);
  const changed = changedKeys(previous.entries, current.entries);
  const { mergedTargets } = analyzeRetirements(
    previous,
    current,
    readRetirements(directory),
  );
  const issues = [];
  for (const { entry, isNew } of changed.values()) {
    const merged = mergedTargets.has(entry.key);
    issues.push(
      ...withLocation(lintEntry(entry, { hard: isNew, merged }), entry),
    );
  }
  return { base, changed, issues };
}

export function lintAll({ directory = frontendDirectory } = {}) {
  const inventory = readSections(directory);
  const issues = [];
  for (const entry of inventory.entries.values())
    issues.push(...withLocation(lintEntry(entry), entry));
  return { inventory, issues };
}

export function formatIssue(issue) {
  const location = issue.path ? `${issue.path}:${issue.line}: ` : '';
  return `${location}${issue.key}.${issue.language} ${issue.rule} (${issue.severity}): ${issue.hint}`;
}

export function summarize(issues) {
  const counts = Object.fromEntries(RULE_IDS.map((rule) => [rule, 0]));
  for (const issue of issues) counts[issue.rule] += 1;
  const errors = issues.filter((issue) => issue.severity === 'error').length;
  return { counts, errors };
}

export function formatSummary(label, issues) {
  const { counts, errors } = summarize(issues);
  const perRule = RULE_IDS.map((rule) => `${rule}: ${counts[rule]}`).join(', ');
  return `${label}: ${issues.length} issues (${perRule})${
    errors ? `, ${errors} hard errors` : ''
  }`;
}

if (
  process.argv[1] &&
  resolve(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  try {
    const args = process.argv.slice(2);
    if (args.length > 1 || (args.length && args[0] !== '--all'))
      throw new Error('Usage: check-i18n-copy.mjs [--all]');
    if (args[0] === '--all') {
      const { inventory, issues } = lintAll();
      for (const issue of issues) console.log(formatIssue(issue));
      console.log(
        formatSummary(
          `i18n copy lint --all: ${inventory.entries.size} keys`,
          issues,
        ),
      );
    } else {
      const { base, changed, issues } = lintChanged();
      for (const issue of issues) console.log(formatIssue(issue));
      console.log(
        formatSummary(
          `i18n copy lint (delta vs ${base}): ${changed.size} changed keys`,
          issues,
        ),
      );
      if (issues.some((issue) => issue.severity === 'error'))
        process.exitCode = 1;
    }
  } catch (error) {
    console.error(`i18n copy lint failed: ${error.message}`);
    process.exitCode = 1;
  }
}
