import { resolve } from 'node:path';

import { fileURLToPath } from 'node:url';

import {
  TAB_TITLE,
  buildReviewQueue,
  buildSheetRows,
  formatChanges,
  formatExportDryRun,
  formatImportReport,
  parseSheetValues,
  planImport,
  applyImport,
  readSheetSnapshot,
} from './i18n-sheet-sync.mjs';
import { frontendDirectory, readSections } from './i18n-sections.mjs';

const USAGE = `Usage:
  node scripts/i18n-sheet-sync-cli.mjs export [--apply] [--dry-run]
      [--frontend <dir>] [--previous <tab-snapshot.json>]
  node scripts/i18n-sheet-sync-cli.mjs import (--from <tab-snapshot.json> | --sheet)
      [--apply] [--dry-run] [--frontend <dir>]

--dry-run is the default: it prints the exact rows and planned changes without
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
  return args;
}

async function exportCommand(args) {
  const inventory = readSections(args.frontend);
  const queue = buildReviewQueue(inventory);
  if (args.apply) {
    // Loaded only on --apply so a dry-run never touches the network path.
    const google = await import('./i18n-sheet-sync-google.mjs');
    const config = google.resolveConfig(process.env);
    const client = await google.createSheetsClient(config);
    const result = await google.syncBotTab(client, queue, {
      snapshotPath: process.env.I18N_SHEET_SYNC_SNAPSHOT,
    });
    if (result.aborted) {
      console.error(`i18n sheet sync export aborted: ${result.reason}`);
      return 1;
    }
    if (process.env.I18N_SHEET_SYNC_SNAPSHOT)
      console.log(
        `Previous tab snapshot saved to ${process.env.I18N_SHEET_SYNC_SNAPSHOT}.`,
      );
    console.log(
      `Wrote ${result.rows.length - 1} rows to tab ${JSON.stringify(TAB_TITLE)} ` +
        'of the configured spreadsheet (id never logged).',
    );
    for (const line of formatChanges(result.changes)) console.log(line);
    return 0;
  }
  const previous = args.previous
    ? parseSheetValues(readSheetSnapshot(args.previous)).rows
    : null;
  const { rows, changes } = buildSheetRows(queue, previous ?? []);
  console.log(
    formatExportDryRun({
      rows,
      changes,
      spreadsheetId: process.env.I18N_SHEET_SPREADSHEET_ID,
      previous: Boolean(previous),
    }),
  );
  return 0;
}

async function importCommand(args) {
  const inventory = readSections(args.frontend);
  let values;
  let source;
  if (args.from) {
    values = readSheetSnapshot(args.from);
    source = args.from;
  } else {
    const google = await import('./i18n-sheet-sync-google.mjs');
    const config = google.resolveConfig(process.env);
    const client = await google.createSheetsClient(config);
    try {
      // Read-only: import never creates the tab and never writes to it.
      values = await client.readTab();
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
    source = `tab "À vérifier" (read-only, spreadsheet id masked)`;
  }
  const { plans, refused, skipped } = planImport(values, inventory);
  const applied = {
    plans,
    ...applyImport(plans, args.frontend, { write: args.apply }),
  };
  console.log(
    formatImportReport({
      refused,
      skipped,
      applied,
      source,
      write: args.apply,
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
    console.error(`i18n sheet sync failed: ${error.message}`);
    process.exitCode = 1;
  }
}
