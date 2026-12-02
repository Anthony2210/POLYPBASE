import { readdirSync, readFileSync } from 'node:fs';
import { posix, resolve } from 'node:path';
import ts from 'typescript';
import { readRetirements } from './i18n-key-retirements.mjs';
import { frontendDirectory, readSections } from './i18n-sections.mjs';
import { retainedPr2Copy } from './pr2-retained-copy.mjs';
import { retainedSpeciesCopy } from './species-strains-retained-copy.mjs';

// Exact keys only. These are retention decisions, not evidence of source use.
export const usageExceptions = Object.freeze({
  ...retainedSpeciesCopy,
  ...retainedPr2Copy,
  exchangePreviewNotice:
    'B45 form preview (2026-11-18): modal notice explicitly removed at user request; retain the registered FR/EN key pending a dedicated i18n removal batch.',
  exchangePreviewBoxPlaceholder:
    'B45 form preview: the functional donation form replaced the free-text box field with a scoped picker. Retain this registered FR/EN key pending a dedicated i18n removal batch.',
  exchangePreviewInstitutionPlaceholder:
    'B45 form preview: the functional donation form replaced the free-text institution field with the authorized directory select. Retain this registered FR/EN key pending a dedicated i18n removal batch.',
  donationRefresh:
    'B44 institutional exchanges (2026-11-18): refresh button explicitly removed at user request; retain this exact FR/EN key registered during integration pending a dedicated i18n removal batch.',
  auditSummaryAlertResolved:
    'B03/B06 preservation decision: retain the legacy alert summary; current audit rendering uses auditDescriptionAlertResolved.',
  adminTransferText:
    'B01 deferred transfer introduction (register T012); B03/B06 explicitly preserve it pending a transfer-screen decision.',
  manualTemperatureForbidden:
    'B02 deferred legacy temperature refusal with no source usage; B03/B06 explicitly preserve it pending permission-copy review.',

  ...Object.fromEntries(
    ['historyYear', 'qrLabelDownload', 'qrLabelSelectionCount'].map((key) => [
      key,
      'Labels/QR and records-history UX fixes (2026-11-27): the QR dialog download button and the "(s)" selection count were removed, and the history date column moved from historyYear to historyDate. Validated EN/JA records block catalog deletion in check-i18n-sections --delta, so retain these keys pending an explicit i18n removal batch.',
    ]),
  ),

  ...Object.fromEntries(
    [
      'adminEnvironmentCapacityCount',
      'adminEnvironmentNoProbe',
      'adminEnvironmentNoZoneResults',
      'adminEnvironmentProbePanel',
      'adminEnvironmentProbesCount',
      'adminEnvironmentSearchPlaceholder',
      'adminEnvironmentSettingsPanel',
      'adminEnvironmentZonePanel',
      'adminEnvironmentZonesCount',
      'adminProbeNoZone',
      'adminZoneNoOrganization',
      'adminZoneProbes',
      'adminZonesProbesTitle',
    ].map((key) => [
      key,
      'Former disabled Administration environment workspace, replaced by Laboratory configuration (2026-11-04); retained until an explicit i18n removal batch decides its keys, including probe labels for the deferred probe phase.',
    ]),
  ),

  ...Object.fromEntries(
    [
      'historyBlocked',
      'historyEvidence',
      'historyEvidenceUnresolved',
      'historyProposedWeek',
      'historyReviewRequired',
    ].map((key) => [
      key,
      'Tracking cleanup (2026-11-06): explicitly removed from the movement UI; retain the historical catalogs and Japanese review provenance rather than expanding this frontend patch into an i18n deletion batch.',
    ]),
  ),

  ...Object.fromEntries(
    [
      'probeAggregateAverage',
      'probeAggregateCoverage',
      'probeChartKeyboardDescription',
      'probeMeasurementCount',
      'probeNoCollectedProbe',
      'probePeriod_90d',
      'probeRawReading',
      'probeReadingsAction',
      'probeResetZoom',
      'probeWindowNext',
      'probeWindowPrevious',
    ].map((key) => [
      key,
      'Zone thermal charts (2026-11-09): the probe modal, period pills and navigation arrows were replaced by one on-page chart; retain the catalogs and Japanese provenance pending an explicit i18n removal batch.',
    ]),
  ),

  ...Object.fromEntries(
    [
      'temperatureNoRecent',
      'probeSilentBadge',
      'probeSilentDescription',
      'probeSilentNoReadingDescription',
    ].map((key) => [
      key,
      'Thermal chart simplification (2026-11-10): explicitly removed from the location thermal control; the last reading time keeps old readings distinct from no reading. Retain the catalogs and Japanese provenance pending an explicit i18n removal batch.',
    ]),
  ),

  ...Object.fromEntries(
    [
      'probeCondensedNotice',
      'probeCoveragePreview',
      'probePartialCoverage',
      'probeTimeZone',
    ].map((key) => [
      key,
      'Location chart simplification (2026-11-11): explicitly removed from the location page at user request; exact bounds and time zone stay in the period control accessible name and title. Retain the catalogs and Japanese provenance pending an explicit i18n removal batch.',
    ]),
  ),

  historyPartial:
    'Historical movements (5b1299b): BoxHistoryStatus now reports loading and errors only; retain the undated-source notice and Japanese review provenance pending an explicit i18n removal batch.',

  ...Object.fromEntries(
    [
      'temperatureDailyGap',
      'temperatureDailyMean',
      'temperatureDailyPeriod',
      'temperatureRecentMean',
      'temperatureRecentPeriod',
    ].map((key) => [
      key,
      'Four-hour monitoring (2026-11-17): the location panel now uses a fixed-window chart and period metrics, not daily statistics or a latest-reading summary. Retain reviewed catalogs and Japanese provenance; translation deletion is outside this change.',
    ]),
  ),
  ...Object.fromEntries(
    ['temperatureAverage', 'temperatureControl'].map((key) => [
      key,
      'Location chart rework: the thermal summary was removed. Retain the validated English and Japanese translations.',
    ]),
  ),
  temperatureGap:
    'B13 thermal-control relabel (cbc513f) superseded it with temperatureDailyGap; retained with JA validated by the Japanese reviewer (manifest REUSED) pending an explicit i18n removal decision.',
  temperatureMeasurement:
    'B13 thermal-control relabel (cbc513f) superseded it with temperatureRecentMean; retained with JA validated by the Japanese reviewer (manifest REUSED) pending an explicit i18n removal decision.',
  temperatureMissing:
    'B13 thermal-control relabel (cbc513f) superseded it with temperatureNoRecent and the daily period line; retained with JA validated by the Japanese reviewer (manifest REUSED) pending an explicit i18n removal decision.',
  zoneMovementHistoricalTotals:
    'Location history update (2026-11-12): historical entry/exit totals are no longer shown on the chart; retain historical catalog and Japanese review provenance pending an explicit i18n removal batch.',
  zoneSalinityShort:
    'Box header cleanup (2026-11-30): the Sal. armoire zone salinity pill was removed from the box sheet header at product request; the zone page still shows the salinity. Validated EN/JA records block catalog deletion in check-i18n-sections --delta, so retain this key pending an explicit i18n removal batch.',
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

export function checkRepository(directory = frontendDirectory) {
  const { entries } = readSections(directory);
  const catalogs = { fr: new Set(entries.keys()), en: new Set(entries.keys()) };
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
  const retiredKeys = Object.keys(readRetirements(directory).keys);
  return {
    ...analyzeUsage(catalogs, sources, usageExceptions, retiredKeys),
    catalogs,
  };
}
