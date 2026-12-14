import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { readMergeBase } from './check-i18n-sections.mjs';
import { readDjangoGlossaryEntries } from './i18n-glossary-django.mjs';
import { isStaleReview, readSections, sha256 } from './i18n-sections.mjs';

const languages = ['fr', 'en', 'ja'];
const source = { fr: 'fr', en: 'fr', ja: 'en' };
const slug = /^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/;
const digest = /^[a-f0-9]{64}$/;
const nonempty = (value) =>
  typeof value === 'string' && value.trim().length > 0;
const strings = (value) =>
  Array.isArray(value) &&
  value.length > 0 &&
  value.every(nonempty) &&
  new Set(value).size === value.length;
const shape = (value, fields) =>
  value &&
  typeof value === 'object' &&
  !Array.isArray(value) &&
  Object.keys(value).every((key) => fields.includes(key));
const normalize = (text) =>
  text
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[‘’]/g, "'")
    .replace(/\s+/gu, ' ');
const prose = (value = '') =>
  normalize(
    value.replace(
      /\{\w+\}|%(?:\([^)]+\))?[#0 +-]*\d*(?:\.\d+)?[hlL]?[diouxXeEfFgGcrsa%]/g,
      ' ',
    ),
  );
const escapeRegExp = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

function pattern(form, language) {
  const literal = escapeRegExp(normalize(form));
  const word = '[\\p{L}\\p{N}\\p{M}]';
  return new RegExp(
    language === 'ja' ? literal : `(?<!${word})${literal}(?!${word})`,
    'gu',
  );
}

export function compileGlossary(data, exceptions) {
  const assert = (valid, label) => {
    if (!valid) throw new Error(label);
  };
  assert(
    shape(data, ['entries']) &&
      Array.isArray(data.entries) &&
      data.entries.length,
    'glossary.json: expected a nonempty entries array',
  );
  const ids = new Set();
  const rules = [];
  for (const entry of data.entries) {
    const id = entry?.id;
    assert(
      shape(entry, [
        'id',
        'domain',
        ...languages,
        'context',
        'usage',
        'forbidden',
        'review',
      ]) &&
        nonempty(id) &&
        slug.test(id) &&
        !ids.has(id),
      `glossary.json: invalid or duplicate entry ${id}`,
    );
    ids.add(id);
    assert(
      nonempty(entry.domain) &&
        slug.test(entry.domain) &&
        nonempty(entry.context) &&
        nonempty(entry.usage) &&
        Array.isArray(entry.forbidden) &&
        shape(entry.review, languages),
      `${id}: expected domain, context, usage, forbidden rules and review records`,
    );
    for (const language of languages) {
      const term = entry[language];
      const review = entry.review[language];
      assert(
        nonempty(term) &&
          !term.includes('/') &&
          shape(review, ['status', 'source_sha256', 'text_sha256', 'evidence']),
        `${id}.${language}: expected one term form and its review record`,
      );
      assert(
        nonempty(entry[source[language]]) &&
          review.source_sha256 === sha256(entry[source[language]]) &&
          review.text_sha256 === sha256(term),
        `${id}.${language}: stale glossary review hash; recheck the term before updating its review`,
      );
      assert(
        (review.status === 'validated' && nonempty(review.evidence)) ||
          (review.status === 'ai' && !Object.hasOwn(review, 'evidence')),
        `${id}.${language}: expected ai or validated with a catalog citation`,
      );
    }
    for (const rule of entry.forbidden) {
      assert(
        shape(rule, [
          'language',
          'forms',
          'when',
          'unless',
          'allowed',
          'wholeValue',
        ]) &&
          (!Object.hasOwn(rule, 'wholeValue') ||
            typeof rule.wholeValue === 'boolean') &&
          languages.includes(rule.language) &&
          strings(rule.forms) &&
          (!Object.hasOwn(rule, 'unless') || strings(rule.unless)) &&
          (!Object.hasOwn(rule, 'allowed') || nonempty(rule.allowed)),
        `${id}: invalid forbidden rule`,
      );
      const { when, language } = rule;
      if (Object.hasOwn(rule, 'when')) {
        assert(
          shape(when, ['keys', 'fr', 'frExact', 'frUnless', 'outsideKeys']) &&
            (!when.frUnless || when.fr) &&
            Object.keys(when).length > 0 &&
            Object.values(when).every(strings) &&
            (!when.outsideKeys || Object.keys(when).length === 1),
          `${id}: invalid rule context`,
        );
      }
      rules.push({
        id,
        language,
        allowed: rule.allowed ?? entry[language],
        forms: rule.forms.map((form) => [form, pattern(form, language)]),
        wholeValue: rule.wholeValue,
        unless: (rule.unless ?? []).map((form) => pattern(form, language)),
        keys: when?.keys,
        outsideKeys: when?.outsideKeys,
        frenchExact: (when?.frExact ?? []).map(normalize),
        french: (when?.fr ?? []).map((form) => pattern(form, 'fr')),
        frenchUnless: (when?.frUnless ?? []).map((form) => pattern(form, 'fr')),
      });
    }
  }
  assert(
    Array.isArray(exceptions),
    'glossary-exceptions.json: expected an array',
  );
  const exemptions = new Set();
  for (const exception of exceptions) {
    assert(
      shape(exception, [
        'key',
        'language',
        'term',
        'form',
        'text_sha256',
        'reason',
      ]),
      'glossary-exceptions.json: invalid exception',
    );
    const { key, language, term, form, text_sha256: hash, reason } = exception;
    const identity = exceptionId(key, language, term, form, hash);
    assert(
      nonempty(key) &&
        nonempty(reason) &&
        nonempty(hash) &&
        digest.test(hash) &&
        rules.some(
          (rule) =>
            rule.id === term &&
            rule.language === language &&
            rule.forms.some(([variant]) => variant === form),
        ) &&
        !exemptions.has(identity),
      `glossary-exceptions.json: invalid or duplicate exception for ${key}.${language} (${term})`,
    );
    exemptions.add(identity);
  }
  return { entries: data.entries, rules, exemptions };
}

const exceptionId = (...parts) => JSON.stringify(parts);

export function validateGlossaryEvidence(entries, catalog) {
  for (const entry of entries) {
    for (const language of languages) {
      const { status, evidence } = entry.review[language];
      if (status !== 'validated') continue;
      const key = catalog.get(evidence);
      if (
        key?.statuses[language]?.status !== 'validated' ||
        isStaleReview(key, language) ||
        ![
          ...prose(key.values[language]).matchAll(
            pattern(entry[language], language),
          ),
        ].length
      ) {
        throw new Error(
          `${entry.id}.${language}: ${evidence} must cite a current validated catalog value containing the term`,
        );
      }
    }
  }
}

function matchesContext(
  { keys, outsideKeys, french, frenchExact, frenchUnless },
  entry,
) {
  if (outsideKeys) return !outsideKeys.includes(entry.key);
  if (!keys && !french.length && !frenchExact.length) return true;
  if (keys?.includes(entry.key)) return true;
  const text = prose(entry.values.fr).trim();
  if (frenchExact.includes(text)) return true;
  const masked = spans(text, frenchUnless);
  return french.some((regex) => hasUnmaskedMatch(text, regex, masked));
}

const spans = (text, patterns) =>
  patterns.flatMap((regex) => [...text.matchAll(regex)]);

function hasUnmaskedMatch(text, regex, masked) {
  return [...text.matchAll(regex)].some(
    ({ index, 0: match }) =>
      !masked.some(
        ({ index: start, 0: phrase }) =>
          start <= index && index + match.length <= start + phrase.length,
      ),
  );
}

function matchingForms(rule, value) {
  const text = prose(value);
  const allowed = spans(text, rule.unless);
  return rule.forms.filter(
    ([form, regex]) =>
      (!rule.wholeValue || text.trim() === normalize(form)) &&
      hasUnmaskedMatch(text, regex, allowed),
  );
}

const segmenters = Object.fromEntries(
  languages.map((lang) => [
    lang,
    new Intl.Segmenter(lang, { granularity: 'word' }),
  ]),
);

function words(text, language) {
  return [...segmenters[language].segment(prose(text))]
    .filter(({ segment, isWordLike }) => isWordLike && /\p{L}/u.test(segment))
    .map(({ segment }) => segment);
}

// A standalone label anchors a possible domain word. Repetition in at least
// three different keys keeps one-off copy and most sentence words out of the report.
function recurringUnlisted(entries, current, previous, violations) {
  const warnings = [];
  for (const language of languages) {
    const known = new Set(
      entries
        .flatMap((entry) => [
          entry[language],
          ...entry.forbidden
            .filter((rule) => rule.language === language)
            .flatMap((rule) => rule.forms),
        ])
        .flatMap((value) => words(value, language)),
    );
    const labels = new Set();
    const usage = new Map();
    const changed = [];
    for (const entry of current.values()) {
      const value = entry.values[language];
      if (!value) continue;
      const tokens = words(value, language);
      if (
        tokens.length === 1 &&
        tokens[0] === prose(value).trim() &&
        tokens[0].length >= (language === 'ja' ? 2 : 3)
      )
        labels.add(tokens[0]);
      for (const word of new Set(tokens))
        usage.set(word, (usage.get(word) ?? 0) + 1);
      const before = previous.get(entry.key)?.values[language];
      if (value !== before && !violations.has(exceptionId(entry.key, language)))
        changed.push({ entry, tokens, before });
    }
    for (const { entry, tokens, before } of changed) {
      const oldWords = new Set(words(before, language));
      for (const word of new Set(tokens)) {
        if (
          labels.has(word) &&
          !known.has(word) &&
          !oldWords.has(word) &&
          usage.get(word) >= 3
        )
          warnings.push({ entry, language, word, count: usage.get(word) });
      }
    }
  }
  return warnings;
}

export function checkGlossary(previous, current, glossary) {
  const errors = [];
  const legacy = [];
  const violations = new Set();
  for (const entry of current.values()) {
    const before = previous.get(entry.key);
    for (const rule of glossary.rules) {
      const { id, language, allowed } = rule;
      const value = entry.values[language];
      if (!value || !matchesContext(rule, entry)) continue;
      for (const [form] of matchingForms(rule, value)) {
        if (
          glossary.exemptions.has(
            exceptionId(entry.key, language, id, form, sha256(value)),
          )
        )
          continue;
        const issue = { entry, id, language, form, allowed };
        violations.add(exceptionId(entry.key, language));
        if (value === before?.values[language] && matchesContext(rule, before))
          legacy.push(issue);
        else errors.push(issue);
      }
    }
  }
  return {
    errors,
    legacy,
    unlisted: recurringUnlisted(
      glossary.entries,
      current,
      previous,
      violations,
    ),
  };
}

const location = ({ entry, language }) => {
  const { path, line } = entry.locations?.[language] ?? entry;
  return `${path}:${line}: ${entry.key} [${language}]`;
};

if (
  process.argv[1] &&
  resolve(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  try {
    if (process.argv.length !== 2)
      throw new Error('Usage: node scripts/check-i18n-glossary.mjs');
    const data = (file) =>
      JSON.parse(
        readFileSync(
          new URL(`../src/i18n/${file}.json`, import.meta.url),
          'utf8',
        ),
      );
    const glossary = compileGlossary(
      data('glossary'),
      data('glossary-exceptions'),
    );
    const { base, inventory: previous } = readMergeBase();
    const django = readDjangoGlossaryEntries(base);
    const current = readSections();
    validateGlossaryEvidence(glossary.entries, current.entries);
    const { errors, legacy, unlisted } = checkGlossary(
      new Map([...previous.entries, ...django.before]),
      new Map([...current.entries, ...django.current]),
      glossary,
    );
    for (const [kind, issues] of [
      ['legacy warning', legacy],
      ['error', errors],
    ]) {
      for (const issue of issues)
        console.log(
          `${location(issue)}: ${kind} [${issue.id}] ${JSON.stringify(issue.form)}; use ${issue.allowed}`,
        );
    }
    for (const issue of unlisted)
      console.log(
        `${location(issue)}: warning: ${JSON.stringify(issue.word)} is not in the glossary and occurs in ${issue.count} keys; check whether it needs an entry`,
      );
    console.log(
      `i18n glossary vs ${base}: ${errors.length} errors, ${legacy.length} legacy warnings, ${unlisted.length} new-term warnings.`,
    );
    if (errors.length) process.exitCode = 1;
  } catch (error) {
    console.error(`i18n glossary check failed: ${error.message}`);
    process.exitCode = 1;
  }
}
