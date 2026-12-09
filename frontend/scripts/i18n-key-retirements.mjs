import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import {
  baselineFrenchReview,
  frontendDirectory,
  sectionsDirectory,
  sha256,
  sourceLanguages,
} from './i18n-sections.mjs';

export const languages = ['fr', 'en', 'ja'];
const commonPath = `${sectionsDirectory}/common.ts`;

export function readRetirements(directory = frontendDirectory) {
  const batch = JSON.parse(
    readFileSync(resolve(directory, 'src/i18n/key-retirements.json'), 'utf8'),
  );
  if (batch.version !== 1) throw new Error('Unsupported key retirement schema');
  const { keys, removalFingerprints } = batch;
  const isRecord = (value) =>
    value && typeof value === 'object' && !Array.isArray(value);
  const isKey = (value) =>
    typeof value === 'string' && /^[A-Za-z][A-Za-z0-9_]*$/.test(value);
  if (!isRecord(keys) || !isRecord(removalFingerprints))
    throw new Error('Invalid key retirement records');
  for (const [key, destination] of Object.entries(keys)) {
    if (!isKey(key) || !isKey(destination) || Object.hasOwn(keys, destination))
      throw new Error(`${key}: invalid or chained key retirement`);
    if ((destination === 'removed') !== Object.hasOwn(removalFingerprints, key))
      throw new Error(
        `${key}: only dead-key retirements require a fingerprint`,
      );
  }
  for (const [key, digest] of Object.entries(removalFingerprints)) {
    if (
      keys[key] !== 'removed' ||
      typeof digest !== 'string' ||
      !/^[0-9a-f]{64}$/.test(digest)
    )
      throw new Error(`${key}: invalid dead-key retirement fingerprint`);
  }
  return batch;
}

export function retirementFingerprint(entry) {
  return sha256(JSON.stringify([entry.key, entry.values, entry.statuses]));
}

function sameRenderedCopy(before, after) {
  return (
    before.fr === after.fr &&
    before.en === after.en &&
    (before.ja ?? before.en) === (after.ja ?? after.en) &&
    (before.ja === undefined || before.ja === after.ja)
  );
}

function hasMergedReview(language, donors, target) {
  const approved = donors
    .map((entry) =>
      language === 'fr'
        ? baselineFrenchReview(entry)
        : entry.statuses[language],
    )
    .filter((record) => record?.status === 'validated');
  const review = target.statuses[language];
  if (approved.length) {
    return (
      review?.status === 'validated' &&
      approved.some(
        (record) =>
          review.source_sha256 === record.source_sha256 &&
          review.reviewer === record.reviewer,
      )
    );
  }
  if (target.values[language] === undefined) return review === undefined;
  return (
    donors.some(
      (entry) => entry.values[language] === target.values[language],
    ) &&
    review?.status === 'ai' &&
    review.source_sha256 === sha256(target.values[sourceLanguages[language]])
  );
}

/** Only complete, exact retirements may bypass the normal validated-value guard. */
export function analyzeRetirements(previous, current, batch) {
  const errors = [];
  const allowed = new Set();
  const mergedTargets = new Set();
  const merges = new Map();
  for (const [key, destination] of Object.entries(batch.keys)) {
    const before = previous.entries.get(key);
    if (current.entries.has(key)) {
      errors.push(`${key}: retired key is still in the catalog`);
      continue;
    }
    // Historical mappings still document old Sheet rows after this batch merges.
    if (!before) continue;
    if (destination === 'removed') {
      if (batch.removalFingerprints[key] === retirementFingerprint(before))
        allowed.add(key);
      else
        errors.push(`${key}: dead-key retirement fingerprint does not match`);
      continue;
    }
    const group = merges.get(destination) ?? [];
    group.push(before);
    merges.set(destination, group);
  }
  for (const [destination, group] of merges) {
    const target = current.entries.get(destination);
    const existing = previous.entries.get(destination);
    const donors = existing ? [...group, existing] : group;
    if (
      target?.path !== commonPath ||
      !donors.every(({ values }) => sameRenderedCopy(values, target.values)) ||
      !Object.keys(sourceLanguages).every((language) =>
        hasMergedReview(language, donors, target),
      )
    ) {
      errors.push(
        `${destination}: merge must preserve rendered copy and review evidence (${group.map(({ key }) => key).join(', ')})`,
      );
      continue;
    }
    mergedTargets.add(destination);
    for (const { key } of group) allowed.add(key);
  }
  return { allowed, errors, mergedTargets };
}
