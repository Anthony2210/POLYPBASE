import { readdirSync, readFileSync } from 'node:fs';
import { posix, resolve } from 'node:path';
import ts from 'typescript';
import { readRetirements } from './i18n-key-retirements.mjs';
import { frontendDirectory, readSections } from './i18n-sections.mjs';
import { retainedAuditPresentationCopy } from './audit-presentation-retained-copy.mjs';
import { retainedPr2Copy } from './pr2-retained-copy.mjs';
import { retainedSpeciesCopy } from './species-strains-retained-copy.mjs';

// Exact keys only. These are retention decisions, not evidence of source use.
export const usageExceptions = Object.freeze({
  ...retainedAuditPresentationCopy,
  ...retainedSpeciesCopy,
  ...retainedPr2Copy,
  ...Object.fromEntries(
    [
      'zoneBoxesDirectoryAction',
      'zoneCapacityMissing',
      'zoneProbesTitle',
      'zoneSalinityCreateAction',
      'zoneSalinityLatestTitle',
      'zoneSalinityNoReading',
    ].map((key) => [
      key,
      'The location sheet header replaced this copy. Retain the translations and review history until a dead-key batch.',
    ]),
  ),
  adminTransferText:
    'B01 deferred transfer introduction (register T012); B03/B06 explicitly preserve it pending a transfer-screen decision.',
  manualTemperatureForbidden:
    'B02 deferred legacy temperature refusal with no source usage; B03/B06 explicitly preserve it pending permission-copy review.',
  manualTemperatureTitle:
    'Retain the approved catalog copy as glossary evidence for manual-temperature; the entry dialog now reuses the validated action key for its matching title and button.',
  ...Object.fromEntries(
    [
      'adminEnvironmentNoProbe',
      'adminEnvironmentProbePanel',
      'adminEnvironmentProbesCount',
      'adminProbeNoZone',
      'adminZoneProbes',
      'adminZonesProbesTitle',
    ].map((key) => [
      key,
      'Legacy Administration probe copy; retain pending the deferred probe phase.',
    ]),
  ),
  ...Object.fromEntries(
    ['temperatureAverage', 'temperatureControl'].map((key) => [
      key,
      'Location chart rework: the thermal summary was removed. Retain the validated English and Japanese translations.',
    ]),
  ),
  boxLifecycleReuseLastLocation:
    'Reactivation uses a shorter action label. Retain the reviewed translations until a dead-key batch.',
  ...Object.fromEntries(
    [
      'moveDialogCurrent',
      'moveDialogNoHistory',
      'moveDialogUnknownEnd',
      'moveHistoryArrival',
      'moveHistoryDeparture',
    ].map((key) => [
      key,
      'Location history no longer appears in the Move dialog. Retain the reviewed translations until a dead-key batch.',
    ]),
  ),
  boxSalinityShort:
    'Box header repair: the header now uses the full zoneSalinity label. Retain the validated English and Japanese translations pending a dead-key batch.',
  ...Object.fromEntries(
    [
      'adminAuditAllFamilies',
      'adminAuditFilterDate',
      'adminAuditFilterFamily',
      'auditLinkedActionAuthor',
      'auditLinkedActionsEmpty',
      'auditLinkedActionsTitle',
      'auditViewLinkedActions',
    ].map((key) => [
      key,
      'History screens migration: Administration History and Home My actions now use the projected journal API and full-screen Journal. Retain validated translations pending a dead-key batch.',
    ]),
  ),
  ...Object.fromEntries(
    [
      'adminWorkInProgress',
      'boxInventorySummary',
      'boxInventorySuspectedInactive',
    ].map((key) => [
      key,
      'Inventory two-views split removed the hidden SHOW_INVENTORY_SUMMARY block. Retain the reviewed translations until a dead-key batch.',
    ]),
  ),
});

export function isUsageSource(filename) {
  const path = filename.replaceAll('\\', '/');
  const parts = path.split('/');
  return (
    parts[0] === 'src' &&
    /\.(?:[cm]?[jt]sx?)$/.test(path) &&
    !/\.d\.[cm]?ts$/.test(path) &&
    parts[1] !== 'i18n' &&
    !parts.some((part) =>
      /^(?:__tests__|__mocks__|__fixtures__|tests?|fixtures?)$/i.test(part),
    ) &&
    !/^(?:test-|test\.)|\.(?:test|spec)\.[cm]?[jt]sx?$/i.test(parts.at(-1))
  );
}

function parse(filename, source) {
  const file = ts.createSourceFile(
    filename,
    source,
    ts.ScriptTarget.Latest,
    true,
  );
  if (file.parseDiagnostics.length) {
    const diagnostic = file.parseDiagnostics[0];
    const { line, character } = file.getLineAndCharacterOfPosition(
      diagnostic.start ?? 0,
    );
    throw new Error(
      `${filename}:${line + 1}:${character + 1}: invalid source: ${ts.flattenDiagnosticMessageText(diagnostic.messageText, ' ')}`,
    );
  }
  return file;
}

function unwrap(node) {
  while (
    node &&
    (ts.isParenthesizedExpression(node) ||
      ts.isAsExpression(node) ||
      ts.isTypeAssertionExpression(node) ||
      ts.isSatisfiesExpression(node))
  )
    node = node.expression;
  return node;
}

export function catalogKeys(filename, source, language) {
  const file = parse(filename, source);
  const declarations = file.statements
    .filter(ts.isVariableStatement)
    .filter(
      (statement) =>
        statement.modifiers?.some(
          (modifier) => modifier.kind === ts.SyntaxKind.ExportKeyword,
        ) && statement.declarationList.flags & ts.NodeFlags.Const,
    )
    .flatMap((statement) => [...statement.declarationList.declarations])
    .filter(
      (node) => ts.isIdentifier(node.name) && node.name.text === language,
    );
  const object =
    declarations.length === 1 && unwrap(declarations[0].initializer);
  if (!object || !ts.isObjectLiteralExpression(object)) {
    throw new Error(
      `${filename}: expected one exported const ${language} object literal; update the detector for a new catalog shape`,
    );
  }
  const keys = new Set();
  for (const property of object.properties) {
    if (
      !ts.isPropertyAssignment(property) ||
      (!ts.isIdentifier(property.name) && !ts.isStringLiteral(property.name))
    ) {
      throw new Error(
        `${filename}: unsupported catalog property; cannot safely inventory keys`,
      );
    }
    const key = property.name.text;
    if (keys.has(key))
      throw new Error(`${filename}: duplicate catalog key ${key}`);
    keys.add(key);
  }
  if (!keys.size)
    throw new Error(`${filename}: empty catalog; refusing an empty inventory`);
  return keys;
}

// Intentionally no binding/data-flow inference: exact literals cover maps,
// conditional expressions and literal unions; property accesses cover catalog aliases.
export function collectUsage(sources, keys) {
  const references = new Map();
  const files = [];
  for (const [filename, source] of sources) {
    if (!isUsageSource(filename)) continue;
    files.push(filename);
    const file = parse(filename, source);
    function record(key, node) {
      if (!keys.has(key)) return;
      const { line, character } = file.getLineAndCharacterOfPosition(
        node.getStart(file),
      );
      const locations = references.get(key) ?? [];
      locations.push(`${filename}:${line + 1}:${character + 1}`);
      references.set(key, locations);
    }
    function visit(node) {
      if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node))
        record(node.text, node);
      if (ts.isPropertyAccessExpression(node))
        record(node.name.text, node.name);
      ts.forEachChild(node, visit);
    }
    visit(file);
  }
  return { references, files: files.sort() };
}

export function analyzeUsage(
  catalogs,
  sources,
  exceptions = usageExceptions,
  retiredKeys = [],
) {
  const keys = new Set([...catalogs.fr, ...catalogs.en]);
  const { references, files } = collectUsage(
    sources,
    new Set([...keys, ...retiredKeys]),
  );
  const orphans = [...keys].filter((key) => !references.has(key)).sort();
  const errors = [];
  if (!files.length)
    errors.push(
      'No non-test src files scanned; check the source root and exclusions.',
    );
  for (const key of [...keys].sort()) {
    for (const language of ['fr', 'en']) {
      if (!catalogs[language].has(key))
        errors.push(
          `${language}.${key}: missing catalog key; restore FR/EN parity.`,
        );
    }
  }
  for (const key of retiredKeys) {
    if (references.has(key)) {
      errors.push(
        `${key}: retired key still referenced at ${references.get(key)[0]}.`,
      );
      references.delete(key);
    }
  }
  for (const [key, reason] of Object.entries(exceptions)) {
    if (typeof reason !== 'string' || !reason.trim())
      errors.push(`${key}: exception requires a concrete retention reason.`);
    if (!keys.has(key))
      errors.push(
        `${key}: stale exception: key is absent from catalogs; remove the exception.`,
      );
    else if (references.has(key))
      errors.push(
        `${key}: stale exception: source reference at ${references.get(key)[0]}; remove the exception.`,
      );
  }
  for (const key of orphans) {
    if (!Object.hasOwn(exceptions, key))
      errors.push(
        `${key}: no exact literal or property-access reference in non-test src. Review dynamic consumers before removal; retain only with an explicit, justified exact-key exception. Never delete catalogs automatically.`,
      );
  }
  return {
    errors,
    orphans,
    references,
    files,
    counts: { fr: catalogs.fr.size, en: catalogs.en.size },
  };
}

export function readUsageSources(directory = frontendDirectory) {
  const sources = new Map();
  function walk(relativeDirectory) {
    for (const entry of readdirSync(resolve(directory, relativeDirectory), {
      withFileTypes: true,
    })) {
      const filename = posix.join(relativeDirectory, entry.name);
      if (entry.isDirectory()) {
        if (filename !== 'src/i18n') walk(filename);
      } else if (entry.isFile() && isUsageSource(filename)) {
        sources.set(
          filename,
          readFileSync(resolve(directory, filename), 'utf8'),
        );
      }
    }
  }
  walk('src');
  return sources;
}

export function checkRepository(directory = frontendDirectory) {
  const { entries } = readSections(directory);
  const catalogs = { fr: new Set(entries.keys()), en: new Set(entries.keys()) };
  const sources = readUsageSources(directory);
  const retiredKeys = Object.keys(readRetirements(directory).keys);
  return {
    ...analyzeUsage(catalogs, sources, usageExceptions, retiredKeys),
    catalogs,
  };
}
