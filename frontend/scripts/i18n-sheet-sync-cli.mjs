import { readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';

import { fileURLToPath } from 'node:url';

import {
  BACKUP_TAB_TITLE,
  TAB_TITLE,
  buildReviewQueue,
  buildSheetRows,
  formatExportDryRun,
  formatImportReport,
  parseSheetValues,
  planImport,
  applyImport,
  readSheetSnapshot,
} from './i18n-sheet-sync.mjs';
import { frontendDirectory, readSections } from './i18n-sections.mjs';
import {
  buildCatalogTabs,
  readSheetSectionMetadata,
  SECTIONS_TAB_TITLE,
  TRANSLATIONS_TAB_TITLE,
} from './i18n-sheet-catalog.mjs';

const USAGE = `Usage:
  node scripts/i18n-sheet-sync-cli.mjs export [--apply] [--dry-run]
      [--frontend <dir>] [--previous <tab-snapshot.json>]
  node scripts/i18n-sheet-sync-cli.mjs import (--from <tab-snapshot.json> | --sheet)
      [--apply] [--dry-run] [--frontend <dir>] [--pr-summary <file.json>]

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
  const queue = buildReviewQueue(inventory);
  const metadata = readSheetSectionMetadata(args.frontend);
  if (args.apply) {
    // Loaded only on --apply so a dry-run never touches the network path.
    const google = await import('./i18n-sheet-sync-google.mjs');
    const config = google.resolveConfig(process.env);
    const client = await google.createSheetsClient(config);
    const result = await google.syncBotTabs(client, queue, inventory, metadata);
    if (result.aborted) {
      console.error(`i18n sheet sync export aborted: ${result.reason}`);
      return 1;
    }
    console.log(
      `Wrote ${result.rows.length - 1} rows to tab ${JSON.stringify(TAB_TITLE)} ` +
        `(backup: ${BACKUP_TAB_TITLE}), ${result.translations.length - 1} translation rows, ` +
        `and ${result.sections.length - 1} section rows (spreadsheet id masked).`,
    );
    return 0;
  }
  const previous = args.previous
    ? parseSheetValues(readSheetSnapshot(args.previous)).rows
    : null;
  const { rows, changes } = buildSheetRows(queue, previous ?? []);
  const { translations, sections } = buildCatalogTabs(inventory, metadata);
  console.log(
    formatExportDryRun({
      rows,
      changes,
      spreadsheetId: process.env.I18N_SHEET_SPREADSHEET_ID,
      previous: Boolean(previous),
      catalogTabs: [
        [TRANSLATIONS_TAB_TITLE, translations],
        [SECTIONS_TAB_TITLE, sections],
      ],
    }),
  );
  return 0;
}

function readRetiredKeys(directory) {
  let content;
  try {
    content = readFileSync(
      resolve(directory, 'src/i18n/key-retirements.json'),
      'utf8',
    );
  } catch (error) {
    if (error.code === 'ENOENT') return {};
    throw error;
  }
  const { version, keys } = JSON.parse(content);
  const isKey = (key) =>
    typeof key === 'string' && /^[A-Za-z][A-Za-z0-9_]*$/.test(key);
  if (
    version !== 1 ||
    !keys ||
    typeof keys !== 'object' ||
    Array.isArray(keys) ||
    Object.entries(keys).some(([key, target]) => !isKey(key) || !isKey(target))
  )
    throw new Error('Invalid i18n key retirement mapping');
  return keys;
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
    const client = await google.createSheetsClient({
      ...config,
      readOnly: true,
    });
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
  const { plans, refused, skipped } = planImport(
    values,
    inventory,
    readRetiredKeys(args.frontend),
  );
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
      JSON.stringify(plans.map(({ key, language }) => ({ key, language }))),
      'utf8',
    );
    return 0;
  }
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
