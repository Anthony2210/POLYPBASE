import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { loadI18n } from './i18n-runtime-test-helper.mjs';

const appSource = readFileSync(
  new URL('../src/App.tsx', import.meta.url),
  'utf8',
);
const historySource = readFileSync(
  new URL('../src/components/ZoneMovementHistory.tsx', import.meta.url),
  'utf8',
);
const previewSource = readFileSync(
  new URL('../src/components/BoxTrackingPreview.tsx', import.meta.url),
  'utf8',
);
const stylesSource = readFileSync(
  new URL('../src/styles/pages/zones.css', import.meta.url),
  'utf8',
);
const { fr, en } = loadI18n().translations;

const historyKeys = [
  'zoneRecentMovementsTitle',
  'zoneMovementHistoryTitle',
  'zoneMovementEntries',
  'zoneMovementExits',
  'zoneMovementAllEntries',
  'zoneMovementAllExits',
  'zoneMovementEntriesEmpty',
  'zoneMovementExitsEmpty',
  'zoneMovementDirectionFilter',
  'zoneMovementFlowChartLabel',
  'zoneMovementWeekShort',
  'zoneMovementWeekSummary',
  'zoneMovementFrom',
  'zoneMovementTo',
  'zoneMovementRetry',
  'zoneMovementPagination',
  'zoneMovementRange',
  'zoneMovementPrevious',
  'zoneMovementNext',
];

test('historical sides show observation intervals and stay out of dated weekly buckets', () => {
  assert.match(historySource, /zoneHistoricalIntervalLabel/);
  assert.match(
    historySource,
    /movement\.transition_id \?\? movement\.location_id/,
  );
  assert.match(historySource, /zoneMovementHistoricalEntry/);
  assert.match(historySource, /zoneMovementHistoricalExit/);
  assert.doesNotMatch(historySource, /zoneMovementHistoricalTotals/);
  assert.doesNotMatch(
    historySource,
    /historical_counts[^\n]*week\.entry_count/,
  );
});

test('zone movement history route carries an explicit direction filter', () => {
  assert.match(appSource, /zoneHistoryDirection\?: 'arrival' \| 'departure'/);
  assert.match(
    appSource,
    /`\/zones\/\$\{zoneId\}\/history\?direction=\$\{direction\}`/,
  );
  assert.match(
    appSource,
    /new URLSearchParams\(\s*window\.location\.search\s*\)\.get\(\s*'direction',?\s*\)/,
  );
  assert.match(
    appSource,
    /onChangeDirection=\{\(direction\) =>\s*openZoneHistory/,
  );
});

test('recent movements use the bounded summary endpoint with independent columns', () => {
  assert.match(historySource, /history\/summary\//);
  assert.match(historySource, /summary\.recent_arrivals/);
  assert.match(historySource, /summary\.recent_departures/);
  assert.match(historySource, /direction="arrival"/);
  assert.match(historySource, /direction="departure"/);
  assert.match(historySource, /zoneMovementAllEntries/);
  assert.match(historySource, /zoneMovementAllExits/);
});

test('weekly movement chart is factual, discrete, distinctly styled, and accessible', () => {
  assert.match(historySource, /summary\.weeks\.map/);
  assert.match(historySource, /week\.entry_count/);
  assert.match(historySource, /week\.exit_count/);
  assert.match(historySource, /<rect/);
  assert.match(historySource, /role="img"/);
  assert.match(historySource, /className="sr-only"/);
  assert.match(
    stylesSource,
    /\.zone-movement-flow-entry\s*\{[^}]*var\(--color-success\)/s,
  );
  assert.match(
    stylesSource,
    /\.zone-movement-flow-exit\s*\{[^}]*var\(--color-danger\)/s,
  );
  assert.match(
    stylesSource,
    /\.zone-movement-flow-legend \.is-exit::before\s*\{[^}]*background: transparent;[^}]*border-color: var\(--color-danger\)/s,
  );
  assert.match(
    stylesSource,
    /\.zone-movement-flow-exit\s*\{\s*fill: none;[^}]*stroke: var\(--color-danger\);[^}]*stroke-width: 1\.5;[^}]*vector-effect: non-scaling-stroke;/s,
  );
  assert.doesNotMatch(
    stylesSource,
    /\.zone-movement-flow-(?:entry|exit)\s*\{[^}]*opacity:/s,
  );
  assert.match(historySource, /groupWidth \* index \+ groupWidth \/ 2/);
  assert.match(
    historySource,
    /className="zone-movement-week-slot" key=\{week\.week_start\}/,
  );
  assert.match(
    historySource,
    /hasBoth \? center \+ 2 : center - barWidth \/ 2/,
  );
  assert.doesNotMatch(
    historySource,
    /Date\.parse\(week\.week_start\)|new Date\(week\.week_start\)/,
  );
  assert.doesNotMatch(historySource, /forecast|smooth|danger|warning/i);
  assert.match(historySource, /FLOW_CHART_HEIGHT = 130/);
  assert.match(stylesSource, /\.zone-movement-flow-chart \{[^}]*width: 100%/s);
  assert.match(
    stylesSource,
    /\.zone-recent-movement-columns \{[^}]*min-width: 0/s,
  );
  assert.match(
    stylesSource,
    /\.zone-movement-flow-grid text,\s*\.zone-movement-flow-week \{[^}]*font-size: 11px;[^}]*font-weight: 650/s,
  );
  assert.match(
    stylesSource,
    /\.zone-movement-flow-legend\s*\{[^}]*font-size\s*:\s*0?\.78rem\s*;[^}]*font-weight\s*:\s*700\s*[;}]/,
  );
  assert.match(
    stylesSource,
    /\.zone-movement-flow-grid line \{[^}]*stroke-dasharray: 4 6/s,
  );
  assert.doesNotMatch(
    stylesSource,
    /\.zone-movement-flow-chart \{[^}]*border:/s,
  );
});

test('history and summary hide stale contexts before effects and clear data on failures', () => {
  assert.equal(
    (historySource.match(/state\.requestKey === requestKey/g) ?? []).length,
    2,
  );
  assert.equal(
    (historySource.match(/getStoredActiveOrganizationId\(\)/g) ?? []).length,
    3,
  );
  assert.match(
    historySource,
    /setState\(\{\s*requestKey,\s*response: null,\s*error: requestError,\s*isLoading: false,?\s*\}\)/,
  );
  assert.match(
    historySource,
    /setState\(\{\s*requestKey,\s*summary: null,\s*error: requestError,\s*isLoading: false,?\s*\}\)/,
  );
  assert.doesNotMatch(
    historySource,
    /\.\.\.current\b|isLoading && !summary|isLoading && !response/,
  );
});

test('loading and errors stay local with translated text and native retry controls', () => {
  assert.equal((historySource.match(/role="status"/g) ?? []).length, 4);
  assert.doesNotMatch(historySource, /role="alert"/);
  assert.match(
    historySource,
    /getErrorMessage\(error, t\('auditValueUnavailable'\)\)/,
  );
  assert.match(
    historySource,
    /getErrorMessage\(history\.error, t\('auditValueUnavailable'\)\)/,
  );
  assert.equal(
    (historySource.match(/t\('zoneMovementRetry'\)/g) ?? []).length,
    2,
  );
  assert.equal((historySource.match(/t\('loading'\)/g) ?? []).length, 2);
});

test('pagination resets with context while recorded zero weeks remain chart data', () => {
  assert.match(
    historySource,
    /pagination\.contextKey === contextKey \? pagination\.offset : 0/,
  );
  assert.match(
    historySource,
    /pagination\.contextKey !== contextKey\)\s*setPagination\(\{ contextKey, offset: 0 \}\)/,
  );
  assert.match(historySource, /summary\.weeks\.length > 0/);
  assert.match(historySource, /week\.exit_count > 0 \? \(/);
});

test('complete history filters the existing endpoint and preserves pagination', () => {
  assert.match(historySource, /history\/\?direction=\$\{direction\}&limit=/);
  assert.match(historySource, /aria-pressed=\{direction === option\}/);
  assert.match(historySource, /response\.previous/);
  assert.match(historySource, /response\.next/);
});

test('all movement rows reuse the lazy rich Inventory preview without actor data', () => {
  assert.match(historySource, /movement\.box_code/);
  assert.match(historySource, /<BoxTrackingPreview/);
  assert.match(historySource, /boxId=\{movement\.box_id\}/);
  assert.match(
    historySource,
    /className="box-inventory-identity zone-movement-identity"/,
  );
  assert.match(historySource, /language=\{language\}/);
  assert.match(previewSource, /onPointerEnter=\{\(event\) =>/);
  assert.match(previewSource, /onFocus=\{\(\) =>/);
  assert.match(previewSource, /onClick=\{\(event\) =>/);
  assert.match(previewSource, /BoxTrackingChart/);
  assert.match(
    previewSource,
    /onSpeciesLoaded\(result\.species\.scientific_name\)/,
  );
  assert.match(historySource, /ArrowDownToLine/);
  assert.match(historySource, /ArrowUpFromLine/);
  assert.match(historySource, /movement\.occurred_at/);
  assert.match(historySource, /movement\.related_zone_name/);
  assert.doesNotMatch(
    historySource,
    /movement\.(user|actor)|historyEnteredBy|avatar/i,
  );
});

test('movement columns remain neutral with directional icons while the chart uses green and red', () => {
  assert.match(historySource, /zone-movement-row is-\$\{direction\}/);
  assert.match(historySource, /zone-recent-movement-column is-\$\{direction\}/);
  assert.match(historySource, /ArrowDownToLine/);
  assert.match(historySource, /ArrowUpFromLine/);
  assert.doesNotMatch(
    stylesSource,
    /\.zone-recent-movement-column\.is-(?:arrival|departure) h3/,
  );
  assert.match(
    stylesSource,
    /\.zone-movement-row\.is-arrival\s*>\s*\.zone-movement-direction-icon\s*\{\s*color\s*:\s*var\(\s*--color-success\s*\)\s*;\s*\}/,
  );
  assert.match(
    stylesSource,
    /\.zone-movement-row\.is-departure\s*>\s*\.zone-movement-direction-icon\s*\{\s*color\s*:\s*var\(\s*--color-danger\s*\)\s*;\s*\}/,
  );
  assert.doesNotMatch(
    stylesSource,
    /\.zone-movement-row\.is-(?:arrival|departure)\s*\{[^}]*\b(?:color|background):/,
  );
  assert.match(
    stylesSource,
    /\.zone-recent-movements \.zone-movement-row \{[^}]*min-height: 50px;[^}]*padding: var\(--space-1\) 0/s,
  );
  assert.match(
    stylesSource,
    /\.zone-movement-history-action \{[^}]*min-height: var\(--control-height\)/s,
  );
});

test('entry and exit copy exists in French and English', () => {
  for (const key of historyKeys) {
    assert.ok(Object.hasOwn(fr, key), `missing French key ${key}`);
    assert.ok(Object.hasOwn(en, key), `missing English key ${key}`);
  }
  assert.equal(fr.zoneMovementEntries, 'Entrées');
  assert.equal(fr.zoneMovementExits, 'Sorties');
  assert.equal(en.zoneMovementEntries, 'Entries');
  assert.equal(en.zoneMovementExits, 'Exits');
});

test('movement catalogs have matching keys and omit the removed source note in both languages', () => {
  const keys = (catalog) =>
    Object.keys(catalog)
      .filter((key) => /^zone(?:Movement|RecentMovements)\w+$/.test(key))
      .sort();
  assert.deepEqual(keys(fr), keys(en));
  const removedTexts = [
    'Début et fin des périodes d’emplacement enregistrées. Ce ne sont pas toujours des déplacements saisis.',
    'Start and end of recorded location periods. These are not always recorded moves.',
  ];
  for (const source of [
    ...[fr, en].map((catalog) => Object.entries(catalog).flat().join('\n')),
    historySource,
  ]) {
    assert.doesNotMatch(source, /\bzoneMovementSourceNote\b/);
    for (const text of removedTexts)
      assert.ok(!source.includes(text), `removed source note: ${text}`);
  }
});

test('zone history wording describes location period starts and ends, not recorded moves', () => {
  const expected = {
    fr: {
      zoneRecentMovementsTitle: 'Entrées et sorties',
      zoneMovementHistoryTitle: 'Historique des entrées et sorties',
      zoneMovementEmpty: 'Aucune entrée ou sortie enregistrée.',
      zoneMovementWeekSummary: /périodes d’emplacement/,
    },
    en: {
      zoneRecentMovementsTitle: 'Entries and exits',
      zoneMovementHistoryTitle: 'Entry and exit history',
      zoneMovementEmpty: 'No entry or exit recorded.',
      zoneMovementWeekSummary: /location periods/,
    },
  };
  for (const [language, catalog] of Object.entries({ fr, en })) {
    for (const [key, value] of Object.entries(expected[language])) {
      if (value instanceof RegExp) assert.match(catalog[key], value);
      else assert.equal(catalog[key], value);
    }
    for (const key of [
      'zoneRecentMovementsTitle',
      'zoneMovementHistoryTitle',
      'zoneMovementDirectionFilter',
      'zoneMovementEmpty',
    ]) {
      const text = catalog[key];
      assert.doesNotMatch(
        text,
        /mouvement|movement|\bmoves?\b/i,
        `${language}.${key} must not call period boundaries movements`,
      );
    }
  }
  assert.doesNotMatch(
    historySource,
    /zoneMovementSourceNote|zone-movement-source-note/,
    'neither summary nor full history renders the removed source note',
  );
  assert.doesNotMatch(historySource, /movement\.(user|actor)/);
});
