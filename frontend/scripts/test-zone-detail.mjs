import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { loadI18n } from './i18n-runtime-test-helper.mjs';

const appSource = readFileSync(
  new URL('../src/App.tsx', import.meta.url),
  'utf8',
);
const zonesSource = readFileSync(
  new URL('../src/components/ZonesView.tsx', import.meta.url),
  'utf8',
);
const { fr, en } = loadI18n().translations;
const stylesSource = readFileSync(
  new URL('../src/styles/pages/zones.css', import.meta.url),
  'utf8',
);
const boxStylesSource = readFileSync(
  new URL('../src/styles/pages/box-detail.css', import.meta.url),
  'utf8',
);

const detailSource = zonesSource.slice(
  zonesSource.indexOf('export function ZoneDetailPage'),
  zonesSource.indexOf('export function ZoneBoxesPage'),
);

const requiredKeys = [
  'cancel',
  'manualTemperatureAction',
  'commonDate',
  'commonSalinityPsu',
  'manualSalinitySave',
  'zoneSalinityLatestTitle',
  'zoneSalinityNoReading',
  'zoneSheetRecordSalinity',
  'commonEditSalinityMeasurement',
  'zoneSalinityCreateTitle',
  'commonEditSalinityMeasurement',
  'commonComment',

  'zoneSheetDeviation',
  'zoneNoProbe',
  'zoneRecentMovementsTitle',
  'zoneMovementEntries',
  'zoneMovementExits',
];

test('zone detail removes biological summary and activity components', () => {
  assert.doesNotMatch(zonesSource, /ZoneLatestCountsChart|ZoneRecentActivity/);
  assert.doesNotMatch(detailSource, /latestCounts|zoneActivityTitle/);
});

test('zone measurement markup reuses box classes without inheriting unscoped grid areas', () => {
  assert.match(
    detailSource,
    /measurement-form-section measurement-module is-expanded zone-salinity-section zone-salinity-editor-section/,
  );
  assert.match(
    detailSource,
    /last-reading-card measurement-summary zone-functional-section zone-salinity-section/,
  );

  for (const [selector, area] of [
    ['measurement-form-section', 'form'],
    ['last-reading-card', 'last'],
    ['measurement-module', 'last'],
    ['box-insights-section', 'insights'],
  ]) {
    assert.doesNotMatch(
      boxStylesSource,
      new RegExp(`(?:^|\\n)\\.${selector} \\{ grid-area: ${area}; \\}`, 'm'),
    );
  }
});

test('recent movements replace any generic or biological activity section', () => {
  assert.match(detailSource, /<ZoneRecentMovements/);
  assert.doesNotMatch(
    detailSource,
    /old boxes|archived boxes|anciennes boîtes|boîtes archivées/i,
  );
});

test('salinity reuses the compact reading summary and progressive editor for create and update', () => {
  assert.match(
    detailSource,
    /last-reading-card measurement-summary zone-functional-section zone-salinity-section/,
  );
  assert.match(detailSource, /measurement-summary-edit-button/);

  assert.match(detailSource, /name="edit"/);
  assert.match(detailSource, /isEditingSalinity/);
  assert.match(detailSource, /zoneSalinityCreateTitle/);
  assert.match(detailSource, /commonEditSalinityMeasurement/);
  assert.match(detailSource, /disabled=\{editingSalinityId !== null\}/);
  assert.match(detailSource, /onRecordManualSalinity/);
  assert.match(detailSource, /onUpdateManualSalinity/);
  assert.match(detailSource, /notes: salinityNotes\.trim\(\)/);
  assert.match(detailSource, /salinityValue\.trim\(\)/);
  assert.match(detailSource, /closeSalinityEditor/);
  assert.match(detailSource, /\{t\('cancel'\)\}/);
  assert.match(
    appSource,
    /apiPatch<ThermalZone>[\s\S]*salinity\/\$\{measurementId\}\//,
  );

  assert.match(detailSource, /rows=\{3\}/);
  assert.match(
    stylesSource,
    /\.zone-page\s+\.last-reading-card\.measurement-summary\.zone-salinity-section\s*\{[^}]*minmax\(\s*0,\s*1fr\s*\)/,
  );
  assert.match(
    stylesSource,
    /\.zone-salinity-editor-section \.inline-error \{[^}]*margin: 0/s,
  );
});

test('salinity uses server capability for correction versus a new reading', () => {
  assert.match(
    detailSource,
    /mode === 'correct' && zone\.latest_salinity\?\.can_edit/,
  );
  assert.match(
    detailSource,
    /if \(mode === 'correct' && !latestSalinity\) return/,
  );
  assert.match(
    detailSource,
    /setEditingSalinityId\(latestSalinity\?\.id \?\? null\)/,
  );

  assert.match(
    detailSource,
    /aria-label=\{t\('commonEditSalinityMeasurement'\)\}/,
  );
  assert.match(detailSource, /openSalinityEditor\('create'\)/);
  assert.match(detailSource, /openSalinityEditor\('correct'\)/);
  assert.match(
    detailSource,
    /if \(editingSalinityId !== null\) \{[\s\S]*onUpdateManualSalinity[\s\S]*\} else \{[\s\S]*onRecordManualSalinity/,
  );
  assert.doesNotMatch(
    detailSource,
    /new Date\(zone\.latest_salinity|Date\.now\(\).*can_edit/,
  );
  assert.match(
    appSource,
    /apiPost<ThermalZone>\(\s*`\/api\/thermal-zones\/\$\{zoneId\}\/salinity\/`/,
  );
  assert.match(detailSource, /salinity_edit_window_expired/);
  assert.match(
    detailSource,
    /await onRefreshZoneSalinityCapability\(zone\.id\)/,
  );
  assert.match(appSource, /refreshZoneSalinityCapability/);
  assert.ok(Object.hasOwn(fr, 'zoneSalinityEditExpired'));
  assert.ok(Object.hasOwn(en, 'zoneSalinityEditExpired'));
});

test('zone card shows only the latest salinity and never renders business history', () => {
  assert.match(detailSource, /zoneSalinityLatestTitle/);
  assert.match(
    detailSource,
    /formatDisplayDate\(zone\.latest_salinity\.measured_on\)/,
  );
  assert.match(
    detailSource,
    /formatZoneSalinity\(zone\.latest_salinity\?\.salinity_psu\)/,
  );
  assert.match(detailSource, /zone\.latest_salinity\?\.notes/);
  assert.match(
    zonesSource,
    /if \(salinity === null \|\| salinity === undefined \|\| salinity === ''\)\s+return '—';/,
  );
  assert.match(
    zonesSource,
    /Number\.isFinite\(numeric\) \? `\$\{numeric\.toFixed\(1\)\} PSU`/,
  );
  assert.doesNotMatch(
    detailSource,
    /ZoneSalinityHistory|isSalinityHistoryOpen|salinityHistoryRevision|zoneSalinityHistoryAction|zoneSalinityHistoryHide/,
  );
  assert.doesNotMatch(
    stylesSource,
    /\.zone-salinity-history(?:-trigger|-list|-reading)?\b/,
  );
  for (const catalog of [fr, en]) {
    for (const key of [
      'zoneSalinityHistoryAction',
      'zoneSalinityHistoryHide',
      'zoneSalinityHistoryTitle',
    ]) {
      assert.equal(Object.hasOwn(catalog, key), false, key);
    }
  }
  assert.doesNotMatch(
    Object.values(fr).join('\n'),
    /Voir l’historique|Masquer l’historique/,
  );

  // The read-only history endpoint is retained solely for refreshing a stale correction capability.
  assert.match(
    appSource,
    /refreshZoneSalinityCapability[\s\S]*salinity\/history\//,
  );
});

test('new zone detail copy exists in French and English', () => {
  for (const key of requiredKeys) {
    assert.ok(Object.hasOwn(fr, key), `missing French key ${key}`);
    assert.ok(Object.hasOwn(en, key), `missing English key ${key}`);
  }
  assert.equal(fr.cancel, 'Annuler');
  assert.equal(en.cancel, 'Cancel');
});
