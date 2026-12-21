import { writeFileSync } from 'node:fs';
import { resolve } from 'node:path';

import { fileURLToPath } from 'node:url';

import {
  formatImportReport,
  planImport,
  applyImport,
  readSheetSnapshot,
} from './i18n-sheet-sync.mjs';
import { frontendDirectory, readSections } from './i18n-sections.mjs';
import { readRetirements } from './i18n-key-retirements.mjs';
import {
  readSheetSectionMetadata,
  SECTIONS_TAB_TITLE,
  TRANSLATIONS_TAB_TITLE,
} from './i18n-sheet-catalog.mjs';
import {
  buildReviewerWorkbook,
  usageByKey,
} from './i18n-sheet-reviewer-tabs.mjs';

const USAGE = `Usage:
  node scripts/i18n-sheet-sync-cli.mjs export [--apply] [--dry-run]
      [--frontend <dir>] [--previous <tab-snapshot.json>]
  node scripts/i18n-sheet-sync-cli.mjs import (--from <tab-snapshot.json> | --sheet)
      [--apply] [--dry-run] [--frontend <dir>] [--pr-summary <file.json>]

--dry-run is the default: it prints the layout and planned changes without
any Google call (export) and without writing files (import). --apply performs
the Google write (export) or the file updates (import).`;

function parseArgs(argv) {
  const args = { apply: false, dryRun: true, frontend: frontendDirectory };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    const value = () => {
      i += 1;
      if (i >= argv.length) throw new Error(`${arg} expects a value`);
      return argv[i];
    };
    if (arg === 'export' || arg === 'import') args.command = arg;
    else if (arg === '--apply') {
      args.apply = true;
      args.dryRun = false;
    } else if (arg === '--dry-run') {
      args.apply = false;
      args.dryRun = true;
    } else if (arg === '--frontend') args.frontend = resolve(value());
    else if (arg === '--previous') args.previous = resolve(value());
    else if (arg === '--from') args.from = resolve(value());
    else if (arg === '--sheet') args.sheet = true;
    else if (arg === '--pr-summary') args.prSummary = resolve(value());
    else throw new Error(`unknown argument ${JSON.stringify(arg)}\n${USAGE}`);
  }
  if (args.command !== 'export' && args.command !== 'import')
    throw new Error(USAGE);
  if (args.command === 'import' && Boolean(args.from) === Boolean(args.sheet))
    throw new Error(
      `import needs exactly one of --from <file.json> or --sheet\n${USAGE}`,
    );
  if (args.command === 'export' && args.from)
    throw new Error(`export does not take --from\n${USAGE}`);
  if (args.apply && args.previous)
    throw new Error(`--previous is only used with --dry-run\n${USAGE}`);
  if (args.prSummary && (args.command !== 'import' || !args.apply))
    throw new Error('--pr-summary requires import --apply');
  return args;
}

async function exportCommand(args) {
  const inventory = readSections(args.frontend);

  const metadata = readSheetSectionMetadata(args.frontend);
  const { keys: retirements } = readRetirements(args.frontend);
  const references = usageByKey(args.frontend, inventory);
  if (args.apply) {
    // Loaded only on --apply so a dry-run never touches the network path.
    const google = await import('./i18n-sheet-sync-google.mjs');
    const config = google.resolveConfig(process.env);
    const client = await google.createSheetsClient(config);
    const result = await google.syncBotTabs(
      client,
      inventory,
      metadata,
      references,
      retirements,
    );
    if (result.aborted) {
      console.error(`i18n sheet sync export aborted: ${result.reason}`);
      return 1;
    }
    console.log(
      `Wrote ${result.translations.length - 1} translation rows and ${result.sections.length - 1} section rows (spreadsheet id masked).`,
    );
    logLayoutChanges(result);
    return 0;
  }
  const previous = args.previous ? readSheetSnapshot(args.previous) : [];
  const result = buildReviewerWorkbook(
    inventory,
    metadata,
    {
      previousTranslations: Array.isArray(previous)
        ? previous
        : previous.values,
      reviewNotes: previous.reviewNotes,
      previousReviewers: previous.reviewers,
      archiveTitle: previous.archiveTitle,
      retirements,
    },
    references,
  );
  for (const { title, data, groups, header } of Object.values(
    result.reviewerLayouts,
  ))
    console.log(
      title +
        ' (' +
        data.length +
        ' rows, ' +
        groups.length +
        ' groups): ' +
        header.join(' | '),
    );
  const { translations, sections, merges } = result;
  console.log(
    `i18n sheet sync export (dry-run): ${TRANSLATIONS_TAB_TITLE} (${translations.length - 1} rows), ${SECTIONS_TAB_TITLE} (${sections.length - 1} rows).`,
  );
  for (const [name, , , , , , start, end] of sections.slice(1)) {
    console.log(`- ${name}: ${start === '' ? 'no rows' : `${start}-${end}`}`);
  }
  logLayoutChanges(result);
  console.log(
    `Planned: clear old merges, apply ${merges.length} section merges, freeze at C2, reset validation and colors, hide the main backup and remove legacy review tabs.`,
  );
  console.log(
    'Archive order, widths, and spreadsheet locale are read only at apply time. No Google call was made.',
  );
  return 0;
}

function logLayoutChanges({
  unknownSections,
  sourceChanges,
  retiredSkipped = [],
}) {
  for (const slug of unknownSections)
    console.log(`Unconfigured section appended: ${slug}`);
  for (const { key, language } of sourceChanges)
    console.log(
      `Reviewer decision needs recheck after repository drift: ${key} (${language})`,
    );
  for (const { key, section } of retiredSkipped)
    console.log(
      `Skipped key without a current repository key: ${key} (${section || 'no section'})`,
    );
}

async function importCommand(args) {
  const inventory = readSections(args.frontend);
  const { keys: retiredKeys } = readRetirements(args.frontend);
  let values;
  let source;
  if (args.from) {
    values = readSheetSnapshot(args.from);
    if (!values?.reviewers)
      throw new Error(
        'Expected three reviewer tabs in the snapshot; export migrates legacy snapshots.',
      );
    source = 'local tab snapshot';
  } else {
    const google = await import('./i18n-sheet-sync-google.mjs');
    const config = google.resolveConfig(process.env);
    const client = await google.createSheetsClient({
      ...config,
      readOnly: true,
    });
    try {
      // Read-only: import never creates the tab and never writes to it.
      values = await client.readReviewerTabs();
    } catch (error) {
      if (error instanceof google.MissingTabError) {
        console.error(
          `i18n sheet sync import failed: ${error.message}; run export first. ` +
            'Import never creates the tab.',
        );
        return 1;
      }
      throw error;
    }
    source = 'reviewer tabs (read-only, spreadsheet id masked)';
  }
  const {
    plans,
    refused,
    skipped,
    removals = [],
  } = planImport(values, inventory, retiredKeys);
  if (args.prSummary) {
    // CI is public: never publish text, remarks, or sheet-provided identifiers.
    for (const row of skipped) {
      if (row.retiredKey)
        console.log(`SKIPPED ${row.retiredKey} ${row.language}: ${row.reason}`);
    }
    console.log(
      `Import: ${plans.length} planned, ${refused.length} refused, ${skipped.length} skipped.`,
    );
    if (refused.length) return 1;
    applyImport(plans, args.frontend, { write: true });
    writeFileSync(
      args.prSummary,
      JSON.stringify([
        ...plans.map(({ key, language, propagatedFrom }) => ({
          key,
          language,
          ...(propagatedFrom ? { propagatedFrom } : {}),
        })),
        ...removals.map(({ key, language }) => ({
          key,
          language,
          action: 'request-removal',
        })),
      ]),
      'utf8',
    );
    return 0;
  }
  for (const { key, language } of removals)
    console.log(`Requested removal: ${key} (${language})`);
  const applied = {
    plans,
    ...applyImport(plans, args.frontend, {
      write: args.apply && !refused.length,
    }),
  };
  console.log(
    formatImportReport({
      refused,
      skipped,
      applied,
      source,
      write: args.apply && !refused.length,
    }),
  );
  return refused.length ? 1 : 0;
}

if (
  process.argv[1] &&
  resolve(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  try {
    const args = parseArgs(process.argv.slice(2));
    const code =
      args.command === 'export'
        ? await exportCommand(args)
        : await importCommand(args);
    process.exitCode = code;
  } catch (error) {
    const message = process.argv.includes('--pr-summary')
      ? 'automated import failed before publication; diagnose privately with a local dry-run.'
      : error.message;
    const id = process.env.I18N_SHEET_SPREADSHEET_ID?.trim();
    console.error(
      `i18n sheet sync failed: ${id ? message.replaceAll(id, '(masked)') : message}`,
    );
    process.exitCode = 1;
  }
}
