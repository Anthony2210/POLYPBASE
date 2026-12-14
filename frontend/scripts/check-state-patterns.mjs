import { execFileSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const scriptsDir = path.dirname(fileURLToPath(import.meta.url));
const frontendDir = path.resolve(scriptsDir, '..');
const repoRoot = path.resolve(frontendDir, '..');

const SHARED_STATE_HINT =
  'Use shared state components from src/components/states (LoadingState, LoadingBlock, EmptyState, InlineError, ListRefreshIndicator, StaleDataBanner, PageError, RouteErrorBoundary, SessionExpiredScreen).';

/**
 * Legacy hand-made loading, empty, and error patterns tracked by this guard.
 * New additions on changed lines fail; pre-existing occurrences only warn.
 */
export const LEGACY_STATE_PATTERNS = [
  {
    id: 'legacy-loader-block',
    category: 'loading',
    pattern: /\bloader-block\b/,
    replacement: 'LoadingState / LoadingBlock from src/components/states',
  },
  {
    id: 'legacy-skeleton-rows',
    category: 'loading',
    pattern: /<SkeletonRows\b|\bskeleton-(?:stack|row)\b/,
    replacement: 'LoadingState (shape="row") from src/components/states',
  },
  {
    id: 'legacy-inline-chart-loader',
    category: 'loading',
    pattern: /\bInlineChartLoader\b/,
    replacement: 'LoadingState (shape="chart") from src/components/states',
  },
  {
    id: 'legacy-lineage-inline-status',
    category: 'loading/error',
    pattern: /\blineage-inline-status\b/,
    replacement: 'LoadingState / InlineError from src/components/states',
  },
  {
    id: 'legacy-empty-state-class',
    category: 'empty',
    pattern:
      /\b(?:empty-state|zone-directory-empty|zone-probe-empty|chart-empty|export-no-result)\b/,
    replacement: 'EmptyState from src/components/states',
  },
  {
    id: 'legacy-application-error-notice',
    category: 'error',
    pattern: /\bApplicationErrorNotice\b/,
    replacement: 'PageError / SessionExpiredScreen from src/components/states',
  },
  {
    id: 'legacy-login-notice',
    category: 'error',
    pattern: /\blogin-notice\b/,
    replacement:
      'PageError / InlineError / StaleDataBanner from src/components/states',
  },
  {
    id: 'legacy-probe-error-div',
    category: 'error',
    pattern: /<div\b[^>]*\bprobe-series-status\b/,
    replacement: 'InlineError from src/components/states',
  },
  {
    id: 'legacy-inventory-empty-div',
    category: 'empty',
    pattern: /<div\b[^>]*\bbox-inventory-empty\b/,
    replacement: 'EmptyState from src/components/states',
  },
];

const EXEMPT_FILES = new Set([
  'frontend/src/components/PageLoader.tsx',
  'frontend/src/components/SkeletonRows.tsx',
  'frontend/src/components/ApplicationErrorNotice.tsx',
  'frontend/src/components/ErrorBoundary.tsx',
]);

export function isCheckedFrontendFile(repoRelativePath) {
  const normalized = repoRelativePath.replaceAll('\\', '/');
  if (!normalized.startsWith('frontend/src/')) return false;
  if (!/\.(?:ts|tsx)$/.test(normalized)) return false;
  if (/\.test\.(?:ts|tsx)$/.test(normalized)) return false;
  if (normalized.startsWith('frontend/src/components/states/')) return false;
  if (EXEMPT_FILES.has(normalized)) return false;
  return true;
}

export function scanSource(source, filePath, addedLines = null) {
  const lines = source.split(/\r?\n/);
  const errors = [];
  const warnings = [];

  for (let index = 0; index < lines.length; index += 1) {
    const lineNumber = index + 1;
    const line = lines[index];
    for (const rule of LEGACY_STATE_PATTERNS) {
      if (!rule.pattern.test(line)) continue;
      const finding = {
        file: filePath,
        line: lineNumber,
        id: rule.id,
        category: rule.category,
        replacement: rule.replacement,
      };
      if (addedLines && addedLines.has(lineNumber)) {
        errors.push(finding);
      } else {
        warnings.push(finding);
      }
    }
  }

  return { errors, warnings };
}

export function parseAddedLinesFromDiff(diffText) {
  const added = new Set();
  let currentLine = 0;
  for (const line of diffText.split(/\r?\n/)) {
    const hunk = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,(\d+))? @@/.exec(line);
    if (hunk) {
      currentLine = Number(hunk[1]);
      continue;
    }
    if (line.startsWith('+++') || line.startsWith('---')) continue;
    if (line.startsWith('+')) {
      added.add(currentLine);
      currentLine += 1;
    } else if (!line.startsWith('-')) {
      currentLine += 1;
    }
  }
  return added;
}

function runGit(args) {
  return execFileSync('git', args, {
    cwd: repoRoot,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  });
}

function resolveBaseSha(explicitBase) {
  if (explicitBase) {
    return runGit(['merge-base', explicitBase, 'HEAD']).trim();
  }
  for (const ref of ['refs/remotes/origin/main', 'refs/heads/main']) {
    try {
      const sha = runGit(['rev-parse', '--verify', '--quiet', ref]).trim();
      if (sha) return runGit(['merge-base', sha, 'HEAD']).trim();
    } catch {
      // Try next fallback reference.
    }
  }
  return null;
}

function listAllSourceFiles(dir) {
  const files = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      files.push(...listAllSourceFiles(full));
    } else {
      const rel = path.relative(repoRoot, full).replaceAll('\\', '/');
      if (isCheckedFrontendFile(rel)) files.push(rel);
    }
  }
  return files;
}

function formatFinding(severity, finding) {
  return `${finding.file}:${finding.line}: [${severity}] ${finding.id} (${finding.category}) — use ${finding.replacement}`;
}

function main() {
  const args = process.argv.slice(2);
  const scanAll = args.includes('--all');
  const baseIndex = args.indexOf('--base');
  const explicitBase = baseIndex >= 0 ? args[baseIndex + 1] : null;

  if (scanAll) {
    const allFiles = listAllSourceFiles(path.join(frontendDir, 'src'));
    let warningCount = 0;
    for (const file of allFiles) {
      const source = readFileSync(path.join(repoRoot, file), 'utf8');
      const { warnings } = scanSource(source, file, null);
      for (const warning of warnings) {
        warningCount += 1;
        console.log(formatFinding('warn', warning));
      }
    }
    console.log(
      `State patterns inventory: ${allFiles.length} files scanned, ${warningCount} legacy warnings.`,
    );
    return;
  }

  const base = resolveBaseSha(explicitBase);
  if (!base) {
    console.log(
      'State patterns guard skipped: neither origin/main nor main is available.',
    );
    return;
  }

  const changedOutput = runGit([
    'diff',
    '--name-only',
    '--diff-filter=AMT',
    `${base}...HEAD`,
    '--',
    'frontend/src',
  ]);
  const changedFiles = changedOutput
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((file) => file && isCheckedFrontendFile(file));

  const allErrors = [];
  const allWarnings = [];

  for (const file of changedFiles) {
    const absolute = path.join(repoRoot, file);
    if (!existsSync(absolute)) continue;
    const source = readFileSync(absolute, 'utf8');
    const diff = runGit(['diff', '-U0', `${base}...HEAD`, '--', file]);
    const addedLines = parseAddedLinesFromDiff(diff);
    const { errors, warnings } = scanSource(source, file, addedLines);
    allErrors.push(...errors);
    allWarnings.push(...warnings);
  }

  for (const warning of allWarnings) {
    console.warn(formatFinding('warn', warning));
  }
  for (const error of allErrors) {
    console.error(formatFinding('error', error));
  }

  if (allErrors.length > 0) {
    console.error('');
    console.error(
      `Found ${allErrors.length} new hand-made loading/empty/error pattern(s) in changed frontend files.`,
    );
    console.error(SHARED_STATE_HINT);
    process.exitCode = 1;
    return;
  }

  console.log(
    `State patterns guard OK: ${changedFiles.length} changed file(s) checked, 0 new legacy patterns (${allWarnings.length} existing warning(s)).`,
  );
}

if (
  process.argv[1] &&
  path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  main();
}
