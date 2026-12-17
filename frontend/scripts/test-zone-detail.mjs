import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { loadI18n } from './i18n-runtime-test-helper.mjs';

const zonesSource = readFileSync(
  new URL('../src/components/ZonesView.tsx', import.meta.url),
  'utf8',
);
const { fr, en } = loadI18n().translations;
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

test('recent movements replace any generic or biological activity section', () => {
  assert.match(detailSource, /<ZoneRecentMovements/);
  assert.doesNotMatch(
    detailSource,
    /old boxes|archived boxes|anciennes boîtes|boîtes archivées/i,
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
