import { execFileSync } from 'node:child_process';
import { appendFileSync, readFileSync } from 'node:fs';
import { isAbsolute, posix, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  checkImportDelta,
  importBot as gitBot,
  importBranch,
  importStatusContext,
} from './check-i18n-sections.mjs';
import { usageByKey } from './i18n-sheet-reviewer-tabs.mjs';
import { readSections, roles, statusDirectory } from './i18n-sections.mjs';

const title = 'chore(i18n): import reviewed translations';
const baseBranch = 'main';

const gitBotEmail = '41898282+github-actions[bot]@users.noreply.github.com';
const credentialOptions = [
  '-c',
  'credential.helper=',
  '-c',
  'credential.helper=!gh auth git-credential',
];

function readPublicationPlan(root, summaryPath) {
  let rows;
  let inventory;
  try {
    rows = JSON.parse(readFileSync(summaryPath, 'utf8'));
    inventory = readSections(resolve(root, 'frontend'));
  } catch {
    // Parser diagnostics can contain translation text from the checkout.
    throw new Error('Could not read the import summary or i18n inventory.');
  }
  if (!Array.isArray(rows)) throw new Error('Invalid import summary.');

  const pairs = new Set();
  const propagatedPairs = new Map();
  const removals = new Set();
  const allowedPaths = new Set();
  for (const row of rows) {
    const { key, language, action } = row ?? {};
    const removal = action === 'request-removal' && language === 'fr';
    if (
      !row ||
      Object.keys(row).length !==
        (removal ? 3 : row?.propagatedFrom === undefined ? 2 : 3) ||
      (action !== undefined && !removal) ||
      (row?.propagatedFrom !== undefined &&
        (typeof row.propagatedFrom !== 'string' ||
          !/^[A-Za-z0-9_][A-Za-z0-9_.-]*$/.test(row.propagatedFrom))) ||
      typeof key !== 'string' ||
      !/^[A-Za-z0-9_][A-Za-z0-9_.-]*$/.test(key) ||
      typeof language !== 'string' ||
      !Object.hasOwn(roles, language)
    )
      throw new Error('Invalid import summary entry.');

    const entry = inventory.entries.get(key);
    if (removal) {
      if (!entry?.statuses.fr || removals.has(key))
        throw new Error('Invalid or duplicate removal request.');
      removals.add(key);
      continue;
    }
    if (entry?.statuses[language]?.status !== 'validated') {
      throw new Error(
        'An import summary entry does not match the reviewed inventory.',
      );
    }
    const pair = `${key} (${language})`;
    if (pairs.has(pair)) throw new Error('Duplicate import summary entry.');
    pairs.add(pair);
    if (row.propagatedFrom !== undefined)
      propagatedPairs.set(pair, row.propagatedFrom);
    allowedPaths.add(`frontend/${entry.path}`);
    allowedPaths.add(
      `frontend/${statusDirectory}/${posix.basename(entry.path, '.ts')}.json`,
    );
  }
  return { pairs, propagatedPairs, allowedPaths, removals, inventory };
}

function changedPaths(status, allowedPaths) {
  if (status === '') return [];
  const entries = status.split('\0');
  if (entries.pop() !== '') throw new Error('Invalid Git status output.');
  return entries.map((entry) => {
    const path = entry.slice(3);
    if (!entry.startsWith(' M ') || !allowedPaths.has(path)) {
      throw new Error(
        'Refusing to publish: unexpected changes in the checkout.',
      );
    }
    return path;
  });
}

function prBody(reportUrl, pairList, propagatedList, removalList) {
  return `## Summary

Propose translation and review-status changes from the i18n sheet.
See the [import report](${reportUrl}) for the publication run.

## Reviewed keys and languages

${pairList || 'None.'}

## Propagated twin corrections

${propagatedList || 'None.'}

## French removal requests

${removalList || 'None.'}

## Why

Bring reviewed translations back into the repository for code review.

## Tests

Publication fixture tests, Git whitespace check, i18n delta check, and commit headline validation passed in the import workflow.

## Risks

The proposed translation text is public in this draft. Review the diff before marking it ready.

## Not verified

Full CI and in-app wording.

## To confirm

Confirm the translation and review-status changes are appropriate to merge. Review each removal request and its repository usages before making a separate code change.

## UI screenshots

Not applicable.`;
}

const checkCommit = `
import sys
sys.path.insert(0, 'scripts')
from check_commit_messages import check_pull_request

base, head, title, login = sys.argv[1:]
errors = check_pull_request({
    'base': {'sha': base}, 'head': {'sha': head},
    'title': title, 'user': {'login': login},
})
raise SystemExit(bool(errors))
`;

/** Publish from a clean Actions checkout of main with only the import applied. */
export function publishImport({
  root,
  summaryPath,
  env = process.env,
  now = new Date(),
  preflight = checkImportDelta,
  run = (program, args) =>
    execFileSync(program, args, {
      cwd: root,
      env,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    }),
}) {
  const report = (text) =>
    appendFileSync(env.GITHUB_STEP_SUMMARY, text, 'utf8');
  const command = (failure, program, ...args) => {
    try {
      return run(program, args);
    } catch {
      // Do not surface subprocess arguments, errors, or output in public logs.
      throw new Error(failure);
    }
  };
  const git = (failure, ...args) =>
    command(failure, 'git', '--no-pager', ...args);

  report('## i18n sheet import\n\n');
  const {
    GITHUB_REF: ref,
    GITHUB_REPOSITORY: repo,
    GITHUB_RUN_ID: runId,
    GITHUB_SERVER_URL: server,
  } = env;
  if (
    ref !== `refs/heads/${baseBranch}` ||
    !isAbsolute(summaryPath) ||
    !/^[\w.-]+\/[\w.-]+$/.test(repo ?? '') ||
    !/^\d+$/.test(runId ?? '') ||
    !/^https:\/\/[A-Za-z0-9.-]+$/.test(server ?? '')
  )
    throw new Error(
      'Publication requires a main Actions run and an absolute import summary path.',
    );

  const { pairs, propagatedPairs, allowedPaths, removals, inventory } =
    readPublicationPlan(root, summaryPath);
  const paths = changedPaths(
    git(
      'Could not inspect the import diff.',
      'status',
      '--porcelain=v1',
      '-z',
      '--untracked-files=all',
      '--no-renames',
    ),
    allowedPaths,
  );
  if (!paths.length && !removals.size) {
    report('No translation or review-status changes to publish.\n');
    return;
  }
  const pairList = [...pairs]
    .sort()
    .map((pair) => `- \`${pair}\``)
    .join('\n');
  report(
    `Reviewed entries in this import plan: **${pairs.size}**\n\n${pairList}\n\n`,
  );
  git(
    'The import diff did not pass the Git whitespace check.',
    'diff',
    '--check',
  );
  try {
    preflight(resolve(root, 'frontend'), pairs);
  } catch {
    throw new Error(
      'The import did not pass the i18n delta check for previously validated text.',
    );
  }

  const branch = `i18n/import-${now.toISOString().slice(0, 10).replaceAll('-', '')}`;
  const branchRef = `refs/heads/${branch}`;
  const repoUrl = `${server}/${repo}`;
  const reportUrl = `${repoUrl}/actions/runs/${runId}#summary`;
  const references = removals.size
    ? usageByKey(resolve(root, 'frontend'), inventory)
    : new Map();
  const removalList = [...removals]
    .sort()
    .map((key) => {
      const usages = [...new Set(references.get(key) ?? [])].sort();
      return (
        '- `' +
        key +
        '` (fr) — ' +
        (usages.length
          ? usages.map((usage) => `\`${usage}\``).join(', ')
          : 'no exact usages found')
      );
    })
    .join('\n');
  const propagatedList = [...propagatedPairs]
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([pair, original]) => {
      const language = pair.slice(pair.lastIndexOf('(') + 1, -1);
      return `- \`${original} (${language})\` → \`${pair}\``;
    })
    .join('\n');
  const body = prBody(reportUrl, pairList, propagatedList, removalList);
  if (body.length > 65_536) {
    throw new Error(
      'The review list exceeds GitHub’s PR body limit. No branch was pushed.',
    );
  }
  const listPulls = (query) => {
    try {
      return JSON.parse(
        command(
          'Could not list pull requests.',
          'gh',
          'api',
          '--paginate',
          '--slurp',
          `repos/${repo}/pulls?per_page=100&${query}`,
        ),
      ).flat();
    } catch {
      throw new Error('Could not list pull requests; no branch was pushed.');
    }
  };
  const fromRepo = (pr) =>
    pr.head?.repo?.full_name?.toLowerCase() === repo.toLowerCase();
  const sameDay = listPulls(
    `state=all&head=${encodeURIComponent(`${repo.split('/')[0]}:${branch}`)}`,
  ).find((pr) => fromRepo(pr) && pr.head.ref === branch);
  const existing =
    sameDay ??
    listPulls(`state=open&base=${baseBranch}`).find(
      (pr) => fromRepo(pr) && importBranch.test(pr.head.ref),
    );
  if (existing) {
    if (!Number.isSafeInteger(existing.number) || existing.number < 1) {
      throw new Error('Could not identify the existing import pull request.');
    }
    report(
      `Skipped publication: [import PR #${existing.number}](${repoUrl}/pull/${existing.number}) already exists. This run did not update it.\n`,
    );
    return;
  }

  const base = git(
    'Could not identify the checkout commit.',
    'rev-parse',
    'HEAD',
  ).trim();
  const mainRef = `refs/heads/${baseBranch}`;
  const remote = git(
    'Could not check the remote import branch.',
    ...credentialOptions,
    'ls-remote',
    '--refs',
    'origin',
    mainRef,
    branchRef,
  )
    .trim()
    .split('\n');
  if (remote.some((line) => line.endsWith(`\t${branchRef}`))) {
    throw new Error(
      'The dated import branch already exists without a matching PR. Inspect it before retrying; it was not changed.',
    );
  }
  if (!remote.includes(`${base}\t${mainRef}`)) {
    throw new Error(
      'The checkout no longer matches remote main. Rerun the import from current main.',
    );
  }

  git('Could not create the local import branch.', 'switch', '-c', branch);
  if (paths.length)
    git(
      'Could not stage the import diff.',
      '--literal-pathspecs',
      'add',
      '--',
      ...paths,
    );
  git(
    'Could not commit the import diff.',
    '-c',
    `user.name=${gitBot}`,
    '-c',
    `user.email=${gitBotEmail}`,
    'commit',
    ...(paths.length ? [] : ['--allow-empty']),
    '-m',
    title,
  );
  const head = git(
    'Could not identify the import commit.',
    'rev-parse',
    'HEAD',
  ).trim();
  command(
    'The import commit headline did not pass the project validator.',
    'python3',
    '-B',
    '-c',
    checkCommit,
    base,
    head,
    title,
    gitBot,
  );

  // An empty lease is create-only: even a racing fast-forward is rejected.
  git(
    'Could not create the remote import branch. No existing branch was updated.',
    ...credentialOptions,
    'push',
    `--force-with-lease=${branchRef}:`,
    'origin',
    `HEAD:${branchRef}`,
  );
  report(`Created remote branch \`${branch}\`.\n\n`);
  // Publish provenance before opening the draft so even its first CI run can
  // authenticate this exact head without trusting mutable PR or Git metadata.
  command(
    'Could not record import provenance after pushing. No draft was opened.',
    'gh',
    'api',
    '--method',
    'POST',
    `repos/${repo}/statuses/${head}`,
    '-f',
    'state=success',
    '-f',
    `context=${importStatusContext(branch)}`,
    '-f',
    `target_url=${reportUrl}`,
  );
  const url = command(
    'Could not open the draft PR after pushing. Inspect the branch and open a draft manually if needed.',
    'gh',
    'pr',
    'create',
    '--repo',
    repo,
    '--base',
    baseBranch,
    '--head',
    branch,
    '--draft',
    '--title',
    title,
    '--body',
    body,
  ).trim();
  const prNumber = url.slice(`${repoUrl}/pull/`.length);
  if (!url.startsWith(`${repoUrl}/pull/`) || !/^\d+$/.test(prNumber)) {
    throw new Error(
      'Could not confirm the draft PR URL. Check GitHub before retrying.',
    );
  }
  report(`Opened [draft PR #${prNumber}](${url}).\n`);
}

if (
  process.argv[1] &&
  resolve(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  const root = fileURLToPath(new URL('../../', import.meta.url));
  try {
    publishImport({ root, summaryPath: process.argv[2] ?? '' });
  } catch (error) {
    const message = error.code
      ? 'Could not write the Actions import report.'
      : error.message;
    if (process.env.GITHUB_STEP_SUMMARY) {
      try {
        appendFileSync(
          process.env.GITHUB_STEP_SUMMARY,
          `\nPublication failed: ${message}\n`,
        );
      } catch {
        // The sanitized error still reaches the step log if the report is unavailable.
      }
    }
    console.error(message);
    process.exitCode = 1;
  }
}
