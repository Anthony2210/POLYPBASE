import { readdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  allowlistKeys,
  analyzeCssOwnership,
  buildAllowlist,
  formatViolation,
  legacyCountsPerFile,
} from './css-ownership.mjs';

const scriptsRoot = path.dirname(fileURLToPath(import.meta.url));
const frontendRoot = path.resolve(scriptsRoot, '..');
const stylesRoot = path.join(frontendRoot, 'src', 'styles');
const allowlistPath = path.join(scriptsRoot, 'css-ownership-allowlist.json');
const updateAllowlist = process.argv.includes('--update-allowlist');
const jsonOutput = process.argv.includes('--json');

async function listCssFiles(directory) {
  const entries = await readdir(directory, { withFileTypes: true });
  const nested = await Promise.all(
    entries.map(async (entry) => {
      const absolutePath = path.join(directory, entry.name);
      return entry.isDirectory() ? listCssFiles(absolutePath) : [absolutePath];
    }),
  );
  return nested.flat().filter((file) => file.endsWith('.css'));
}

const cssFiles = await listCssFiles(stylesRoot);
const indexPath = path.join(stylesRoot, 'index.css');
const indexSource = await readFile(indexPath, 'utf8');
const mainSource = await readFile(
  path.join(frontendRoot, 'src', 'main.tsx'),
  'utf8',
);
const relative = (file) =>
  path.relative(stylesRoot, file).replaceAll('\\', '/');
const importedFiles = [
  ...indexSource.matchAll(/@import\s+['"](.+?\.css)['"]/g),
].map((match) => match[1].replace(/^\.\//, ''));
const expectedFiles = cssFiles
  .map(relative)
  .filter((file) => file !== 'index.css');
const errors = [];

for (const file of expectedFiles) {
  if (!importedFiles.includes(file))
    errors.push(`${file} is not imported by index.css.`);
}

for (const file of importedFiles) {
  if (!expectedFiles.includes(file))
    errors.push(`${file} is imported but does not exist.`);
}

for (const file of new Set(importedFiles)) {
  if (importedFiles.filter((candidate) => candidate === file).length > 1) {
    errors.push(`${file} is imported more than once.`);
  }
}

if (!mainSource.includes("import './styles/index.css';")) {
  errors.push('main.tsx must import styles/index.css.');
}

if (/styles\/(?!index\.css)[^'"\n]+\.css/.test(mainSource)) {
  errors.push(
    'main.tsx must not import a page or component stylesheet directly.',
  );
}

for (const legacyFile of ['app.css', 'phone.css']) {
  if (expectedFiles.includes(legacyFile))
    errors.push(`${legacyFile} is a retired legacy stylesheet.`);
}

const importantAllowList = new Set([
  'base.css',
  'components/primitives.css',
  'responsive/print.css',
]);

for (const filePath of cssFiles) {
  const file = relative(filePath);
  const source = await readFile(filePath, 'utf8');
  if (file !== 'index.css' && !source.trim()) errors.push(`${file} is empty.`);
  if (/font-size\s*:\s*clamp\(/i.test(source))
    errors.push(`${file} scales text with the viewport.`);
  if (/letter-spacing\s*:\s*-/i.test(source))
    errors.push(`${file} uses negative letter spacing.`);
  if (source.includes('!important') && !importantAllowList.has(file)) {
    errors.push(
      `${file} uses !important outside the accessibility or print allow-list.`,
    );
  }
  if (
    file.startsWith('pages/') &&
    /(^|\n)\s*(?::root|html|body)\b/.test(source)
  ) {
    errors.push(
      `${file} defines a global document selector inside a page layer.`,
    );
  }
}

// Ownership and token ratchet: parse every first-party stylesheet (src/styles,
// co-located component, styleguide and labo files; vendor CSS lives outside
// src/) and fail only on violations absent from the committed allowlist.
const allowlist = updateAllowlist
  ? { entries: {} }
  : JSON.parse(await readFile(allowlistPath, 'utf8'));
const analysis = await analyzeCssOwnership({
  frontendRoot,
  allowlistKeys: updateAllowlist ? new Set() : allowlistKeys(allowlist),
});

if (updateAllowlist) {
  await writeFile(
    allowlistPath,
    `${JSON.stringify(buildAllowlist(analysis.violations), null, 2)}\n`,
  );
  console.log(
    `Allowlist regenerated: ${analysis.violations.length} legacy entries written to ${path.relative(frontendRoot, allowlistPath)}.`,
  );
} else {
  for (const violation of analysis.violations) {
    errors.push(formatViolation(violation));
  }
}

const legacyPerFile = legacyCountsPerFile(analysis.legacy);
const allowlistEntryCount = updateAllowlist
  ? analysis.violations.length
  : allowlistKeys(allowlist).size;

if (!jsonOutput) {
  if (legacyPerFile.length) {
    const legacyTotal = legacyPerFile.reduce(
      (total, [, count]) => total + count,
      0,
    );
    console.log(
      `Legacy allowlisted CSS debt (ratchet): ${legacyTotal} entries`,
    );
    for (const [file, count] of legacyPerFile)
      console.log(`  ${count} ${file}`);
  }
  if (!updateAllowlist && analysis.stale.length) {
    console.log(
      `Note: ${analysis.stale.length} allowlist entries no longer match a rule; regenerate with node scripts/check-css.mjs --update-allowlist.`,
    );
  }
  if (!updateAllowlist) {
    console.log(
      'CSS metrics (lines; distinct font sizes / colors / radii / shadows / z-index / spacing):',
    );
    for (const [file, m] of Object.entries(analysis.metrics.perFile)) {
      console.log(
        `  ${file}: ${m.lines} lines; ${m.fontSizes.length} / ${m.colors.length} / ${m.radii.length} / ${m.shadows.length} / ${m.zIndexes.length} / ${m.spacings.length}`,
      );
    }
    const t = analysis.metrics.totals;
    console.log(
      `CSS metrics totals: ${t.files} files, ${t.lines} lines; distinct font sizes ${t.fontSizes}, colors ${t.colors}, radii ${t.radii}, shadows ${t.shadows}, z-index ${t.zIndexes}, spacing ${t.spacings}; allowlist ${allowlistEntryCount} entries`,
    );
  }
}

if (jsonOutput) {
  console.log(
    JSON.stringify(
      {
        files: analysis.files.length,
        metrics: analysis.metrics,
        allowlist: {
          entries: allowlistEntryCount,
          stale: analysis.stale.length,
        },
        legacy: {
          total: analysis.legacy.length,
          perFile: Object.fromEntries(legacyPerFile),
        },
        violations: analysis.violations,
      },
      null,
      2,
    ),
  );
}

if (errors.length) {
  console.error(`CSS architecture check failed:\n- ${errors.join('\n- ')}`);
  process.exit(1);
}

const lineCount = (
  await Promise.all(
    cssFiles.map(async (file) => {
      const source = await readFile(file, 'utf8');
      return source.split(/\r?\n/).filter((line) => line.trim()).length;
    }),
  )
).reduce((total, count) => total + count, 0);

if (!jsonOutput) {
  console.log(
    `CSS architecture OK: ${cssFiles.length} files, ${lineCount} non-empty source lines.`,
  );
  console.log(
    updateAllowlist
      ? `CSS ownership: ${analysis.files.length} first-party files scanned, allowlist regenerated.`
      : `CSS ownership OK: ${analysis.files.length} first-party files scanned, 0 new violations, ${analysis.legacy.length} legacy allowlisted.`,
  );
}
