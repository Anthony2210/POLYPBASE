import { readFileSync, writeFileSync } from 'node:fs';

import { resolve } from 'node:path';

import ts from 'typescript';

export { planImport } from './i18n-sheet-import-plan.mjs';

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
        `${path}:${replaced.line}: ${plan.key}.${plan.language}: wording updated`,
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
      Object.assign(records[plan.key], plan.resetStatuses);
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
      plan.action === 'correction' ? 'correction' : 'Fait, no correction';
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

/** Read a local snapshot without echoing private cells on parse failure. */
export function readSheetSnapshot(path) {
  const source = readFileSync(path, 'utf8');
  try {
    return JSON.parse(source);
  } catch {
    throw new Error('Invalid JSON in local sheet snapshot');
  }
}
