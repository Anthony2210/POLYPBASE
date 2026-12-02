import { readFileSync, writeFileSync } from 'node:fs';

import { resolve } from 'node:path';

import ts from 'typescript';

import {
  placeholderNames,
  roles,
  sha256,
  sourceLanguages,
  statusDirectory,
} from './i18n-sections.mjs';

// Reviewers edit only the three reviewer columns of this bot-owned tab.
export const TAB_TITLE = 'À vérifier';
// Second bot-owned tab holding the previous "À vérifier" cells as an in-sheet
// backup. It stays inside the private spreadsheet and is never uploaded.
export const BACKUP_TAB_TITLE = 'À vérifier (sauvegarde)';

export const SHEET_HEADER = [
  'section',
  'key',
  'language',
  'reason',
  'FR source',
  'current text',
  'reviewer role',
  'Validation',
  'Correction',
  'Remarks',
];

const REVIEWER_COLUMNS = ['Validation', 'Correction', 'Remarks'];
export const REASON_AI = 'AI text';
export const REASON_SOURCE_CHANGED = 'source changed';

/** Queue rows for every (key, language) needing review, in a stable order. */
export function buildReviewQueue(inventory) {
  const queue = [];
  for (const [slug, section] of [...inventory.sections.entries()].sort()) {
    for (const entry of [...section.entries.values()].sort((a, b) =>
      a.key < b.key ? -1 : a.key > b.key ? 1 : 0,
    )) {
      for (const language of ['en', 'ja']) {
        const record = entry.statuses[language];
        if (!record) continue;
        const source = entry.values[sourceLanguages[language]];
        let reason;
        if (record.status === 'ai') reason = REASON_AI;
        else if (record.source_sha256 !== sha256(source))
          reason = REASON_SOURCE_CHANGED;
        else continue;
        queue.push({
          section: slug,
          key: entry.key,
          language,
          reason,
          frSource: entry.values.fr,
          currentText: entry.values[language],
          role: roles[language],
        });
      }
    }
  }
  return queue;
}

const rowId = (row) => `${row.section} ${row.key} ${row.language}`;

/**
 * Parse a tab snapshot (array of row arrays, or a values.get response) into
 * row objects keyed by header name. Throws if the header is not the bot's.
 */
export function parseSheetValues(values) {
  const rows = Array.isArray(values) ? values : values?.values;
  if (!Array.isArray(rows)) throw new Error('expected an array of rows');
  if (!rows.length) return { index: null, rows: [] };
  const header = rows[0].map((cell) => String(cell ?? ''));
  if (
    header.length !== SHEET_HEADER.length ||
    !SHEET_HEADER.every((name) => header.includes(name))
  )
    throw new Error('unexpected tab header');
  const index = new Map(header.map((name, i) => [name, i]));
  const parsed = rows.slice(1).map((row) => {
    const object = {};
    for (const [name, i] of index) object[name] = String(row?.[i] ?? '');
    return object;
  });
  return { index, rows: parsed };
}

/**
 * Rebuild the tab rows from the queue. Reviewer columns are carried over by
 * (section, key, language) only when the FR source and current text are
 * unchanged, so a changed text loses its old "Done".
 */
export function buildSheetRows(queue, previousRows) {
  const previous = new Map(previousRows.map((row) => [rowId(row), row]));
  const rows = [SHEET_HEADER];
  const changes = [];
  const seen = new Set();
  for (const item of queue) {
    const id = rowId(item);
    seen.add(id);
    const old = previous.get(id);
    let reviewer = ['', '', ''];
    let kind;
    if (
      old &&
      old['FR source'] === item.frSource &&
      old['current text'] === item.currentText
    ) {
      reviewer = REVIEWER_COLUMNS.map((name) => old[name]);
      kind = reviewer.some(Boolean) ? 'carried' : 'unchanged';
    } else {
      kind = old ? 'reset' : 'added';
    }
    if (kind === 'reset' && old.Validation.trim().toLowerCase() === 'done')
      changes.push({ kind: 'lost-done', id, detail: 'text changed' });
    else changes.push({ kind, id });
    rows.push([
      item.section,
      item.key,
      item.language,
      item.reason,
      item.frSource,
      item.currentText,
      item.role,
      ...reviewer,
    ]);
  }
  for (const [id, row] of previous)
    if (!seen.has(id))
      changes.push({ kind: 'removed', id, detail: row.reason });
  return { rows, changes };
}

/** Exact tab cells as tab-separated lines, one per row including header. */
export function formatSheetRows(rows) {
  return rows
    .map((row) =>
      row.map((cell) => String(cell).replace(/\t/g, ' ')).join('\t'),
    )
    .join('\n');
}

export function formatChanges(changes) {
  const label = {
    added: '+ added',
    carried: '~ carried over reviewer cells',
    unchanged: '= unchanged',
    reset: '! reset reviewer cells (text changed)',
    'lost-done': '! lost Done (text changed)',
    removed: '- removed',
  };
  return changes.map(({ kind, id, detail }) => {
    const suffix = detail ? ` (${detail})` : '';
    return `${label[kind]}: ${id}${suffix}`;
  });
}

export function formatExportDryRun({
  rows,
  changes,
  spreadsheetId,
  previous,
  catalogTabs = [],
}) {
  // The spreadsheet id is never printed; only whether it is configured.
  const lines = [
    'i18n sheet sync export (dry-run)',
    `Spreadsheet: ${spreadsheetId ? '(set, masked)' : '(unset)'}  Tab: ${TAB_TITLE}`,
    `Queue: ${rows.length - 1} rows to write`,
    '',
    'Exact rows that would be written (tab-separated):',
    formatSheetRows(rows),
    '',
  ];
  if (previous) {
    lines.push('Planned changes vs the previous tab snapshot:');
    lines.push(...formatChanges(changes));
  } else {
    lines.push(
      'Planned changes: reviewer columns are carried over at apply time ' +
        'by (key, language) when the source and current text are unchanged.',
    );
  }
  for (const [title, tabRows] of catalogTabs) {
    lines.push(
      '',
      `Tab: ${title} (${tabRows.length - 1} rows)`,
      formatSheetRows(tabRows),
    );
  }
  lines.push(
    '',
    'At apply time, the previous queue becomes the backup and Sections remarks are carried over by name.',
    'Dry-run: no Google call was made and nothing was written. ' +
      'Re-run with --apply to write the bot-owned tabs.',
  );
  return lines.join('\n');
}

function entryFor(inventory, row) {
  const section = inventory.sections.get(row.section);
  const entry = section?.entries.get(row.key);
  if (
    !entry ||
    !Object.hasOwn(entry.values, row.language) ||
    !entry.statuses[row.language]
  )
    return { section, entry: null };
  return { section, entry };
}

/**
 * Plan the import of a tab snapshot into the section and status files.
 * Returns plans to apply plus refused and skipped rows with reasons.
 */
export function planImport(values, inventory, retirements = {}) {
  const { rows } = parseSheetValues(values);
  const plans = [];
  const refused = [];
  const skipped = [];
  const seen = new Set();
  for (const row of rows) {
    const id = rowId(row);
    if (seen.has(id)) {
      refused.push({
        id,
        reason: 'duplicate row for the same (key, language)',
      });
      continue;
    }
    seen.add(id);
    if (!['en', 'ja'].includes(row.language)) {
      skipped.push({
        id,
        reason: `unknown language ${JSON.stringify(row.language)}`,
      });
      continue;
    }
    const { section, entry } = entryFor(inventory, row);
    if (!section || !entry) {
      const retirement = Object.hasOwn(retirements, row.key)
        ? retirements[row.key]
        : null;
      if (retirement) {
        skipped.push({
          id,
          reason:
            retirement === 'removed'
              ? 'key was retired without a replacement'
              : `moved to ${retirement}`,
          retiredKey: row.key,
          language: row.language,
        });
        continue;
      }
      skipped.push({
        id,
        reason: 'unknown (section, key, language) in the repository',
      });
      continue;
    }
    if (row['reviewer role'] !== roles[row.language]) {
      refused.push({
        id,
        reason: `expected reviewer role ${roles[row.language]}`,
      });
      continue;
    }
    if (
      row['FR source'] !== entry.values.fr ||
      row['current text'] !== entry.values[row.language]
    ) {
      skipped.push({
        id,
        reason: 'stale row: source or current text changed since the export',
      });
      continue;
    }
    const correction = row.Correction.trim();
    const validation = row.Validation.trim().toLowerCase();
    // Product decision: a correction without Done does not validate.
    if (correction && validation !== 'done') {
      skipped.push({ id, reason: 'correction waiting for Done validation' });
      continue;
    }
    if (correction) {
      if (correction.startsWith('=')) {
        refused.push({
          id,
          reason: 'correction starts with = (formulas are not allowed)',
        });
        continue;
      }
      let names;
      try {
        names = placeholderNames(correction);
      } catch {
        refused.push({
          id,
          reason: 'correction has malformed placeholder braces',
        });
        continue;
      }
      if (
        JSON.stringify(names) !==
        JSON.stringify(placeholderNames(entry.values.fr))
      ) {
        refused.push({ id, reason: 'correction drops or adds {placeholders}' });
        continue;
      }
      if (correction.includes('·')) {
        refused.push({
          id,
          reason: 'correction contains a middle dot (U+00B7)',
        });
        continue;
      }
    }
    const source = entry.values[sourceLanguages[row.language]];
    const newStatus = {
      status: 'validated',
      source_sha256: sha256(source),
      reviewer: roles[row.language],
    };
    const oldStatus = entry.statuses[row.language];
    if (!correction && validation !== 'done') {
      skipped.push({ id, reason: 'no Done validation and no correction' });
      continue;
    }
    if (
      (!correction || correction === entry.values[row.language]) &&
      oldStatus.status === 'validated' &&
      oldStatus.source_sha256 === newStatus.source_sha256
    ) {
      skipped.push({
        id,
        reason: 'already validated with the current source hash',
      });
      continue;
    }
    plans.push({
      section: row.section,
      sectionPath: section.path,
      statusPath: `${statusDirectory}/${row.section}.json`,
      key: row.key,
      language: row.language,
      action: correction ? 'correction' : 'done',
      oldValue: entry.values[row.language],
      newValue: correction || entry.values[row.language],
      oldStatus,
      newStatus,
    });
  }
  return { plans, refused, skipped };
}

/** Serialize a value as a single-quoted TypeScript string literal. */
export function serializeStringLiteral(value) {
  let out = "'";
  for (const char of value) {
    const code = char.codePointAt(0);
    if (char === '\\') out += '\\\\';
    else if (char === "'") out += "\\'";
    else if (char === '\n') out += '\\n';
    else if (char === '\r') out += '\\r';
    else if (char === '\t') out += '\\t';
    else if (code < 0x20 || code === 0x7f)
      out += `\\u${code.toString(16).padStart(4, '0')}`;
    else out += char;
  }
  return `${out}'`;
}

/**
 * Replace the string literal of one (key, language) in a section file,
 * keeping every other byte of the file unchanged.
 */
export function replaceSectionValue(source, path, key, language, value) {
  const file = ts.createSourceFile(
    path,
    source,
    ts.ScriptTarget.Latest,
    true,
    ts.ScriptKind.TS,
  );
  if (file.parseDiagnostics.length)
    throw new Error(`${path}: invalid TypeScript`);
  const [statement] = file.statements;
  const declaration = statement?.declarationList?.declarations?.[0];
  const find = (node, name) => {
    if (!node || !ts.isObjectLiteralExpression(node)) return null;
    for (const property of node.properties) {
      if (
        ts.isPropertyAssignment(property) &&
        (ts.isIdentifier(property.name) || ts.isStringLiteral(property.name)) &&
        property.name.text === name
      )
        return property.initializer;
    }
    return null;
  };
  const entry = find(declaration?.initializer, key);
  const literal = find(entry, language);
  if (!literal || !ts.isStringLiteral(literal))
    throw new Error(`${path}: ${key}.${language}: expected a string literal`);
  const start = literal.getStart(file);
  const end = literal.getEnd();
  return {
    source:
      source.slice(0, start) +
      serializeStringLiteral(value) +
      source.slice(end),
    line: file.getLineAndCharacterOfPosition(start).line + 1,
  };
}

const detectEol = (source) => (source.includes('\r\n') ? '\r\n' : '\n');

/**
 * Apply import plans to the section and status files of a frontend directory.
 * With write=false nothing is written; returns a diff summary either way.
 */
export function applyImport(plans, directory, { write }) {
  const bySection = new Map();
  const byStatus = new Map();
  for (const plan of plans) {
    if (!bySection.has(plan.sectionPath)) bySection.set(plan.sectionPath, []);
    bySection.get(plan.sectionPath).push(plan);
    if (!byStatus.has(plan.statusPath)) byStatus.set(plan.statusPath, []);
    byStatus.get(plan.statusPath).push(plan);
  }
  const lines = [];
  const counts = { validated: 0, corrections: 0 };
  for (const [path, group] of [...bySection.entries()].sort()) {
    let source = readFileSync(resolve(directory, path), 'utf8');
    for (const plan of [...group].sort((a, b) => (a.key < b.key ? -1 : 1))) {
      if (plan.action !== 'correction') continue;
      const replaced = replaceSectionValue(
        source,
        path,
        plan.key,
        plan.language,
        plan.newValue,
      );
      source = replaced.source;
      counts.corrections += 1;
      lines.push(
        `${path}:${replaced.line}: ${plan.key}.${plan.language}: ` +
          `${JSON.stringify(plan.oldValue)} -> ${JSON.stringify(plan.newValue)}`,
      );
    }
    if (write) writeFileSync(resolve(directory, path), source);
  }
  for (const [path, group] of [...byStatus.entries()].sort()) {
    const file = resolve(directory, path);
    const source = readFileSync(file, 'utf8');
    const eol = detectEol(source);
    const records = JSON.parse(source);
    for (const plan of group) {
      records[plan.key][plan.language] = plan.newStatus;
      if (plan.action === 'done') counts.validated += 1;
      const hashNote =
        plan.oldStatus.source_sha256 === plan.newStatus.source_sha256
          ? 'source hash unchanged'
          : 'source hash updated';
      lines.push(
        `${path}: ${plan.key}.${plan.language}: ${plan.oldStatus.status} -> ` +
          `validated [${plan.newStatus.reviewer}, ${hashNote}]`,
      );
    }
    if (write) {
      const endsWithNewline = source.endsWith('\n');
      let output = JSON.stringify(records, null, 2).replace(/\n/g, eol);
      if (endsWithNewline) output += eol;
      writeFileSync(file, output);
    }
  }
  return { lines, counts };
}

export function formatImportReport({
  refused,
  skipped,
  applied,
  source,
  write,
}) {
  const lines = [
    `i18n sheet sync import (${write ? 'applied' : 'dry-run'})`,
    `Source: ${source}`,
  ];
  for (const plan of applied?.plans ?? []) {
    const label =
      plan.action === 'correction' ? 'correction' : 'Done, no correction';
    lines.push(
      `${plan.section} ${plan.key} ${plan.language}: ${label} -> validated ` +
        `[${plan.newStatus.reviewer}]`,
    );
  }
  for (const row of refused) lines.push(`REFUSED ${row.id}: ${row.reason}`);
  for (const row of skipped) lines.push(`SKIPPED ${row.id}: ${row.reason}`);
  if (applied) lines.push(...applied.lines);
  const corrections = applied?.counts.corrections ?? 0;
  lines.push(
    `Summary: ${applied?.counts.validated ?? 0} validated, ` +
      `${corrections} correction${corrections === 1 ? '' : 's'}, ` +
      `${refused.length} refused, ${skipped.length} skipped`,
  );
  lines.push(
    write
      ? 'Files were updated in the working tree; no commit or PR was created.'
      : 'Dry-run: no file was written. Re-run with --apply to update the files.',
  );
  return lines.join('\n');
}

/** Read a local tab snapshot: an array of rows or a values.get response. */
export function readSheetSnapshot(path) {
  return JSON.parse(readFileSync(path, 'utf8'));
}
