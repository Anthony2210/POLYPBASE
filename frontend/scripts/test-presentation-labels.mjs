import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import vm from 'node:vm';
import { loadI18n } from './i18n-runtime-test-helper.mjs';

import ts from 'typescript';

const names = [
  'getBoxInsightsLabels',
  'getProfileLabels',
  'getLabelsViewLabels',
];

function load(source, modules = {}) {
  const exports = {};
  vm.runInNewContext(
    ts.transpileModule(source, {
      compilerOptions: {
        module: ts.ModuleKind.CommonJS,
        target: ts.ScriptTarget.ES2022,
      },
    }).outputText,
    {
      exports,
      require: (name) => {
        assert.ok(
          Object.hasOwn(modules, name),
          `unexpected dependency: ${name}`,
        );
        return modules[name];
      },
    },
  );
  return exports;
}
const read = (path) => readFileSync(new URL(path, import.meta.url), 'utf8');
const i18nModule = loadI18n();
const modulePath = '../src/utils/presentationLabels.ts';
const builders = load(read(modulePath), { '../i18n': i18nModule });
const catalogues = i18nModule.translations;

// Property names and order recorded from the App.tsx implementation before extraction.
const expectedKeys = {
  getBoxInsightsLabels: [
    'chartEmpty',
    'chartTitle',
    'children',
    'close',
    'ephyraeFull',
    'events',
    'historyButton',
    'allYears',
    'historyVisibleCount',
    'historyYearFilter',
    'historyEnteredBy',
    'historyHideComment',
    'recordObservation',
    'historyReadComment',
    'historyShowMore',
    'recordDate',
    'lineageEmptyGraph',
    'lineageLoading',
    'retryLineage',
    'lineageTab',
    'measurementHistory',
    'measurementsTab',
    'missingReading',
    'missingReadingRange',
    'movementEvent',
    'movedTo',
    'movementHistoryTitle',
    'movementsTab',
    'noComment',
    'noMeasurementHistory',
    'noMovementHistory',
    'oneMonth',
    'oneYear',
    'parents',
    'polyps',
    'salinityFull',
    'sixMonths',
    'subcultureEvent',
    'temperature',
    'temperatureNoData',
    'threeMonths',
  ],
  getProfileLabels: [
    'account',
    'logoutAction',
    'logoutError',
    'profileEmail',
    'profileLanguage',
    'profileMemberships',
    'profileNoEmail',
    'profileNoMembership',
    'profileAllOrganizationsAccess',
    'profilePreferences',
    'workingInstitution',
    'profileDefaultOrganization',
    'profileFullAccess',
    'roleResponsable',
    'roleDescAdmin',
    'roleDescTechnician',
    'roleDescViewer',
    'saving',
  ],
  getLabelsViewLabels: [
    'allZones',
    'noZone',
    'qrLabelAddResults',
    'qrLabelAddResultsCompact',
    'qrLabelAllUpToDate',
    'qrLabelClearSelection',
    'qrLabelCollapseAll',
    'qrLabelExpandAll',
    'qrLabelPreparing',
    'qrLabelPopupBlocked',
    'qrLabelQrUnavailable',
    'qrLabelResourceUnavailable',
    'qrLabelImagePreparationFailed',
    'qrLabelPreparationFailed',
    'qrLabelStrainNameTooLong',
    'qrLabelStrainNameTooLongBatch',
    'retryLabels',
    'qrLabelNoEligibleBoxes',
    'qrLabelNoMatches',
    'qrLabelNoResultsToAdd',
    'qrLabelToPrintFilter',
    'qrLabelReasonCodeChanged',
    'qrLabelReasonNeverPrinted',
    'qrLabelReasonSpeciesChanged',
    'qrLabelReasonStrainNameChanged',
    'labelPrintConfirmation',
    'qrLabelPrintCount',
    'qrLabelSearchTitle',
    'qrLabelSelected',
    'pageTitle',
    'qrLabelSearchPlaceholder',
    'qrLabelSpeciesCount',
    'qrLabelSpeciesGroups',
    'qrLabelSpeciesSelected',
    'qrLabelSpeciesSelectedCompact',
    'qrLabelSelectSpecies',
    'qrLabelDeselectSpecies',
    'selectBox',
    'zoneLabel',
  ],
};
const recorder = (language) => {
  const calls = [];
  const t = Object.assign(
    (key) => {
      assert.equal(
        typeof catalogues[language][key],
        'string',
        `Missing ${language} key ${key}`,
      );
      calls.push(key);
      return catalogues[language][key];
    },
    { language },
  );
  return { t, calls };
};

test('builders are exported from the utility module', () => {
  for (const name of names)
    assert.equal(typeof builders[name], 'function', name);
});

for (const language of ['fr', 'en']) {
  for (const name of names) {
    test(`${name} ${language} evaluates static keys eagerly and keeps lazy ones deferred`, () => {
      const { t, calls } = recorder(language);
      const labels = builders[name](t, language);
      const eager = [...calls];
      const functionKeys = Object.keys(labels).filter(
        (key) => typeof labels[key] === 'function',
      );
      assert.equal(
        eager.length,
        Object.keys(labels).length - functionKeys.length,
        'Only static labels read the catalogue up front',
      );
      for (const key of Object.keys(labels)) {
        if (typeof labels[key] === 'string')
          assert.ok(labels[key].length > 0, key);
      }
    });

    test(`${name} ${language} returns the recorded property names in order`, () => {
      assert.deepEqual(
        Object.keys(builders[name](recorder(language).t, language)),
        expectedKeys[name],
      );
    });
  }

  test(`getBoxInsightsLabels ${language} substitutes visible and total counts, including zero`, () => {
    const { t, calls } = recorder(language);
    const labels = builders.getBoxInsightsLabels(t);
    const before = calls.length;
    const template = catalogues[language].historyVisibleCount;
    for (const [visible, total] of [
      [0, 0],
      [1, 1],
      [5, 12],
    ]) {
      assert.equal(
        labels.historyVisibleCount(visible, total),
        template
          .replace('{visible}', String(visible))
          .replace('{total}', String(total)),
      );
    }
    assert.ok(
      labels.historyVisibleCount(0, 0).includes('0'),
      'Zero is rendered, not dropped',
    );
    assert.equal(calls.length - before, 4, 'Lookup is deferred to each call');
    assert.equal(labels.lineageTab, catalogues[language].analysisTabLineage);
    assert.equal(
      labels.missingReadingRange,
      catalogues[language].chartMissingReading,
    );
  });

  test(`getLabelsViewLabels ${language} substitutes counts and species names`, () => {
    const labels = builders.getLabelsViewLabels(recorder(language).t);
    const c = catalogues[language];
    for (const count of [0, 1, 3]) {
      for (const key of [
        'qrLabelAddResultsCompact',
        'qrLabelPrintCount',
        'qrLabelSpeciesSelectedCompact',
      ]) {
        assert.equal(
          labels[key](count),
          c[key].replace('{count}', String(count)),
          `${key} ${count}`,
        );
      }
      for (const key of ['qrLabelSelectSpecies', 'qrLabelDeselectSpecies']) {
        assert.equal(
          labels[key](count, 'Aurelia aurita'),
          c[key]
            .replace('{count}', String(count))
            .replace('{species}', 'Aurelia aurita'),
          `${key} ${count}`,
        );
      }
    }
    assert.equal(labels.pageTitle, c.labels);
    assert.equal(labels.allZones, c.zoneFilterAll);
    assert.equal(labels.selectBox, c.boxInventoryBatchSelectBox);
    assert.equal(
      labels.qrLabelSearchPlaceholder,
      c.adminPrintLabelsSearchPlaceholder,
    );
  });

  test(`getProfileLabels ${language} maps every key to its catalogue entry`, () => {
    const labels = builders.getProfileLabels(recorder(language).t);
    const catalogKeyOf = { workingInstitution: 'commonWorkingInstitution' };
    for (const [key, value] of Object.entries(labels))
      assert.equal(value, catalogues[language][catalogKeyOf[key] ?? key], key);
  });
}

test('getLabelsViewLabels picks CLDR plural forms, and JA has none', () => {
  const fr = builders.getLabelsViewLabels(recorder('fr').t);
  const en = builders.getLabelsViewLabels(recorder('en').t);
  const ja = builders.getLabelsViewLabels(recorder('ja').t);
  assert.equal(fr.qrLabelSpeciesCount(1), '1 boîte');
  assert.equal(fr.qrLabelSpeciesCount(0), '0 boîte', 'FR zero is singular');
  assert.equal(fr.qrLabelSpeciesCount(2), '2 boîtes');
  assert.equal(en.qrLabelSpeciesCount(1), '1 box');
  assert.equal(en.qrLabelSpeciesCount(0), '0 boxes', 'EN zero is plural');
  assert.equal(en.qrLabelSpeciesCount(2), '2 boxes');
  assert.equal(ja.qrLabelSpeciesCount(1), '1個の容器');
  assert.equal(ja.qrLabelSpeciesCount(2), '2個の容器', 'JA has no plural');
  assert.equal(fr.qrLabelSelected(1), 'étiquette sélectionnée');
  assert.equal(fr.qrLabelSelected(2), 'étiquettes sélectionnées');
  assert.equal(en.qrLabelSelected(1), 'label selected');
  assert.equal(en.qrLabelSelected(2), 'labels selected');
  assert.equal(ja.qrLabelSelected(1), ja.qrLabelSelected(2));
  assert.equal(fr.qrLabelAddResults(1), 'Ajouter 1 résultat');
  assert.equal(fr.qrLabelAddResults(2), 'Ajouter 2 résultats');
  assert.equal(en.qrLabelAddResults(1), 'Add 1 result');
  assert.equal(en.qrLabelAddResults(2), 'Add 2 results');
  assert.equal(fr.qrLabelNoResultsToAdd, 'Aucun résultat à ajouter');
  assert.equal(en.qrLabelNoResultsToAdd, 'No results to add');
  assert.equal(fr.qrLabelSpeciesSelected(1), '1 sélectionnée');
  assert.equal(fr.qrLabelSpeciesSelected(2), '2 sélectionnées');
  assert.equal(en.qrLabelSpeciesSelected(1), '1 selected');
  assert.equal(en.qrLabelSpeciesSelected(2), '2 selected');
});
