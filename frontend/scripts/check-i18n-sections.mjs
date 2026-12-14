import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  checkDuplicates,
  readDuplicateExceptions,
} from './i18n-duplicates.mjs';
import {
  analyzeRetirements,
  readRetirements,
} from './i18n-key-retirements.mjs';
import {
  baselineFrenchReview,
  frontendDirectory,
  isInventoryPath,
  isStaleReview,
  parseHistoricalSections,
  parseSections,
  readSections,
  roles,
  sectionsDirectory,
  sha256,
  sourceLanguages,
  statusDirectory,
} from './i18n-sections.mjs';

export const importBranch = /^i18n\/import-[0-9]{8}$/;
export const importBot = 'github-actions[bot]';
export const importStatusContext = (branch) => `i18n/sheet-import/${branch}`;

// Product owner approvals (2026-11-27; 2026-12-14 for chartTitle merge). Each
// fingerprint binds the exact EN source, previous JA, and reviewer-supplied JA;
// a later edit is not approved.
const approvedJapaneseRevisions = new Map([
  [
    'analysisTabLineage',
    '54a307bb613a0d10d97afb8179b1b19611a97009463e7d37a4348268551d56f2',
  ],
  [
    'chartTitle',
    'e4a6025bfd3af1bcb00a7537242628534324ab5e76c9524fc9e0c1a10d065039',
  ],
  [
    'lastMeasurement',
    'e6fb0a3a2a1aae3251490ddf33f5a56512a0d654df7573b1af313a6ff58c8e14',
  ],
  [
    'overviewByZone',
    '340b882dca7fc0f59cc8564b6e70657720f4ab4ca0c00eb85dc4f79c50c8aae0',
  ],
  [
    'overviewZoneUpToDate',
    '0bb2db5c6c89a479a7af8af7762fb67aa7e9b4a8ed05f3b05ed28a6f7c245efa',
  ],
  [
    'weeklyDueNow',
    'd6bc747eaf61098a070c46ae91a37b6fd067384b19702b5374a10207463bfc52',
  ],
]);

function isApprovedJapaneseRevision(key, before, after, status) {
  const fingerprint = approvedJapaneseRevisions.get(key);
  return (
    fingerprint !== undefined &&
    before.en === after.en &&
    status.reviewer === 'japanese-reviewer' &&
    status.source_sha256 === sha256(after.en) &&
    fingerprint === sha256(JSON.stringify([after.en, before.ja, after.ja]))
  );
}

// Product owner approved this manual import. Bind both source and wording on
// each side of the transition without granting it automated Sheet provenance.
const approvedManualRevisions = new Map([
  [
    'adminOrganizations.en',
    'daff3380a472d191c0d9ab97110020038a2fc4b9bc918e117d2e8cf8202ceea1',
  ],
  [
    'adminTransferImportConfirmMessage.en',
    'd2172b5174aaa2895427f890cab2a4eb1a71d53fe13a80425049077e4d4a216f',
  ],
  [
    'adminTransferText.en',
    '637edc60decec452cf107c686c694c2220e68cdc3ae52aeee6dc16e86a6c67c4',
  ],
  [
    'adminTransferTitle.en',
    'a741ccc3b87d1c28d1020ebafa273d2e1f2c8e4f2edfabe7827f5709dff862dd',
  ],
  [
    'analysisTabLineage.ja',
    'ccd147606d905d465102f4e293146ee14faee329909eb8dc99abdfcc7e358db2',
  ],
  [
    'analysisTabMeasurements.en',
    'a83f6028484542638e70b900530a22672903473b270c056772ad63c49d0a20ca',
  ],
  [
    'auditMetaChildBoxIds.en',
    'b9b0aad4a923b95e73df951b194dceab190ac6605c6a551155d69710c4cea4dd',
  ],
  [
    'auditMetaTargetOrganization.en',
    'd6abefb557e8b98365d6f6ab0f663276bdd54013be7e49a730fe64206322f0f6',
  ],
  [
    'overviewByZone.ja',
    '774684eb0326f50dd5e3a0932c24cde9e999b73e257e8c992a1e9ef80ac951a5',
  ],
  [
    'overviewNoHistory.en',
    'c76c3740173f9e55ec600d386b18100f2558cf437ab55617bdd2cda03dc23afd',
  ],
  [
    'overviewNoHistoryEver.en',
    'e9352eaa753d2f65e0e27552e07c19c5d56ffe0f252923b8ce07e0b08ac52170',
  ],
  [
    'overviewSortNewest.en',
    '82316abfb3b31af9edcd2f7038049f8ac2fb764e9b49730274eb11500c6ec8fa',
  ],
  [
    'overviewSortOldest.en',
    'dff636e884aa16d77f997e2cdce88d7e361110207da8fd1b0f1b6daac925f119',
  ],
  [
    'subcultureUnknownCount.en',
    '3c3013ee6edffec645c4437dcc2ea7a21d7b7c7bf12605810a90a2cbb7317b85',
  ],
]);

function isApprovedManualRevision(before, after, language) {
  const fingerprint = approvedManualRevisions.get(`${after.key}.${language}`);
  if (!fingerprint || isStaleReview(after, language)) return false;
  const source = sourceLanguages[language];
  return (
    fingerprint ===
    sha256(
      JSON.stringify([
        before.values[source],
        after.values[source],
        before.values[language],
        after.values[language],
      ]),
    )
  );
}

function matchesSheetReview(entry, language, isSheetPair, changed = true) {
  const record = entry.statuses[language];
  return (
    isSheetPair(entry.key, language) &&
    record.status === 'validated' &&
    record.reviewer === roles[language] &&
    !isStaleReview(entry, language) &&
    ((!changed && record.sheet_text_sha256 === undefined) ||
      record.sheet_text_sha256 === sha256(entry.values[language]))
  );
}

/** Compare wording and French review transitions with the reviewed baseline. */
export function validatedChanges(
  previous,
  current,
  batch,
  isSheetPair = () => false,
) {
  const { allowed, errors, mergedTargets } = batch
    ? analyzeRetirements(previous, current, batch)
    : { allowed: new Set(), errors: [], mergedTargets: new Set() };
  for (const [key, before] of previous.entries) {
    if (allowed.has(key)) continue;
    const after = current.entries.get(key);
    const reviews = { ...before.statuses, fr: baselineFrenchReview(before) };
    for (const [language, record] of Object.entries(reviews)) {
      if (record.status !== 'validated') continue;
      if (before.values[language] === after?.values[language]) continue;
      const location = after ?? before;
      const label = `${location.path}:${location.line}: ${key}.${language}`;
      if (after?.values[language] === undefined) {
        errors.push(`${label}: previously validated value was removed`);
        continue;
      }
      if (language === 'fr') continue;
      const status = after.statuses?.[language];
      if (!status) {
        errors.push(
          `${label}: changed validated value has no status record; set it to ai`,
        );
      } else if (
        status.status !== 'ai' &&
        !(
          language === 'ja' &&
          isApprovedJapaneseRevision(key, before.values, after.values, status)
        ) &&
        !isApprovedManualRevision(before, after, language) &&
        !matchesSheetReview(after, language, isSheetPair)
      ) {
        errors.push(`${label}: changed validated value must be set to ai`);
      }
    }
  }
  for (const [key, after] of current.entries) {
    if (mergedTargets.has(key)) continue;
    const before = previous.entries.get(key);
    const changed = before?.values.fr !== after.values.fr;
    const review = after.statuses.fr;
    const promoted =
      review?.status === 'validated' &&
      before &&
      baselineFrenchReview(before).status !== 'validated';
    if (!changed && !promoted) continue;

    const label = `${after.path}:${after.line}: ${key}.fr`;
    if (review?.status === 'ai') {
      if (isStaleReview(after, 'fr'))
        errors.push(
          `${label}: new or changed French value requires a current source_sha256`,
        );
    } else if (
      !review ||
      !before ||
      !matchesSheetReview(after, 'fr', isSheetPair, changed)
    ) {
      errors.push(
        `${label}: new or changed French value must be set to ai unless reviewed through the sheet import`,
      );
    }
  }
  return errors;
}

function git(directory, ...args) {
  return execFileSync('git', ['--no-pager', ...args], {
    cwd: directory,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  });
}

/** Used only by the publisher after it scopes the checkout to the trusted import plan. */
export function checkImportDelta(directory, pairs) {
  const errors = validatedChanges(
    readRevision('HEAD', directory),
    readSections(directory),
    undefined,
    (key, language) => pairs.has(`${key} (${language})`),
  );
  if (errors.length) throw new Error(errors.join('\n'));
}

const commitSha = /^[0-9a-f]{40}$/;

function importDiff(directory, base, head) {
  const diff = git(
    directory,
    'diff',
    '--raw',
    '--no-abbrev',
    '--no-relative',
    '--no-renames',
    '-z',
    base,
    head,
    '--',
  );
  if (!diff.endsWith('\0')) return null;
  const fields = diff.slice(0, -1).split('\0');
  const paths = [];
  for (let i = 0; i < fields.length; i += 2) {
    const path = fields[i + 1];
    if (
      !/^:100644 100644 [0-9a-f]{40} [0-9a-f]{40} M$/.test(fields[i]) ||
      !path?.startsWith('frontend/') ||
      !isInventoryPath(path.slice('frontend/'.length))
    ) {
      return null;
    }
    paths.push(path);
  }
  return paths.sort();
}

function readCommitStatuses(repo, head) {
  try {
    return JSON.parse(
      execFileSync(
        'gh',
        ['api', `repos/${repo}/commits/${head}/statuses?per_page=100`],
        {
          encoding: 'utf8',
          stdio: ['ignore', 'pipe', 'pipe'],
          timeout: 15_000,
        },
      ),
    );
  } catch {
    throw new Error('Could not verify the import head status with GitHub.');
  }
}

/** Resolve provenance from the Actions event and an authenticated, SHA-bound bot status. */
export function ciImportBase({
  env = process.env,
  directory = frontendDirectory,
  readEvent = (path) => JSON.parse(readFileSync(path, 'utf8')),
  readStatuses = readCommitStatuses,
} = {}) {
  const repo = env.GITHUB_REPOSITORY;
  if (
    env.GITHUB_ACTIONS !== 'true' ||
    env.GITHUB_EVENT_NAME !== 'pull_request' ||
    !env.GITHUB_EVENT_PATH ||
    !/^[\w.-]+\/[\w.-]+$/.test(repo ?? '')
  ) {
    return null;
  }

  const event = readEvent(env.GITHUB_EVENT_PATH);
  const pr = event?.pull_request;
  const branch = pr?.head?.ref;
  const head = pr?.head?.sha;
  const base = pr?.base?.sha;
  if (
    event?.repository?.full_name !== repo ||
    pr?.user?.login !== importBot ||
    pr?.base?.ref !== 'main' ||
    pr.base.repo?.full_name !== repo ||
    pr.head?.repo?.full_name !== repo ||
    !importBranch.test(branch ?? '') ||
    !commitSha.test(base ?? '') ||
    !commitSha.test(head ?? '') ||
    !Number.isSafeInteger(pr.number) ||
    pr.number < 1 ||
    env.GITHUB_REF !== `refs/pull/${pr.number}/merge` ||
    !commitSha.test(env.GITHUB_SHA ?? '')
  ) {
    return null;
  }

  // Review readiness can be triggered by a human. Neither PR authorship nor
  // spoofable Git author metadata proves who published the current head.
  const parents = (revision) =>
    git(directory, 'rev-list', '--parents', '-n', '1', revision).trim();
  if (parents('HEAD') !== `${env.GITHUB_SHA} ${base} ${head}`) return null;
  const fork = git(directory, 'merge-base', base, head).trim();
  if (parents(head) !== `${head} ${fork}`) return null;
  const paths = importDiff(directory, fork, head);
  const mergedPaths = importDiff(directory, base, env.GITHUB_SHA);
  if (
    !paths ||
    !mergedPaths ||
    paths.length !== mergedPaths.length ||
    paths.some((path, index) => path !== mergedPaths[index])
  ) {
    return null;
  }
  // Refuse to extend the approval to any merge result that differs from the
  // published head on import paths (for example a concurrent edit to a sidecar).
  if (
    git(
      directory,
      'diff',
      '--name-only',
      '--no-relative',
      '-z',
      head,
      env.GITHUB_SHA,
      '--',
      ...paths.map((path) => `:(top,literal)${path}`),
    )
  ) {
    return null;
  }

  const statuses = readStatuses(repo, head);
  const published =
    Array.isArray(statuses) &&
    statuses.some(
      (status) =>
        status?.creator?.login === importBot &&
        status.context === importStatusContext(branch) &&
        status.state === 'success',
    );
  return published ? base : null;
}

export function readMergeBase(directory = frontendDirectory) {
  let base;
  try {
    base = git(directory, 'merge-base', 'HEAD', 'origin/main').trim();
  } catch (error) {
    throw new Error(
      'Could not resolve the merge base of HEAD and origin/main; fetch origin/main and its history before running the delta check.',
      { cause: error },
    );
  }
  return { base, inventory: readHistoricalRevision(base, directory) };
}

export function readHistoricalRevision(
  revision,
  directory = frontendDirectory,
) {
  return readRevision(revision, directory, parseHistoricalSections);
}

export function readRevision(
  revision,
  directory = frontendDirectory,
  parse = parseSections,
) {
  const filenames = git(
    directory,
    'ls-tree',
    '-r',
    '-z',
    '--name-only',
    revision,
    '--',
    sectionsDirectory,
    statusDirectory,
  )
    .split('\0')
    .filter(isInventoryPath);
  const files = new Map(
    filenames.map((path) => [
      path,
      git(directory, 'show', `${revision}:./${path}`),
    ]),
  );
  // The initial sections migration has no sidecar approvals on its legacy base.
  return files.size ? parse(files) : { entries: new Map() };
}

if (
  process.argv[1] &&
  resolve(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  try {
    const args = process.argv.slice(2);
    const [mode] = args;
    if (
      args.length > 1 ||
      (mode !== undefined && !['--delta', '--ci-delta'].includes(mode))
    )
      throw new Error('Usage: check-i18n-sections.mjs [--delta | --ci-delta]');
    const inventory = readSections();
    for (const warning of inventory.warnings)
      console.warn(`Warning: ${warning}`);
    const duplicateErrors = checkDuplicates(
      inventory,
      readDuplicateExceptions(),
    );
    if (duplicateErrors.length) throw new Error(duplicateErrors.join('\n'));
    if (mode) {
      const importBase = mode === '--ci-delta' ? ciImportBase() : null;
      const { base, inventory: previous } = importBase
        ? { base: importBase, inventory: readRevision(importBase) }
        : readMergeBase();
      const errors = importBase
        ? validatedChanges(
            previous,
            readRevision('HEAD'),
            undefined,
            () => true,
          )
        : validatedChanges(previous, inventory, readRetirements());
      if (errors.length) throw new Error(errors.join('\n'));
      const baseline = importBase ? 'the import PR base' : 'merge base';
      console.log(`Checked validated changes against ${baseline} ${base}.`);
    }
    console.log(
      `i18n sections: ${inventory.sections.size} sections, ${inventory.entries.size} keys, ${inventory.warnings.length} stale reviews.`,
    );
  } catch (error) {
    console.error(`i18n sections check failed: ${error.message}`);
    process.exitCode = 1;
  }
}
