import { resolveTypography } from './resolve-style-values.mjs';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import vm from 'node:vm';
import { loadI18n } from './i18n-runtime-test-helper.mjs';

import { createElement } from 'react';
import * as jsxRuntime from 'react/jsx-runtime';
import { renderToStaticMarkup } from 'react-dom/server';
import ts from 'typescript';

function loadModule(relativePath) {
  const source = readFileSync(new URL(relativePath, import.meta.url), 'utf8');
  const { outputText } = ts.transpileModule(source, {
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2022,
    },
  });
  const exports = {};
  vm.runInNewContext(outputText, { exports, URLSearchParams });
  return exports;
}

function loadModuleWithRequire(relativePath, requireMap) {
  const source = readFileSync(new URL(relativePath, import.meta.url), 'utf8');
  const { outputText } = ts.transpileModule(source, {
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2022,
      jsx: ts.JsxEmit.ReactJSX,
    },
  });
  const exports = {};
  const require = (specifier) => {
    if (specifier in requireMap) return requireMap[specifier];
    throw new Error(`Unexpected require: ${specifier}`);
  };
  vm.runInNewContext(outputText, { exports, require, URLSearchParams, URL });
  return exports;
}

const dateFormat = loadModule('../src/utils/dateFormat.ts');
const weekday = loadModule('../src/utils/weekday.ts');
const audit = loadModuleWithRequire('../src/utils/auditPresentation.ts', {
  './weekday': weekday,
  './dateFormat': dateFormat,
  './userIdentity': loadModule('../src/utils/userIdentity.ts'),
});
const personalActions = loadModuleWithRequire(
  '../src/utils/personalActions.ts',
  {
    './auditPresentation': audit,
  },
);
const adminAudit = loadModuleWithRequire('../src/utils/adminAudit.ts', {
  './auditPresentation': audit,
});
const timeline = loadModuleWithRequire('../src/components/AuditTimeline.tsx', {
  'react/jsx-runtime': jsxRuntime,
  '../utils/auditPresentation': audit,
  './BoxTrackingPreview': { default: () => null },
  './DnaEvidenceLink': loadModuleWithRequire(
    '../src/components/DnaEvidenceLink.tsx',
    {
      'react/jsx-runtime': jsxRuntime,
      'lucide-react': { ExternalLink: () => null },
    },
  ),
});

test('DNA events use business summaries and safe before/after evidence links', () => {
  const labels = {
    dnaAuditAdded: 'Validation ADN ajoutée',
    dnaAuditUpdated: 'Lien de preuve ADN modifié',
    dnaAuditRevoked: 'Validation ADN retirée',
    dnaMissing: 'Validation ADN : non renseignée',
    dnaEvidenceUrl: 'Lien vers la preuve ADN',
    auditPrevious: 'Avant',
    auditNew: 'Après',
  };
  const t = (key) => labels[key] ?? key;
  for (const event of ['added', 'updated', 'revoked']) {
    const entry = {
      action: 'update',
      description: `Box DNA validation ${event}`,
      metadata: {
        event: `box_dna_validation_${event}`,
        before:
          event === 'added'
            ? null
            : { evidence_url: 'https://before.example/proof' },
        after: { evidence_url: 'https://after.example/proof' },
      },
    };
    const html = renderBusinessRow(entry, t);
    assert.ok(
      html.includes(
        labels[
          {
            added: 'dnaAuditAdded',
            updated: 'dnaAuditUpdated',
            revoked: 'dnaAuditRevoked',
          }[event]
        ],
      ),
    );
    assert.ok(!html.includes('Box DNA validation'));
    assert.ok(!html.includes('evidence_url'));
    assert.ok(html.includes('→'));
    assert.equal(
      html.includes('href="https://before.example/proof"'),
      event !== 'added',
    );
    assert.equal(
      html.includes('href="https://after.example/proof"'),
      event !== 'revoked',
    );
    assert.ok(html.includes('rel="noopener noreferrer"'));
  }
});

function renderBusinessRow(entry, t = tFr, boxReference = null) {
  return renderToStaticMarkup(
    createElement(
      'div',
      null,
      createElement(timeline.AuditPrimarySummary, {
        entry,
        boxReference,
        className: 'audit-summary',
        language: 'fr',
        t,
      }),
      createElement(timeline.AuditInlineBusinessSummary, {
        entry,
        description: entry.description,
        details: entry.business_details,
        t,
      }),
      createElement(timeline.AuditBusinessNote, {
        details: entry.business_details,
        t,
      }),
    ),
  );
}

function readSource(relativePath) {
  return readFileSync(new URL(relativePath, import.meta.url), 'utf8');
}

const { fr, en, ja } = loadI18n().translations;

function translator(catalog, language = 'fr') {
  return Object.assign((key) => catalog[key] ?? key, { language });
}

const tFr = translator(fr, 'fr');
const tEn = translator(en, 'en');
const tJa = translator(ja, 'ja');

test('planned weekday audit entries render a translated title and weekday-only change in all languages', () => {
  const code = 'DEMO-AAU-1.001';
  const cases = [
    {
      t: tFr,
      none: 'aucun jour',
      wednesday: 'mercredi',
      monday: 'lundi',
      title: `Modification du jour de relevé de ${code} :`,
    },
    {
      t: tEn,
      none: 'no day',
      wednesday: 'Wednesday',
      monday: 'Monday',
      title: `Record day changed for ${code}:`,
    },
    {
      t: tJa,
      none: '曜日なし',
      wednesday: '水曜日',
      monday: '月曜日',
      title: `${code} の記録日の変更:`,
    },
  ];

  for (const { t, none, wednesday, monday, title } of cases) {
    for (const [before, after, oldDay, newDay] of [
      [3, 1, wednesday, monday],
      [null, 1, none, monday],
      [1, null, monday, none],
    ]) {
      const entry = {
        action: 'update',
        description: `Box planned weekday updated: ${code}`,
        business_details: {
          type: 'box',
          changes: { planned_weekday: { before, after } },
        },
      };
      const html = renderBusinessRow(entry, t);
      const detailLines =
        html.match(/<p class="audit-inline-business-summary">[\s\S]*?<\/p>/g) ??
        [];

      assert.ok(html.includes(`<p class="audit-summary">${title}</p>`));
      assert.equal(detailLines.length, 1);
      assert.ok(detailLines[0].includes(`>${oldDay}</span>`));
      assert.ok(detailLines[0].includes('aria-hidden="true">→</span>'));
      assert.ok(detailLines[0].includes(`>${newDay}</span>`));
      assert.equal(detailLines[0].includes('audit-inline-label'), false);
      assert.equal(detailLines[0].includes('planned weekday'), false);
      assert.equal(detailLines[0].includes(`>${before}</span>`), false);
      assert.equal(detailLines[0].includes(`>${after}</span>`), false);

      const [prefix, suffix] = t('auditSummaryPlannedWeekday').split('{code}');
      const parts = audit.getAuditBoxSummaryParts(entry, t);
      assert.equal(parts[0], prefix);
      assert.equal(parts[1], suffix);
      assert.ok(!html.includes('planned weekday'));
    }
  }
});

test('planned weekday detail suppression preserves other changed fields', () => {
  const entry = {
    action: 'update',
    description: 'Box planned weekday updated: DEMO-AAU-1.001',
    business_details: {
      type: 'box',
      changes: {
        planned_weekday: { before: 3, after: 1 },
        volume_litres: { before: '1.00', after: '2.00' },
      },
    },
  };
  const items = audit.getAuditInlineBusinessItems(
    entry.business_details,
    tFr,
    entry.description,
    entry,
  );
  assert.equal(
    JSON.stringify(items.map(({ key }) => key)),
    '["volume_litres"]',
  );
});

test('institution temperature threshold changes show translated old and new values', () => {
  const entry = {
    action: 'update',
    object_type: 'temperature_thresholds',
    family: 'environment',
    description: 'Institution temperature thresholds updated',
    business_details: {
      type: 'environment',
      values: {
        temperature_watch_threshold_c: '0.8',
        temperature_out_threshold_c: '2.0',
      },
      changes: {
        temperature_watch_threshold_c: { before: '0.5', after: '0.8' },
      },
    },
  };
  assert.equal(
    audit.getAuditDescriptionLabel(entry, tFr),
    fr.auditActionInstitutionTemperatureThresholdsUpdatedText,
  );
  assert.equal(audit.getAuditEventFamily(entry), 'environment');
  assert.equal(
    audit.getAuditEventFamily({ ...entry, family: undefined }),
    'environment',
  );
  assert.equal(
    audit.getAuditObjectTypeLabel('temperature_thresholds', tFr),
    fr.auditObjectOrganization,
  );
  const items = audit.getAuditInlineBusinessItems(
    entry.business_details,
    tFr,
    entry.description,
    entry,
  );
  assert.equal(
    JSON.stringify(
      items.map(({ key, label, before, after }) => ({
        key,
        label,
        before,
        after,
      })),
    ),
    JSON.stringify([
      {
        key: 'temperature_watch_threshold_c',
        label: fr.institutionSettingsWatchThresholdLabel,
        before: '0.5',
        after: '0.8',
      },
    ]),
  );
});

test('metadata labels translate only known own keys and preserve the exact unknown fallback', () => {
  for (const catalog of [fr, en]) {
    const calls = [];
    const t = (key) => {
      assert.ok(
        Object.hasOwn(catalog, key),
        `Unknown translation key: ${String(key)}`,
      );
      calls.push(key);
      return catalog[key];
    };
    assert.equal(
      audit.getAuditMetadataKeyLabel('polypes', t),
      catalog.auditMetaPolyps,
    );
    assert.equal(
      audit.getAuditMetadataKeyLabel('is_responsable', t),
      catalog.auditMetaResponsableStatus,
    );
    assert.deepEqual(calls, ['auditMetaPolyps', 'auditMetaResponsableStatus']);
    calls.length = 0;
    for (const key of [
      'future_backend_field',
      'raw__key_',
      '',
      'polyps',
      'auditMetaPolyps',
      'constructor',
      'toString',
      'hasOwnProperty',
      '__proto__',
    ]) {
      assert.equal(
        audit.getAuditMetadataKeyLabel(key, t),
        key.replace(/_/g, ' '),
      );
    }
    assert.deepEqual(calls, []);
  }
});

test('backend-string audit lookups reject prototype properties and keep unknown fallbacks', () => {
  const unknownValues = [
    'future_backend_field',
    'auditActionEntry',
    'polyps',
    '',
    ...Object.getOwnPropertyNames(Object.prototype),
  ];
  const unexpectedTranslation = (key) =>
    assert.fail(`Unexpected translation: ${String(key)}`);
  for (const value of unknownValues) {
    assert.equal(
      audit.getAuditActionLabel({ action: value }, unexpectedTranslation),
      value || '-',
    );
    assert.equal(
      audit.getAuditActionLabel(
        { action: value, action_label: 'Backend action label' },
        unexpectedTranslation,
      ),
      'Backend action label',
    );
    assert.equal(
      audit.getAuditObjectTypeLabel(value, unexpectedTranslation),
      value || '-',
    );
    assert.equal(audit.getAuditValueLabel(value, unexpectedTranslation), value);
    assert.equal(
      audit.formatAuditMetadataValue(value, unexpectedTranslation),
      value || '-',
    );
    assert.equal(
      audit.getAuditMetadataKeyLabel(value, unexpectedTranslation),
      value.replace(/_/g, ' '),
    );
    const entry = { action: value, description: value };
    assert.equal(
      audit.getAuditDescriptionLabel(entry, unexpectedTranslation),
      value || '-',
    );
    assert.equal(
      audit.getAuditBusinessSummary(entry, unexpectedTranslation),
      value || '-',
    );
  }
  assert.equal(
    audit.getAuditValueLabel('2026-10-29', unexpectedTranslation),
    '29/10/2026',
  );
});

test('account summaries reject inherited actions and descriptions while retaining their safe fallback', () => {
  for (const catalog of [fr, en]) {
    for (const value of [
      'future_backend_field',
      '',
      ...Object.getOwnPropertyNames(Object.prototype),
    ]) {
      const calls = [];
      const t = (key) => {
        assert.ok(
          Object.hasOwn(catalog, key),
          `Unknown translation key: ${String(key)}`,
        );
        calls.push(key);
        return catalog[key];
      };
      const entry = {
        object_type: 'account',
        action: value,
        description: value,
      };
      assert.equal(
        audit.getAuditDescriptionLabel(entry, t),
        catalog.auditObjectAccount,
      );
      assert.equal(
        audit.getAuditBusinessSummary(entry, t),
        catalog.auditObjectAccount,
      );
      assert.deepEqual(calls, ['auditObjectAccount', 'auditObjectAccount']);
      calls.length = 0;
      assert.equal(
        audit.getAuditDescriptionLabel({ ...entry, action: 'update' }, t),
        catalog.auditActionUpdate,
      );
      assert.deepEqual(calls, ['auditActionUpdate']);
      calls.length = 0;
      assert.equal(
        audit.getAuditDescriptionLabel(
          { ...entry, description: 'Member access created' },
          t,
        ),
        catalog.auditDescriptionMemberCreated,
      );
      assert.deepEqual(calls, ['auditDescriptionMemberCreated']);
    }
  }
});

const legacyCorrection = 'cca_eob_v2_20261016_v3';
const correctionImport = {
  action: 'import',
  object_type: 'historical_correction',
  object_id: legacyCorrection,
  description: 'Original import description',
};
const correctionCopy = [
  [
    tEn,
    'Records were reassigned to the correct boxes. Environmental context follows the assigned box. Locations and movement history remain unchanged.',
  ],
  [
    tFr,
    'Les relevés ont été réaffectés aux bonnes boîtes. Le contexte environnemental suit la boîte attribuée. Les emplacements et l’historique des déplacements restent inchangés.',
  ],
  [
    translator(ja),
    '測定記録を正しい容器に再割り当てしました。環境情報は割り当て先の容器に基づきます。設置場所と移動履歴は変更されていません。',
  ],
];

test('historical correction summary is generic in every language and preserves evidence', () => {
  const entry = { ...correctionImport, metadata: { moved: 3 } };
  const before = JSON.stringify(entry);
  for (const [t, expected] of correctionCopy) {
    assert.equal(audit.getAuditDescriptionLabel(entry, t), expected);
    assert.equal(audit.getAuditBusinessSummary(entry, t), expected);
    assert.ok(renderBusinessRow(entry, t).includes(expected));
  }
  assert.equal(JSON.stringify(entry), before);
});

test('personal action uses the historical correction resource identity without metadata', () => {
  const entry = {
    action: 'import',
    description: correctionImport.description,
    resource: { type: 'historical_correction', identifier: legacyCorrection },
    business_details: { type: 'reference', values: {} },
  };
  for (const [t, expected] of correctionCopy) {
    assert.equal(audit.getAuditBusinessSummary(entry, t), expected);
  }
});

test('individual correction audits retain the source and target boxes and ISO week', () => {
  const entry = {
    action: 'update',
    object_type: 'box',
    object_id: 'DEMO-BOX-2',
    description: 'Record moved from DEMO-BOX-1 to DEMO-BOX-2; 2024-W08.',
    metadata: { operation: legacyCorrection, measurement_id: 123 },
  };
  const before = JSON.stringify(entry);
  for (const [t] of correctionCopy) {
    assert.equal(audit.getAuditDescriptionLabel(entry, t), entry.description);
    assert.equal(audit.getAuditBusinessSummary(entry, t), entry.description);
    const html = renderBusinessRow(entry, t);
    assert.ok(html.includes('DEMO-BOX-1'));
    assert.ok(html.includes('DEMO-BOX-2'));
    assert.ok(html.includes('2024-W08'));
  }
  assert.equal(JSON.stringify(entry), before);
});

test('other historical corrections and unrelated audits retain their original descriptions', () => {
  const entries = [
    { ...correctionImport, object_id: 'other_historical_correction' },
    { ...correctionImport, object_id: undefined },
    { ...correctionImport, object_type: 'box' },
    { ...correctionImport, action: 'update' },
    {
      ...correctionImport,
      object_id: undefined,
      metadata: { operation: legacyCorrection },
    },
    {
      action: 'import',
      description: correctionImport.description,
      resource: {
        type: 'historical_correction',
        identifier: 'other_historical_correction',
      },
    },
  ];
  for (const entry of entries) {
    for (const [t] of correctionCopy) {
      assert.equal(audit.getAuditDescriptionLabel(entry, t), entry.description);
      assert.equal(audit.getAuditBusinessSummary(entry, t), entry.description);
    }
  }
});

test('FR measurement creation is readable and distinct from a correction', () => {
  const created = audit.getAuditDescriptionLabel(
    { action: 'entry', description: 'Biological measurement for 2026-09-15' },
    tFr,
  );
  const corrected = audit.getAuditDescriptionLabel(
    { action: 'update', description: 'Biological measurement for 2026-09-15' },
    tFr,
  );

  assert.equal(created, 'Relevé biologique enregistré');
  assert.equal(corrected, 'Relevé biologique corrigé');
  assert.notEqual(created, corrected);
});

test('EN measurement creation is readable and distinct from a correction', () => {
  const created = audit.getAuditDescriptionLabel(
    { action: 'entry', description: 'Biological measurement for 2026-09-15' },
    tEn,
  );
  const corrected = audit.getAuditDescriptionLabel(
    { action: 'update', description: 'Biological measurement for 2026-09-15' },
    tEn,
  );

  assert.equal(created, 'Biological record saved');
  assert.equal(corrected, 'Biological record corrected');
  assert.notEqual(created, corrected);
});

test('a legacy edited measurement keeps the correction wording', () => {
  const label = audit.getAuditDescriptionLabel(
    {
      action: 'update',
      description: 'Biological measurement edited for 2026-09-15',
    },
    tFr,
  );
  assert.equal(label, 'Relevé biologique corrigé');
});

test('the legacy measurement creation description is translated in FR', () => {
  const label = audit.getAuditDescriptionLabel(
    { action: 'entry', description: 'Biological measurement recorded' },
    tFr,
  );

  assert.equal(label, 'Relevé biologique enregistré');
  assert.equal(label.includes('Biological measurement recorded'), false);
  assert.notEqual(label, tFr('auditDescriptionMeasurementCorrected'));
});

test('the legacy measurement creation description is translated in EN', () => {
  const label = audit.getAuditDescriptionLabel(
    { action: 'entry', description: 'Biological measurement recorded' },
    tEn,
  );

  assert.equal(label, 'Biological record saved');
  assert.notEqual(label, tEn('auditDescriptionMeasurementCorrected'));
});

test('the legacy measurement creation is treated as a creation, not a correction', () => {
  const legacy = {
    action: 'entry',
    description: 'Biological measurement recorded',
  };
  const modernCreation = {
    action: 'entry',
    description: 'Biological measurement for 2026-09-15',
  };
  const correction = {
    action: 'update',
    description: 'Biological measurement for 2026-09-15',
  };

  const legacyFr = audit.getAuditDescriptionLabel(legacy, tFr);
  const legacyEn = audit.getAuditDescriptionLabel(legacy, tEn);

  assert.equal(legacyFr, audit.getAuditDescriptionLabel(modernCreation, tFr));
  assert.equal(legacyEn, audit.getAuditDescriptionLabel(modernCreation, tEn));
  assert.notEqual(legacyFr, audit.getAuditDescriptionLabel(correction, tFr));
  assert.notEqual(legacyEn, audit.getAuditDescriptionLabel(correction, tEn));
});

test('Responsable events render readable FR and EN wording', () => {
  const cases = [
    [
      'Institution Responsable granted by platform',
      'Statut Responsable accordé par la plateforme',
      'Manager status granted by the platform',
    ],
    [
      'Institution Responsable revoked by platform',
      'Statut Responsable retiré par la plateforme',
      'Manager status revoked by the platform',
    ],
    [
      'Institution Responsable relinquished',
      'Statut Responsable abandonné',
      'Manager status relinquished',
    ],
  ];

  for (const [description, frLabel, enLabel] of cases) {
    const entry = { action: 'update', description };
    assert.equal(audit.getAuditDescriptionLabel(entry, tFr), frLabel);
    assert.equal(audit.getAuditDescriptionLabel(entry, tEn), enLabel);
  }
});

test('a movement without a visible destination uses the generic translated summary', () => {
  const entry = {
    action: 'update',
    description: 'Box moved',
    business_details: {
      type: 'box_movement',
      moved_at: '2026-08-11T22:30:00Z',
    },
  };
  assert.equal(audit.getAuditBusinessSummary(entry, tFr), 'Boîte déplacée');
  assert.equal(audit.getAuditBusinessSummary(entry, tEn), 'Box moved');
});

test('box deactivation and reactivation are readable in both languages', () => {
  const deactivated = {
    action: 'update',
    description: 'Box deactivated: ATL-AAU-1.001',
  };
  const reactivated = {
    action: 'update',
    description: 'Box reactivated: ATL-AAU-1.001',
  };

  assert.equal(
    audit.getAuditDescriptionLabel(deactivated, tFr),
    'Boîte désactivée : ATL-AAU-1.001',
  );
  assert.equal(
    audit.getAuditDescriptionLabel(reactivated, tFr),
    'Boîte réactivée : ATL-AAU-1.001',
  );
  assert.equal(
    audit.getAuditDescriptionLabel(deactivated, tEn),
    'Box deactivated: ATL-AAU-1.001',
  );
  assert.equal(
    audit.getAuditDescriptionLabel(reactivated, tEn),
    'Box reactivated: ATL-AAU-1.001',
  );
});

test('member access descriptions are readable and never raw English in FR', () => {
  const cases = [
    ['Member access created', 'Accès utilisateur créé'],
    ['Member access restored', 'Accès utilisateur réactivé'],
    ['Member access updated', 'Accès utilisateur modifié'],
  ];

  for (const [description, frLabel] of cases) {
    assert.equal(
      audit.getAuditDescriptionLabel({ action: 'update', description }, tFr),
      frLabel,
    );
  }
});

test('member role and activation changes are readable', () => {
  assert.equal(audit.getAuditMetadataKeyLabel('role', tFr), 'Rôle');
  assert.equal(
    audit.getAuditMetadataKeyLabel('acces_actif', tFr),
    'Accès actif',
  );
  assert.equal(audit.getAuditMetadataKeyLabel('role', tEn), 'Role');
  assert.equal(
    audit.getAuditMetadataKeyLabel('acces_actif', tEn),
    'Access active',
  );
  assert.equal(audit.getAuditValueLabel('lab_technician', tFr), 'Technicien');
  assert.equal(audit.getAuditValueLabel('viewer', tEn), 'Read-only mode');
  assert.equal(audit.formatAuditMetadataValue(true, tFr), 'Oui');
  assert.equal(audit.formatAuditMetadataValue(false, tEn), 'No');
});

test('raw is_responsable wording never reaches the interface', () => {
  const keyLabel = audit.getAuditMetadataKeyLabel('is_responsable', tFr);
  assert.equal(keyLabel, 'Statut Responsable');
  assert.equal(keyLabel.includes('is_responsable'), false);
  assert.equal(
    audit.getAuditMetadataKeyLabel('is_responsable', tEn),
    'Manager status',
  );
  assert.equal(audit.formatAuditMetadataValue(true, tFr), 'Oui');
});

test('a scientific zero stays a real value', () => {
  assert.equal(audit.formatAuditMetadataValue(0, tFr), '0');
  assert.equal(audit.formatAuditMetadataValue(0, tEn), '0');
  assert.equal(audit.formatAuditChange({ avant: 4, apres: 0 }, tFr), '4 -> 0');
  assert.equal(audit.formatAuditChange({ before: 0, after: 0 }, tEn), '0 -> 0');
  assert.equal(audit.formatAuditMetadataValue(null, tFr), '-');
  assert.equal(audit.formatAuditMetadataValue('', tFr), '-');
  assert.equal(audit.formatAuditMetadataValue(undefined, tFr), '-');
});

test('rich inline summaries preserve box wording, changes, notes, and zero', () => {
  const recorded = {
    type: 'measurement',
    values: { polypes: 0, ephyrules: 3, salinite_psu: '2.00', note: 'Stable' },
  };
  const corrected = {
    type: 'measurement',
    changes: {
      polypes: { before: 0, after: 5 },
      ephyrules: { before: 3, after: 8 },
      salinite_psu: { before: '2.00', after: '2.80' },
      note: { before: '', after: 'À surveiller' },
    },
  };
  const movement = {
    type: 'box_movement',
    from_zone: 'Cabinet 15 C',
    to_zone: 'Cabinet 10 C',
  };

  assert.equal(
    JSON.stringify(
      audit.getAuditBoxSummaryParts(
        { action: 'entry', description: '', business_details: recorded },
        tFr,
      ),
    ),
    JSON.stringify(['Relevé ', ' effectué']),
  );
  assert.equal(
    JSON.stringify(
      audit.getAuditBoxSummaryParts(
        { action: 'update', description: '', business_details: corrected },
        tFr,
      ),
    ),
    JSON.stringify(['Relevé ', ' corrigé']),
  );
  assert.equal(
    JSON.stringify(
      audit.getAuditBoxSummaryParts(
        { action: 'update', description: '', business_details: movement },
        tFr,
      ),
    ),
    JSON.stringify(['', ' déplacée vers Cabinet 10 C']),
  );

  const recordedItems = audit.getAuditInlineBusinessItems(recorded, tFr);
  assert.equal(recordedItems[0].value, '0');
  assert.equal(recordedItems[2].unit, undefined);
  assert.equal(recordedItems[2].value, '2.00');
  const correctedItems = audit.getAuditInlineBusinessItems(corrected, tFr);
  assert.equal(
    JSON.stringify(
      correctedItems.map(({ key, before, after }) => ({ key, before, after })),
    ),
    JSON.stringify([
      { key: 'polypes', before: '0', after: '5' },
      { key: 'ephyrules', before: '3', after: '8' },
      { key: 'salinite_psu', before: '2.00', after: '2.80' },
    ]),
  );
  assert.equal(audit.getAuditBusinessNote(recorded), 'Stable');
  assert.equal(audit.getAuditBusinessNote(corrected), 'À surveiller');
  assert.equal(
    JSON.stringify(audit.getAuditInlineBusinessItems(movement, tFr)),
    JSON.stringify([]),
  );
});

test('every UPDATE measurement event stays a correction even without a change payload', () => {
  const correction = {
    action: 'update',
    description: 'Biological measurement for 2026-09-16',
    business_details: { type: 'measurement', values: { polypes: 7 } },
  };

  assert.equal(
    JSON.stringify(audit.getAuditBoxSummaryParts(correction, tFr)),
    JSON.stringify(['Relevé ', ' corrigé']),
  );
  assert.equal(
    audit.getAuditDescriptionLabel(correction, tFr),
    'Relevé biologique corrigé',
  );
});

test('subculture summaries name all children and the parent in FR and EN', () => {
  const oneChild = {
    action: 'subculture',
    description: 'Subculture created from SF.001',
    business_details: {
      type: 'subculture',
      parent_global_code: 'SF.001',
      child_global_codes: ['SF.002'],
    },
  };
  const manyChildren = {
    ...oneChild,
    business_details: {
      ...oneChild.business_details,
      child_global_codes: ['SF.002', 'SF.003', 'SF.004'],
    },
  };

  assert.equal(
    audit.getAuditBusinessSummary(oneChild, tFr),
    'SF.002 créée via repiquage de SF.001',
  );
  assert.equal(
    audit.getAuditBusinessSummary(oneChild, tEn),
    'SF.002 created by transplanting SF.001',
  );
  assert.equal(
    audit.getAuditBusinessSummary(manyChildren, tFr),
    'SF.002, SF.003, SF.004 créées via repiquage de SF.001',
  );
  assert.equal(
    audit.getAuditBusinessSummary(manyChildren, tEn),
    'SF.002, SF.003, SF.004 created by transplanting SF.001',
  );
  // The rich child+parent summary replaces the parent presentation, so no
  // second parent reference is rendered.
  assert.equal(
    audit.hasAuditSubcultureSummary(oneChild.business_details),
    true,
  );
  assert.equal(
    audit.hasAuditSubcultureSummary(manyChildren.business_details),
    true,
  );
  assert.equal(audit.getAuditBoxSummaryParts(oneChild, tFr), null);
  assert.equal(audit.getAuditBoxSummaryParts(manyChildren, tFr), null);
});

test('a legacy subculture without usable children keeps the parent box visible', () => {
  const legacy = {
    action: 'subculture',
    description: 'Subculture created from SF.001',
    business_details: { type: 'subculture', parent_global_code: 'SF.001' },
  };

  // No usable child list: the rich summary must not mask the parent, so the
  // established relation presentation stays available.
  assert.equal(audit.hasAuditSubcultureSummary(legacy.business_details), false);
  assert.equal(
    JSON.stringify(audit.getAuditBoxSummaryParts(legacy, tFr)),
    JSON.stringify(['Repiquage depuis ', '']),
  );
  assert.equal(
    JSON.stringify(audit.getAuditBoxSummaryParts(legacy, tEn)),
    JSON.stringify(['Transplant from ', '']),
  );
});

test('a subculture without parent or children invents no relation', () => {
  const orphan = {
    action: 'subculture',
    description: 'Subculture created from ',
    business_details: { type: 'subculture' },
  };

  assert.equal(audit.hasAuditSubcultureSummary(orphan.business_details), false);
  assert.equal(audit.getAuditBusinessSummary(orphan, tFr), 'Repiquage créé');

  const timelineSource = readSource('../src/components/AuditTimeline.tsx');
  assert.match(
    timelineSource,
    /if \(!parentCode && !children\.length\) return null;/,
  );
  assert.match(timelineSource, /if \(hidePrimaryResource\) return null;/);
});

test('initial polyp wording distinguishes zero, one, plural, and missing values', () => {
  assert.equal(audit.getAuditInitialPolypsLabel(0, tFr), '0 polypes initiaux');
  assert.equal(audit.getAuditInitialPolypsLabel(1, tFr), '1 polype initial');
  assert.equal(audit.getAuditInitialPolypsLabel(2, tFr), '2 polypes initiaux');
  assert.equal(audit.getAuditInitialPolypsLabel(0, tEn), '0 initial polyps');
  assert.equal(audit.getAuditInitialPolypsLabel(1, tEn), '1 initial polyp');
  assert.equal(audit.getAuditInitialPolypsLabel(2, tEn), '2 initial polyps');

  const timelineSource = readSource('../src/components/AuditTimeline.tsx');
  assert.match(timelineSource, /child\.initial_polyp_count !== null/);
  assert.match(
    timelineSource,
    /getAuditInitialPolypsLabel\(child\.initial_polyp_count, t\)/,
  );
});

test('structured lifecycle transitions distinguish activation, reactivation, and deactivation', () => {
  const cases = [
    [{ from: 'pending_review', to: 'active' }, [' activée', ' activated']],
    [{ from: 'inactive', to: 'active' }, [' réactivée', ' reactivated']],
    [{ from: 'active', to: 'inactive' }, [' désactivée', ' deactivated']],
  ];
  for (const [transition, [frSuffix, enSuffix]] of cases) {
    const entry = {
      action: 'update',
      description: 'Legacy wording must not decide the transition',
      business_details: { type: 'box_status', transition },
    };
    assert.equal(
      JSON.stringify(audit.getAuditBoxSummaryParts(entry, tFr)),
      JSON.stringify(['', frSuffix]),
    );
    assert.equal(
      JSON.stringify(audit.getAuditBoxSummaryParts(entry, tEn)),
      JSON.stringify(['', enSuffix]),
    );
  }
});

test('known business events never fall through to raw English in FR', () => {
  const descriptions = [
    'Biological measurement for 2026-09-15',
    'Biological measurement edited for 2026-09-15',
    'Biological measurement recorded',
    'Box created manually: ATL-AAU-1.001',
    'Box opened: ATL-AAU-1.001',
    'QR scan of ATL-AAU-1.001',
    'Box archived: ATL-AAU-1.001',
    'Box activated: ATL-AAU-1.001',
    'Box deactivated: ATL-AAU-1.001',
    'Box reactivated: ATL-AAU-1.001',
    'Box moved to Cabinet-15',
    'Subculture created from ATL-AAU-1.001',
    'Manual temperature recorded: Cabinet-15',
    'Manual salinity recorded: Cabinet-15',
    'Manual salinity updated: Cabinet-15',
    'Thermal zone created: Cabinet-15',
    'Thermal zone updated: Cabinet-15',
    'Probe created: SONDE-15-01',
    'Box transfer prepared: ATL-AAU-1.001',
    'Transfer imported from Aquarium de Paris',
    'Alert resolved: Polyp drop detected',
    'Historical box inventory initialized for Aquarium de Paris',
    'Historical box qualified as active: ATL-AAU-1.001',
    'Species created: Aurelia aurita',
    'Species updated: Aurelia aurita',
    'Strain created: 1-ATL',
    'Strain updated: 1-ATL',
    'Member access created',
    'Member access restored',
    'Member access updated',
    'Weekly biological measurement CSV export',
    'Organization created',
    'Organization updated',
    'Organization deleted',
    'Institution Responsable granted by platform',
    'Institution Responsable revoked by platform',
    'Institution Responsable relinquished',
    'Password reset from the login page',
    'Institution temperature thresholds updated',
  ];

  for (const description of descriptions) {
    const label = audit.getAuditDescriptionLabel(
      { action: 'update', description },
      tFr,
    );
    assert.notEqual(label, description, `unmapped description: ${description}`);
  }
});

test('the qualified historical box status is translated', () => {
  const label = audit.getAuditDescriptionLabel(
    {
      action: 'update',
      description: 'Historical box qualified as inactive: ATL-AAU-1.001',
    },
    tFr,
  );
  assert.equal(label, 'Boîte historique qualifiée (Inactive) : ATL-AAU-1.001');
});

test('legacy account snapshots never expose arbitrary technical usernames', () => {
  for (const raw of [
    'internal_0123456789abcdef',
    'legacy-tech',
    'Audit SUBJECT',
    'audit-subject@example.org',
  ]) {
    const entry = {
      object_type: 'account',
      object_id: raw,
      business_details: { type: 'account', values: { nom: raw, email: raw } },
    };
    assert.equal(audit.getAuditTargetLabel(entry), '');
    assert.equal(audit.getAuditTargetLabel(entry, tFr), fr.historicalUser);
    assert.equal(audit.getAuditTargetLabel(entry, tEn), en.historicalUser);
  }
});

test('administration account targets use normalized business details, never the internal id', () => {
  const entry = {
    action: 'update',
    description: 'Member access updated',
    object_type: 'account',
    object_id: 'internal_0123456789abcdef',
    account_identity: {
      first_name: 'Audit',
      last_name: 'Subject',
      email: 'audit-subject@example.org',
    },
    business_details: {
      type: 'account',
      values: { nom: 'Audit SUBJECT', email: 'audit-subject@example.org' },
    },
  };
  assert.equal(audit.getAuditTargetLabel(entry), 'Audit SUBJECT');

  const emailOnly = {
    ...entry,
    account_identity: {
      first_name: '',
      last_name: '',
      email: 'audit-subject@example.org',
    },
    business_details: {
      type: 'account',
      values: {
        nom: 'internal_0123456789abcdef',
        email: 'audit-subject@example.org',
      },
    },
  };
  assert.equal(
    audit.getAuditTargetLabel(emailOnly),
    'audit-subject@example.org',
  );

  const noValues = {
    ...entry,
    account_identity: null,
    business_details: { type: 'account' },
  };
  assert.equal(audit.getAuditTargetLabel(noValues), '');

  const boxEntry = {
    action: 'update',
    description: 'Box deactivated: ATL-AAU-1.001',
    object_type: 'box',
    object_id: 'ATL-AAU-1.001',
  };
  assert.equal(audit.getAuditTargetLabel(boxEntry), 'ATL-AAU-1.001');

  const adminSource = readSource('../src/components/AdminAuditSection.tsx');
  assert.match(
    adminSource,
    /formatReadableUserIdentity\(entry\.user_identity\) \|\|\s*t\('historicalUser'\)/,
  );
  assert.doesNotMatch(adminSource, /\{entry\.user\}/);
});

test('personal resource labels never expose an internal identifier', () => {
  assert.equal(
    audit.getPersonalResourceLabel({
      type: 'account',
      identifier: 'internal_0123456789abcdef',
      label: 'untrusted-label',
      account_identity: {
        first_name: 'Audit',
        last_name: 'Subject',
        email: '',
      },
    }),
    'Audit SUBJECT',
  );
  assert.equal(
    audit.getPersonalResourceLabel({
      type: 'account',
      identifier: 'internal_0123456789abcdef',
      label: null,
    }),
    '',
  );
  assert.equal(
    audit.getPersonalResourceLabel({
      type: 'account',
      identifier: 'internal_0123456789abcdef',
      label: 'internal_0123456789abcdef',
    }),
    '',
  );
  assert.equal(
    audit.getPersonalResourceLabel({
      type: 'box',
      identifier: 'ATL-AAU-1.001',
      label: 'ATL-AAU-1.001',
    }),
    'ATL-AAU-1.001',
  );
});

test('raw audit object ids are never rendered as history targets', () => {
  // Alerts, species and strains store a primary key in object_id.
  const opaqueTargets = [
    {
      action: 'update',
      description: 'Alert resolved: Temperature too high',
      object_type: 'alert',
      object_id: '123',
    },
    {
      action: 'creation',
      description: 'Species created: Aurelia aurita',
      object_type: 'species',
      object_id: '42',
    },
    {
      action: 'creation',
      description: 'Strain created: AAU',
      object_type: 'strain',
      object_id: '7',
    },
    {
      action: 'update',
      description: 'Unknown event',
      object_type: 'widget',
      object_id: 'opaque-target',
    },
  ];
  for (const entry of opaqueTargets) {
    assert.equal(audit.getAuditTargetLabel(entry), '');
    assert.equal(
      audit.getPersonalResourceLabel({
        type: entry.object_type,
        identifier: entry.object_id,
        label: entry.object_id,
      }),
      '',
    );
  }

  // A box code, a zone name and a probe code stay readable secondary targets.
  const safeTargets = [
    { object_type: 'box', object_id: 'ATL-AAU-1.001' },
    { object_type: 'thermal_zone', object_id: 'Cabinet 15 C' },
    { object_type: 'probe', object_id: 'SONDE-15-01' },
  ];
  for (const target of safeTargets) {
    assert.equal(
      audit.getAuditTargetLabel({
        action: 'update',
        description: 'Event',
        ...target,
      }),
      target.object_id,
    );
  }

  // Defence in depth: an opaque id is refused even for an allowlisted type.
  assert.equal(
    audit.getAuditTargetLabel({
      action: 'update',
      description: 'Box moved',
      object_type: 'box',
      object_id: '550e8400-e29b-41d4-a716-446655440000',
    }),
    '',
  );
  assert.equal(
    audit.getAuditTargetLabel({
      action: 'update',
      description: 'Box moved',
      object_type: 'box',
      object_id: '12345',
    }),
    '',
  );

  // The inventory initialization writer stores the organization primary key, so
  // it is not a readable target type. Its description carries the context.
  assert.equal(
    audit.getAuditTargetLabel({
      action: 'import',
      description: 'Historical box inventory initialized for Aquarium de Paris',
      object_type: 'box_inventory_initialization',
      object_id: '3',
    }),
    '',
  );
  assert.equal(
    audit.getPersonalResourceLabel({
      type: 'box_inventory_initialization',
      identifier: '3',
      label: '3',
    }),
    '',
  );

  const presentationSource = readSource('../src/utils/auditPresentation.ts');
  const allowlistStart = presentationSource.indexOf(
    'const READABLE_TARGET_OBJECT_TYPES',
  );
  const allowlistSource = presentationSource.slice(
    allowlistStart,
    presentationSource.indexOf(']);', allowlistStart),
  );
  assert.equal(allowlistSource.includes('box_inventory_initialization'), false);
  for (const readableType of [
    'box',
    'measurements',
    'organization',
    'probe',
    'thermal_zone',
  ]) {
    assert.equal(allowlistSource.includes(`'${readableType}'`), true);
  }

  // The safe summary keeps its business message, so nothing useful is lost.
  assert.equal(
    audit.getAuditDescriptionLabel(
      { action: 'update', description: 'Alert resolved: Temperature too high' },
      tFr,
    ),
    'Alerte résolue : Temperature too high',
  );
  assert.equal(
    audit
      .getAuditDescriptionLabel(
        { action: 'creation', description: 'Species created: Aurelia aurita' },
        tFr,
      )
      .includes('Aurelia aurita'),
    true,
  );
  assert.equal(
    audit.getPersonalResourceLabel({
      type: 'alert',
      identifier: '123',
      label: '123',
    }),
    '',
  );

  // No component renders a placeholder target, and the box preview stays in use.
  const adminSource = readSource('../src/components/AdminAuditSection.tsx');
  const profileSource = readSource(
    '../src/components/ProfileActionsSection.tsx',
  );
  for (const source of [adminSource, profileSource]) {
    assert.doesNotMatch(source, /targetLabel \|\| '-'/);
    assert.match(source, /<BoxTrackingPreview/);
  }
});

test('action and object type labels are translated', () => {
  assert.equal(
    audit.getAuditActionLabel({ action: 'entry' }, tFr),
    'Nouvelle donnée enregistrée',
  );
  assert.equal(
    audit.getAuditActionLabel({ action: 'update' }, tEn),
    'Change saved',
  );
  assert.equal(
    audit.getAuditActionLabel(
      { action: 'unknown', action_label: 'Custom' },
      tFr,
    ),
    'Custom',
  );
  assert.equal(audit.getAuditObjectTypeLabel('account', tFr), 'Compte');
  assert.equal(audit.getAuditObjectTypeLabel('box', tEn), 'Box');
  assert.equal(audit.getAuditObjectTypeLabel('', tFr), '-');
});

test('corrected measurement changes render inline without a duplicate disclosure', () => {
  const details = audit.getAuditBusinessDetailContent({
    type: 'measurement',
    values: {
      date: '2026-09-15',
      polypes: 0,
      ephyrules: 6,
      salinite_psu: '35.0',
      notes: 'Real note',
    },
    changes: { polypes: { before: 4, after: 0 } },
  });

  assert.equal(details.values, null);
  assert.equal(details.changes, null);
  assert.equal(audit.hasAuditBusinessDetails({ type: 'unknown' }), false);
  assert.equal(audit.hasAuditBusinessDetails(undefined), false);
  assert.equal(
    audit.hasAuditBusinessDetails({ type: 'measurement', values: {} }),
    false,
  );
  assert.equal(
    audit.hasAuditBusinessDetails({
      type: 'measurement',
      values: { polypes: 0 },
    }),
    false,
  );
  assert.equal(
    audit.hasAuditBusinessDetails({
      type: 'measurement',
      changes: { polypes: { before: 4, after: 0 } },
    }),
    false,
  );
});

test('recorded measurement date and inline values do not create a disclosure', () => {
  const details = audit.getAuditBusinessDetailContent({
    type: 'measurement',
    values: {
      date: '2026-09-15',
      polypes: 0,
      ephyrules: 3,
      salinite_psu: '35.0',
      notes: 'Shown separately',
      source: 'web_app',
      measurement_id: 42,
    },
  });

  assert.equal(
    JSON.stringify(details),
    JSON.stringify({ values: null, changes: null }),
  );
});

test('real normalized notes render without empty filler text', () => {
  assert.equal(
    audit.getAuditBusinessNote({
      type: 'measurement',
      values: { notes: '  Healthy culture  ' },
    }),
    'Healthy culture',
  );
  assert.equal(
    audit.getAuditBusinessNote({
      type: 'box_movement',
      note: '  Routine move  ',
    }),
    'Routine move',
  );
  assert.equal(
    audit.getAuditBusinessNote({
      type: 'box_status',
      stop_reason: '  End of culture  ',
    }),
    'End of culture',
  );
  assert.equal(
    audit.getAuditBusinessNote({
      type: 'measurement',
      values: { notes: '   ' },
    }),
    '',
  );
  assert.equal(
    audit.getAuditBusinessNote({ type: 'box_movement', note: '' }),
    '',
  );

  const timelineSource = readSource('../src/components/AuditTimeline.tsx');
  const profileSource = readSource(
    '../src/components/ProfileActionsSection.tsx',
  );
  const adminSource = readSource('../src/components/AdminAuditSection.tsx');
  assert.match(
    timelineSource,
    /className="audit-business-note" aria-label=\{`\$\{label\} \$\{preview\}`\}/,
  );
  assert.doesNotMatch(timelineSource, /title=\{note\}/);
  assert.match(timelineSource, /\{label\} \{note\}/);
  assert.match(
    profileSource,
    /<AuditBusinessNote details=\{entry\.business_details\} t=\{t\} \/>/,
  );
  assert.match(
    adminSource,
    /<AuditBusinessNote details=\{entry\.business_details\} t=\{t\} \/>/,
  );
});

test('a first location assignment is presented in the direct summary', () => {
  const items = audit.getAuditInlineBusinessItems(
    { type: 'box_movement', to_zone: 'Nursery B' },
    tFr,
  );
  assert.equal(JSON.stringify(items), JSON.stringify([]));
  assert.equal(
    JSON.stringify(
      audit.getAuditBoxSummaryParts(
        {
          action: 'update',
          description: '',
          business_details: { type: 'box_movement', to_zone: 'Nursery B' },
        },
        tFr,
      ),
    ),
    JSON.stringify(['', ' déplacée vers Nursery B']),
  );
});

test('salinity rendering preserves zero, hides null, and never duplicates PSU', () => {
  const normal = audit.getAuditInlineBusinessItems(
    { type: 'measurement', values: { salinite_psu: '35.00 PSU' } },
    tFr,
  );
  const zero = audit.getAuditInlineBusinessItems(
    { type: 'measurement', values: { salinite_psu: 0 } },
    tFr,
  );
  const missing = audit.getAuditInlineBusinessItems(
    { type: 'measurement', values: { salinite_psu: null } },
    tFr,
  );
  const correction = audit.getAuditInlineBusinessItems(
    {
      type: 'measurement',
      changes: { salinite_psu: { before: null, after: '0 PSU' } },
    },
    tFr,
  );

  assert.equal(normal[0].label, 'Salinité (PSU)');
  assert.equal(normal[0].value, '35.00');
  assert.equal(normal[0].unit, undefined);
  assert.equal(zero[0].value, '0');
  assert.equal(JSON.stringify(missing), JSON.stringify([]));
  assert.equal(correction[0].before, '-');
  assert.equal(correction[0].after, '0');
  assert.equal(
    JSON.stringify([...normal, ...zero, ...correction]).includes('- PSU'),
    false,
  );
});

test('movement history shows only a stored previous zone below its title', () => {
  const movement = {
    action: 'update',
    description: 'Box moved to Zone 5.0°C',
    business_details: {
      type: 'box_movement',
      from_zone: 'Zone 15.0°C',
      to_zone: 'Zone 5.0°C',
    },
  };
  const boxReference = {
    id: 1,
    global_code: 'CMA-JAP-1.001',
    species_scientific_name: 'Aurelia',
  };
  const html = renderBusinessRow(movement, tFr, boxReference);
  const text = html.replace(/<[^>]*>/g, '');
  assert.match(text, /CMA-JAP-1\.001 déplacée vers Zone 5\.0°C/);
  assert.match(text, /Anciennement : Zone 15\.0°C/);
  assert.equal(
    audit.getAuditInlineBusinessItems(movement.business_details, tFr).length,
    0,
  );
  assert.equal((html.match(/Zone 15\.0°C/g) ?? []).length, 1);
  assert.match(
    renderBusinessRow(movement, tEn, boxReference).replace(/<[^>]*>/g, ''),
    /CMA-JAP-1\.001 moved to Zone 5\.0°C/,
  );

  const initial = {
    ...movement,
    business_details: { type: 'box_movement', to_zone: 'Zone 5.0°C' },
  };
  assert.match(
    renderBusinessRow(initial, tFr, boxReference).replace(/<[^>]*>/g, ''),
    /CMA-JAP-1\.001 déplacée vers Zone 5\.0°C/,
  );
  assert.doesNotMatch(renderBusinessRow(initial), /Anciennement/);

  const legacy = {
    ...movement,
    business_details: { type: 'box_movement', to_zone: 'Zone 5.0°C' },
  };
  assert.match(
    renderBusinessRow(legacy, tFr, boxReference).replace(/<[^>]*>/g, ''),
    /CMA-JAP-1\.001 déplacée vers Zone 5\.0°C/,
  );
  assert.doesNotMatch(renderBusinessRow(legacy), /Anciennement|Previously/);

  const producer = readSource('../../backend/apps/audit/services.py');
  assert.match(
    producer,
    /from_zone=_safe_string\(metadata\.get\("from_thermal_zone_name"\), allow_empty=True\)/,
  );
});

test('long notes stay complete in markup while the shared timeline preview is clamped', () => {
  const notes = [
    'a'.repeat(5000),
    'This is a longer note with ordinary prose, several clauses, and enough text to continue past three lines in the action history. '.repeat(
      12,
    ),
  ];
  for (const note of notes) {
    const entry = {
      action: 'entry',
      description: 'Biological measurement recorded',
      business_details: { type: 'measurement', values: { polypes: 0, note } },
    };
    const html = renderBusinessRow(entry);
    assert.ok(html.includes(`Note : ${note.trim()}`));
    assert.ok(html.includes('Note :'));
    assert.match(html, /class="audit-business-note" aria-label="Note : [^"]+"/);
    assert.ok(html.includes(note.trim()));
    assert.doesNotMatch(html, /title=/);
    assert.equal(
      audit.getAuditBusinessNote(entry.business_details),
      note.trim(),
    );
    assert.equal(
      (html.match(/a/g) ?? []).length >= note.match(/a/g).length,
      true,
    );
  }

  const noteCss = readSource('../src/styles/components/audit-timeline.css');
  const popoverCss = readSource('../src/styles/components/popovers.css');
  const adminCss = readSource('../src/styles/pages/administration.css');
  const profileCss = readSource('../src/styles/pages/profile.css');
  assert.match(
    noteCss,
    /\.audit-business-note\s*\{[^}]*min-width:\s*0;[^}]*overflow:\s*hidden;[^}]*overflow-wrap:\s*anywhere;[^}]*-webkit-box-orient:\s*vertical;[^}]*-webkit-line-clamp:\s*3;/s,
  );
  const timelineSource = readSource('../src/components/AuditTimeline.tsx');
  assert.match(
    timelineSource,
    /className="audit-business-note" aria-label=\{`\$\{label\} \$\{preview\}`\}/,
  );
  assert.doesNotMatch(timelineSource, /title=\{note\}/);
  assert.match(
    popoverCss,
    /\.audit-linked-actions-list li\s*\{[^}]*min-width:\s*0;/s,
  );
  assert.match(adminCss, /\.admin-audit-main\s*\{[^}]*min-width:\s*0;/s);
  assert.match(profileCss, /\.profile-action-main\s*\{[^}]*min-width:\s*0;/s);
});

test('salinity summaries and immutable values are readable in both timelines', () => {
  for (const [t, recorded, updated] of [
    [
      tFr,
      'Salinité manuelle de Zone 15.0°C enregistrée',
      'Salinité manuelle de Zone 15.0°C corrigée',
    ],
    [
      tEn,
      'Manual salinity for Zone 15.0°C saved',
      'Manual salinity for Zone 15.0°C corrected',
    ],
  ]) {
    for (const [action, description, expected] of [
      ['creation', 'Manual salinity recorded: Zone 15.0°C', recorded],
      ['update', 'Manual salinity updated: Zone 15.0°C', updated],
    ]) {
      assert.equal(
        audit.getAuditBusinessSummary({ action, description }, t),
        expected,
      );
    }
  }
  const recorded = audit.getAuditInlineBusinessItems(
    {
      type: 'environment',
      values: { date: '2026-09-15', salinite_psu: '0.00', note: 'Stable' },
    },
    tFr,
  );
  const updated = audit.getAuditInlineBusinessItems(
    {
      type: 'environment',
      values: { date: '2026-09-15', salinite_psu: '35.00' },
      changes: { salinite_psu: { before: '0.00', after: '35.00' } },
    },
    tFr,
  );
  assert.equal(recorded.find(({ key }) => key === 'date')?.value, '15/09/2026');
  assert.equal(
    recorded.find(({ key }) => key === 'salinite_psu')?.value,
    '0.00',
  );
  assert.equal(
    updated.find(({ key }) => key === 'salinite_psu')?.before,
    '0.00',
  );
  assert.equal(
    updated.find(({ key }) => key === 'salinite_psu')?.after,
    '35.00',
  );
  assert.equal(updated.find(({ key }) => key === 'date')?.value, '15/09/2026');
  assert.equal(updated.filter(({ key }) => key === 'salinite_psu').length, 1);
  assert.equal(
    audit.getAuditInlineBusinessItems(
      {
        type: 'environment',
        values: { salinite_psu: 0 },
      },
      tFr,
    )[0].value,
    '0',
  );

  const adminSource = readSource('../src/components/AdminAuditSection.tsx');
  const profileSource = readSource(
    '../src/components/ProfileActionsSection.tsx',
  );
  const timelineSource = readSource('../src/components/AuditTimeline.tsx');
  for (const source of [adminSource, profileSource]) {
    assert.match(source, /<AuditPrimarySummary\b/);
    assert.match(source, /<AuditInlineBusinessSummary\b/);
    assert.doesNotMatch(
      source,
      /<AuditDisclosureButton\b|<AuditBusinessDetail\b|aria-expanded|expandedEntryId|isExpanded/,
    );
  }
  assert.match(timelineSource, /getAuditBusinessSummary\(entry, t\)/);
  assert.match(
    timelineSource,
    /getAuditInlineBusinessItems\(details, t, description, entry\)/,
  );
  assert.doesNotMatch(
    timelineSource,
    /<AuditDisclosureButton\b|<AuditBusinessDetail\b|aria-expanded/,
  );
  assert.match(adminSource, /<AuditLinkedActionsPopover\b/);
});

test('manual environment rows keep the target in the title and use compact values', () => {
  for (const [t, title] of [
    [tFr, 'Température manuelle de Zone 15.0°C enregistrée'],
    [tEn, 'Manual temperature for Zone 15.0°C recorded'],
  ]) {
    const entry = {
      action: 'update',
      object_type: 'thermal_zone',
      object_id: 'Zone 15.0°C',
      description: 'Manual temperature recorded: Zone 15.0°C',
      business_details: {
        type: 'environment',
        values: { date: '2026-09-15', temperature_c: '15.00' },
      },
    };
    assert.equal(audit.getAuditBusinessSummary(entry, t), title);
    assert.equal(audit.hasAuditManualEnvironmentTarget(entry), true);
    const items = audit.getAuditInlineBusinessItems(
      entry.business_details,
      t,
      entry.description,
    );
    assert.equal(
      JSON.stringify(
        Array.from(items, ({ value, unit, showLabel }) => [
          value,
          unit,
          showLabel,
        ]),
      ),
      JSON.stringify([['15.00', '°C', false]]),
    );
  }
  const recorded = {
    type: 'environment',
    values: { date: '2026-09-15', salinite_psu: '33.00', note: 'test' },
  };
  const corrected = {
    type: 'environment',
    values: { date: '2026-09-15', salinite_psu: '33.90', note: 'test' },
    changes: { salinite_psu: { before: '33.00', after: '33.90' } },
  };
  assert.equal(
    JSON.stringify(
      Array.from(
        audit.getAuditInlineBusinessItems(
          recorded,
          tFr,
          'Manual salinity recorded: Zone 15.0°C',
        ),
        ({ value, unit, showLabel }) => [value, unit, showLabel],
      ),
    ),
    JSON.stringify([['33.00', 'PSU', false]]),
  );
  assert.equal(
    JSON.stringify(
      Array.from(
        audit.getAuditInlineBusinessItems(
          corrected,
          tFr,
          'Manual salinity updated: Zone 15.0°C',
        ),
        ({ before, after, unit, showLabel }) => [
          before,
          after,
          unit,
          showLabel,
        ],
      ),
    ),
    JSON.stringify([['33.00', '33.90', 'PSU', false]]),
  );
  assert.equal(audit.getAuditBusinessNote(corrected), 'test');
  assert.equal(
    audit.hasAuditManualEnvironmentTarget({
      description: 'Manual salinity recorded: ',
    }),
    false,
  );
});

test('manual environment descriptions without a zone stay translated in FR and EN', () => {
  const cases = [
    [
      'Manual salinity recorded',
      'Salinité manuelle enregistrée',
      'Manual salinity recorded',
    ],
    [
      'Manual salinity updated',
      'Salinité manuelle corrigée',
      'Manual salinity corrected',
    ],
    [
      'Manual temperature recorded',
      'Température manuelle enregistrée',
      'Manual temperature recorded',
    ],
  ];
  for (const [description, frTitle, enTitle] of cases) {
    for (const suffix of ['', ':', ': ', ':    ']) {
      const entry = {
        action: 'update',
        description: `${description}${suffix}`,
        object_type: 'thermal_zone',
        object_id: '',
      };
      assert.equal(audit.getAuditBusinessSummary(entry, tFr), frTitle);
      assert.equal(audit.getAuditBusinessSummary(entry, tEn), enTitle);
      assert.equal(audit.getAuditDescriptionLabel(entry, tFr), frTitle);
      assert.equal(audit.getAuditDescriptionLabel(entry, tEn), enTitle);
      assert.equal(audit.hasAuditManualEnvironmentTarget(entry), false);
      assert.doesNotMatch(frTitle, /\bde\s*(?:enregistrée|corrigée)|:|Manual /);
      const html = renderBusinessRow({ ...entry, business_details: null });
      assert.match(html, new RegExp(frTitle));
      assert.doesNotMatch(
        html,
        /Manual |de\s*(?:enregistrée|corrigée)|audit-target/,
      );
    }
  }
});

test('complete deltas retain zero and use shared accessible old/new markup', () => {
  for (const details of [
    {
      type: 'environment',
      changes: { salinite_psu: { before: 0, after: '33.90' } },
    },
    {
      type: 'account',
      changes: {
        role: { before: 'viewer', after: 'admin' },
        acces_actif: { before: false, after: true },
        is_responsable: { before: false, after: true },
      },
    },
  ]) {
    const items = audit.getAuditInlineBusinessItems(
      details,
      tFr,
      'Member access updated',
    );
    assert.ok(
      items.every(
        ({ before, after }) => before !== undefined && after !== undefined,
      ),
    );
    if (details.type === 'environment') {
      assert.equal(items[0].before, '0');
      assert.equal(items[0].after, '33.90');
    } else {
      assert.equal(
        JSON.stringify(
          Array.from(items, ({ key, before, after }) => [key, before, after]),
        ),
        JSON.stringify([
          ['role', 'Lecteur', 'Administrateur'],
          ['acces_actif', 'Non', 'Oui'],
          ['is_responsable', 'Non', 'Oui'],
        ]),
      );
    }
  }
  const source = readSource('../src/components/AuditTimeline.tsx');
  const css = readSource('../src/styles/components/audit-timeline.css');
  assert.match(source, /audit-inline-value-old/);
  assert.match(source, /audit-inline-value-new/);
  assert.match(source, /audit-change-arrow" aria-hidden="true">\s*→/);
  assert.match(source, /t\('auditPrevious'\)/);
  assert.match(source, /t\('auditNew'\)/);
  assert.match(source, /!item.isDelta/);
  assert.match(
    source,
    /<span className="audit-inline-value">\{item.value\}<\/span>/,
  );
  assert.match(
    source,
    /className="audit-business-note" aria-label=\{`\$\{label\} \$\{preview\}`\}/,
  );
  assert.doesNotMatch(source, /title=\{note\}/);
  assert.match(source, /\{label\} \{note\}/);
  assert.match(
    css,
    /\.audit-inline-value-old \{\s*color: var\(--color-danger-hover\)/,
  );
  assert.match(
    css,
    /\.audit-inline-value-new \{\s*color: var\(--color-success\)/,
  );
  assert.equal(tFr('auditBusinessNoteLabel'), 'Note :');
  assert.equal(tEn('auditBusinessNoteLabel'), 'Note:');
});

test('rendered manual readings and corrections keep units, delta order, and notes separate', () => {
  const recorded = renderBusinessRow({
    action: 'creation',
    description: 'Manual salinity recorded: Zone 15.0°C',
    business_details: {
      type: 'environment',
      values: { salinite_psu: '33.00', note: 'test' },
    },
  });
  assert.match(recorded, /Salinité manuelle de Zone 15.0°C enregistrée/);
  assert.match(
    recorded,
    /class="audit-inline-value">33.00<\/span><span class="audit-inline-unit">PSU<\/span>/,
  );
  assert.doesNotMatch(
    recorded,
    /audit-inline-value-(?:old|new)|audit-change-arrow/,
  );
  assert.match(
    recorded,
    /<p class="audit-business-note" aria-label="Note : test">Note : test<\/p>/,
  );
  assert.doesNotMatch(recorded, /title=/);

  const corrected = renderBusinessRow({
    action: 'update',
    description: 'Manual salinity updated: Zone 15.0°C',
    business_details: {
      type: 'environment',
      changes: { salinite_psu: { before: '33.00', after: '33.90' } },
      values: { salinite_psu: '33.90', note: 'test' },
    },
  });
  assert.match(corrected, /Salinité manuelle de Zone 15.0°C corrigée/);
  assert.match(
    corrected,
    /class="sr-only">Avant: <\/span><span class="audit-inline-value audit-inline-value-old">33.00<\/span><span class="audit-change-arrow" aria-hidden="true">→<\/span><span class="sr-only">Après: <\/span><span class="audit-inline-value audit-inline-value-new">33.90<\/span><span class="audit-inline-unit">PSU<\/span>/,
  );
  assert.match(
    corrected,
    /<\/p><p class="audit-business-note" aria-label="Note : test">Note : test<\/p>/,
  );
  assert.doesNotMatch(corrected, /title=/);
  assert.equal((corrected.match(/33.90/g) ?? []).length, 1);

  const temperature = renderBusinessRow({
    action: 'update',
    description: 'Manual temperature recorded: Zone 15.0°C',
    business_details: {
      type: 'environment',
      values: { temperature_c: '15.00' },
    },
  });
  assert.match(temperature, /Température manuelle de Zone 15.0°C enregistrée/);
  assert.match(
    temperature,
    /class="audit-inline-value">15.00<\/span><span class="audit-inline-unit">°C<\/span>/,
  );
  assert.doesNotMatch(
    temperature,
    /audit-inline-value-(?:old|new)|audit-change-arrow/,
  );
});

test('rendered before/after pairs color both sides even when either value is zero', () => {
  for (const [before, after] of [
    [0, 33],
    [33, 0],
  ]) {
    const html = renderBusinessRow({
      action: 'update',
      description: 'Manual salinity updated: Zone 15.0°C',
      business_details: {
        type: 'environment',
        changes: { salinite_psu: { before, after } },
      },
    });
    assert.match(
      html,
      new RegExp(
        `audit-inline-value-old">${before}<\\/span>.*audit-change-arrow.*→.*audit-inline-value-new">${after}<\\/span>`,
      ),
    );
  }
  const html = renderBusinessRow({
    action: 'update',
    description: 'Member access updated',
    business_details: {
      type: 'account',
      changes: {
        role: { before: 'viewer', after: 'admin' },
        acces_actif: { before: false, after: true },
        is_responsable: { before: false, after: true },
      },
    },
  });
  assert.equal((html.match(/audit-inline-value-old/g) ?? []).length, 3);
  assert.equal((html.match(/audit-inline-value-new/g) ?? []).length, 3);
  assert.equal((html.match(/class="audit-change-arrow"/g) ?? []).length, 3);
  assert.match(html, /Lecteur.*Administrateur/);
  assert.match(html, /Non.*Oui/);
});

test('identical before and after values remain readable but neutral', () => {
  for (const [before, after] of [
    ['33.00', '33.00'],
    [0, 0],
    [false, false],
  ]) {
    const details =
      typeof before === 'boolean'
        ? { type: 'account', changes: { is_responsable: { before, after } } }
        : { type: 'environment', changes: { salinite_psu: { before, after } } };
    const description =
      typeof before === 'boolean'
        ? 'Member access updated'
        : 'Manual salinity updated: Zone 15.0°C';
    const item = audit.getAuditInlineBusinessItems(
      details,
      tFr,
      description,
    )[0];
    assert.equal(item.isDelta, false);
    const html = renderBusinessRow({
      action: 'update',
      description,
      business_details: details,
    });
    assert.equal((html.match(/class="audit-inline-value"/g) ?? []).length, 2);
    assert.match(
      html,
      /class="sr-only">Avant: <\/span><span class="audit-inline-value">[^<]+<\/span><span class="audit-change-arrow" aria-hidden="true">→<\/span><span class="sr-only">Après: <\/span><span class="audit-inline-value">[^<]+<\/span>/,
    );
    assert.doesNotMatch(html, /audit-inline-value-(?:old|new)/);
  }
  const distinctUnderlyingValues = {
    type: 'account',
    changes: { is_responsable: { before: false, after: 'Non' } },
  };
  assert.equal(
    audit.getAuditInlineBusinessItems(
      distinctUnderlyingValues,
      tFr,
      'Member access updated',
    )[0].isDelta,
    true,
  );
  const missing = {
    type: 'environment',
    changes: { salinite_psu: { before: null, after: '' } },
  };
  assert.equal(
    audit.getAuditInlineBusinessItems(missing, tFr)[0].isDelta,
    false,
  );
});

test('account changes and export counts remain visible without expansion', () => {
  const account = audit.getAuditInlineBusinessItems(
    {
      type: 'account',
      values: { nom: 'Test Administrator', role: 'admin', acces_actif: true },
      changes: { acces_actif: { before: false, after: true } },
    },
    tFr,
    'Member access updated',
  );
  assert.equal(account.length, 0); // The single activation has its own semantic title.
  assert.equal(
    account.some(({ key }) => key === 'nom'),
    false,
  );
  assert.equal(
    audit.getAuditInlineBusinessItems({ type: 'export', box_count: 0 }, tFr)[0]
      .value,
    '0',
  );
});

test('account creation uses current structured identity and the recorded role', () => {
  const entry = {
    action: 'creation',
    description: 'Member access created',
    object_type: 'account',
    object_id: 'internal_123',
    account_identity: {
      first_name: 'Admin',
      last_name: 'Témoin',
      email: 'admin@example.org',
    },
    business_details: {
      type: 'account',
      values: {
        nom: 'Admin TÉMOIN',
        email: 'admin@example.org',
        role: 'admin',
        acces_actif: true,
        is_responsable: false,
      },
    },
  };
  assert.equal(
    audit.getAuditBusinessSummary(entry, tFr),
    'Accès utilisateur créé',
  );
  assert.equal(
    audit.getAuditTargetLabel(entry, tFr),
    'Admin TÉMOIN <admin@example.org> rôle : Administrateur',
  );
  assert.equal(
    audit.getAuditTargetLabel(entry, tEn),
    'Admin TÉMOIN <admin@example.org> role: Administrator',
  );
  assert.equal(
    audit.getAuditInlineBusinessItems(entry.business_details, tFr).length,
    0,
  );
  assert.equal(
    audit.getAuditTargetLabel(
      {
        ...entry,
        business_details: { type: 'account', values: { nom: 'Admin TÉMOIN' } },
      },
      tFr,
    ),
    'Admin TÉMOIN <admin@example.org>',
  );
});

test('account transitions have factual titles without redundant fields', () => {
  const cases = [
    [
      'Institution Responsable granted by platform',
      'is_responsable',
      false,
      true,
      'Statut Responsable accordé par la plateforme',
    ],
    [
      'Institution Responsable revoked by platform',
      'is_responsable',
      true,
      false,
      'Statut Responsable retiré par la plateforme',
    ],
    [
      'Member access updated',
      'acces_actif',
      true,
      false,
      'Compte utilisateur désactivé',
    ],
    [
      'Member access updated',
      'acces_actif',
      false,
      true,
      'Compte utilisateur réactivé',
    ],
    [
      'Member access updated',
      'role',
      'viewer',
      'lab_technician',
      'Rôle utilisateur modifié en Technicien',
    ],
  ];
  for (const [description, key, before, after, title] of cases) {
    const entry = {
      action: 'update',
      description,
      business_details: {
        type: 'account',
        values: {
          nom: 'Lab TECHNICIAN',
          role: 'lab_technician',
          acces_actif: true,
          is_responsable: false,
        },
        changes: { [key]: { before, after } },
      },
    };
    assert.equal(audit.getAuditBusinessSummary(entry, tFr), title);
    assert.equal(
      audit.getAuditInlineBusinessItems(
        entry.business_details,
        tFr,
        description,
      ).length,
      0,
    );
    assert.equal(
      audit
        .getAuditBusinessSummary(entry, tEn)
        .includes('Member access updated'),
      false,
    );
  }
});

test('multi-field account changes remain compact and do not invent a role hierarchy', () => {
  const entry = {
    action: 'update',
    description: 'Member access updated',
    business_details: {
      type: 'account',
      values: {
        nom: 'Lab TECHNICIAN',
        role: 'lab_technician',
        acces_actif: false,
      },
      changes: {
        role: { before: 'viewer', after: 'lab_technician' },
        acces_actif: { before: true, after: false },
      },
    },
  };
  assert.equal(
    audit.getAuditBusinessSummary(entry, tFr),
    'Accès utilisateur modifié',
  );
  assert.deepEqual(
    Array.from(
      audit.getAuditInlineBusinessItems(
        entry.business_details,
        tFr,
        entry.description,
      ),
      ({ label, before, after, value }) => [label, before, after, value],
    ),
    [
      ['Rôle', 'Lecteur', 'Technicien', undefined],
      ['Compte', 'Oui', 'Non', undefined],
    ],
  );
  assert.equal(
    audit
      .getAuditInlineBusinessItems(
        entry.business_details,
        tFr,
        entry.description,
      )
      .some(({ label }) => label.includes('Avant:')),
    false,
  );
});

test('unknown Responsable provenance stays generic and shows the actual change', () => {
  const entry = {
    action: 'update',
    description: 'Member access updated',
    business_details: {
      type: 'account',
      changes: { is_responsable: { before: false, after: true } },
    },
  };
  assert.equal(
    audit.getAuditBusinessSummary(entry, tFr),
    'Accès utilisateur modifié',
  );
  assert.equal(
    audit.getAuditInlineBusinessItems(
      entry.business_details,
      tFr,
      entry.description,
    )[0].after,
    'Oui',
  );
});

test('correction retains scientific zero without duplicating action provenance', () => {
  const entry = {
    action: 'update',
    description: 'Biological measurement edited for 2026-09-15',
    business_details: {
      type: 'measurement',
      values: { polypes: 0, ephyrules: 0, salinite_psu: '33.00' },
    },
  };
  assert.equal(
    audit.getAuditBusinessSummary(entry, tFr),
    'Relevé biologique corrigé',
  );
  assert.deepEqual(
    Array.from(
      audit.getAuditInlineBusinessItems(entry.business_details, tFr),
      ({ value }) => value,
    ),
    ['0', '0', '33.00'],
  );
  const adminSource = readSource('../src/components/AdminAuditSection.tsx');
  const profileSource = readSource(
    '../src/components/ProfileActionsSection.tsx',
  );
  for (const source of [adminSource, profileSource]) {
    assert.doesNotMatch(
      source,
      /getAuditEditedMark|auditEditedMark|Corrigé le/,
    );
    assert.match(source, /<AuditInlineBusinessSummary/);
  }
});

test('movement summaries render the real transition inline without duplicate details', () => {
  const entry = {
    action: 'update',
    description: 'Box moved to legacy-description-zone',
    business_details: {
      type: 'box_movement',
      from_zone: 'Nursery A',
      to_zone: 'Cabinet B',
      moved_at: '2026-09-15',
      note: 'Routine move',
    },
  };

  assert.equal(
    audit.getAuditBusinessSummary(entry, tFr),
    'Boîte déplacée vers Cabinet B',
  );
  assert.equal(
    audit.getAuditBusinessSummary(entry, tEn),
    'Box moved to Cabinet B',
  );
  assert.equal(
    JSON.stringify(audit.getAuditBusinessDetailContent(entry.business_details)),
    JSON.stringify({ values: null, changes: null }),
  );
});

test('manual temperature details keep the business date and hide repeated changed values', () => {
  const temperature = audit.getAuditBusinessDetailContent({
    type: 'environment',
    values: { date: '2026-09-14', temperature_c: '12.5' },
  });
  assert.equal(
    JSON.stringify(temperature),
    JSON.stringify({
      values: { date: '2026-09-14', temperature_c: '12.5' },
      changes: null,
    }),
  );

  const account = audit.getAuditBusinessDetailContent({
    type: 'account',
    values: { role: 'viewer', acces_actif: true, is_responsable: false },
    changes: { acces_actif: { before: false, after: true } },
  });
  assert.equal(
    JSON.stringify(account),
    JSON.stringify({
      values: { role: 'viewer', is_responsable: false },
      changes: { acces_actif: { before: false, after: true } },
    }),
  );
  assert.equal(audit.getAuditMetadataKeyLabel('active', tFr), 'Actif');
});

test('safe alert, species, and strain targets remain in final summaries without opaque ids', () => {
  const cases = [
    [
      'Alert resolved: Température haute',
      'Alerte résolue : Température haute',
      'Alert resolved: Température haute',
    ],
    [
      'Species created: Aurelia aurita',
      'Espèce créée : Aurelia aurita',
      'Species created: Aurelia aurita',
    ],
    [
      'Species updated: Aurelia aurita',
      'Espèce modifiée : Aurelia aurita',
      'Species updated: Aurelia aurita',
    ],
    ['Strain created: 1-ATL', 'Souche créée : 1-ATL', 'Strain created: 1-ATL'],
    [
      'Strain updated: 1-ATL',
      'Souche modifiée : 1-ATL',
      'Strain updated: 1-ATL',
    ],
  ];
  for (const [description, frLabel, enLabel] of cases) {
    const entry = { action: 'update', description, object_id: '123' };
    assert.equal(audit.getAuditBusinessSummary(entry, tFr), frLabel);
    assert.equal(audit.getAuditBusinessSummary(entry, tEn), enLabel);
    assert.equal(
      audit.getAuditBusinessSummary(entry, tFr).includes('123'),
      false,
    );
  }
});

test('box status details hide transition history while preserving the stop reason note', () => {
  const details = {
    type: 'box_status',
    transition: { from: 'active', to: 'inactive' },
    stop_reason: 'Culture completed',
    stop_reason_missing_from_history: true,
    deactivated_on: '2026-09-15',
  };

  assert.equal(
    JSON.stringify(audit.getAuditBusinessDetailContent(details)),
    JSON.stringify({ values: null, changes: null }),
  );
  assert.equal(audit.getAuditBusinessNote(details), 'Culture completed');
  assert.equal(audit.hasAuditBusinessDetails(details), false);
});

test('loading another personal action page appends only unknown actions', () => {
  const current = [{ id: 3 }, { id: 2 }];
  const incoming = [{ id: 2 }, { id: 1 }];
  assert.equal(
    JSON.stringify(
      personalActions
        .mergePersonalActionPage(current, incoming)
        .map((entry) => entry.id),
    ),
    JSON.stringify([3, 2, 1]),
  );
  assert.equal(
    JSON.stringify(personalActions.mergePersonalActionPage([], [])),
    JSON.stringify([]),
  );
});

function loadedPersonalActionsState() {
  return personalActions.applyPersonalActionsOutcome(
    personalActions.EMPTY_PERSONAL_ACTIONS_STATE,
    {
      kind: 'initial-page',
      page: { results: [{ id: 3 }, { id: 2 }], has_more: true, next_offset: 2 },
    },
  );
}

test('a load-more failure keeps the displayed actions and the next offset', () => {
  const failed = personalActions.applyPersonalActionsOutcome(
    loadedPersonalActionsState(),
    {
      kind: 'load-more-error',
      message: 'Network error',
    },
  );

  assert.equal(
    JSON.stringify(failed.entries.map((entry) => entry.id)),
    JSON.stringify([3, 2]),
  );
  assert.equal(failed.hasMore, true);
  assert.equal(failed.nextOffset, 2);
  assert.equal(failed.loadMoreError, 'Network error');
  assert.equal(failed.error, null);
});

test('a retry after a load-more failure requests the same offset', () => {
  const loaded = loadedPersonalActionsState();
  const failed = personalActions.applyPersonalActionsOutcome(loaded, {
    kind: 'load-more-error',
    message: 'Network error',
  });

  // The retry reads nextOffset from the failed state, so it must be unchanged.
  assert.equal(failed.nextOffset, loaded.nextOffset);
  assert.equal(failed.nextOffset, 2);
});

test('a successful retry merges without duplicates and clears the pagination error', () => {
  const failed = personalActions.applyPersonalActionsOutcome(
    loadedPersonalActionsState(),
    {
      kind: 'load-more-error',
      message: 'Network error',
    },
  );
  const retried = personalActions.applyPersonalActionsOutcome(failed, {
    kind: 'load-more-page',
    page: {
      results: [{ id: 2 }, { id: 1 }],
      has_more: false,
      next_offset: null,
    },
  });

  assert.equal(
    JSON.stringify(retried.entries.map((entry) => entry.id)),
    JSON.stringify([3, 2, 1]),
  );
  assert.equal(retried.loadMoreError, null);
  assert.equal(retried.hasMore, false);
  assert.equal(retried.nextOffset, null);
});

test('an initial-load error stays distinct from a pagination error', () => {
  const initialFailure = personalActions.applyPersonalActionsOutcome(
    personalActions.EMPTY_PERSONAL_ACTIONS_STATE,
    { kind: 'initial-error', message: 'Initial failure' },
  );

  assert.equal(initialFailure.error, 'Initial failure');
  assert.equal(initialFailure.loadMoreError, null);
  assert.equal(JSON.stringify(initialFailure.entries), JSON.stringify([]));

  const paginationFailure = personalActions.applyPersonalActionsOutcome(
    loadedPersonalActionsState(),
    { kind: 'load-more-error', message: 'Pagination failure' },
  );

  assert.equal(paginationFailure.error, null);
  assert.equal(paginationFailure.loadMoreError, 'Pagination failure');
  assert.equal(paginationFailure.entries.length, 2);
});

test('a fresh initial page clears both error states', () => {
  const withErrors = personalActions.applyPersonalActionsOutcome(
    personalActions.applyPersonalActionsOutcome(loadedPersonalActionsState(), {
      kind: 'load-more-error',
      message: 'Pagination failure',
    }),
    { kind: 'initial-error', message: 'Initial failure' },
  );
  assert.equal(withErrors.error, 'Initial failure');
  assert.equal(withErrors.loadMoreError, 'Pagination failure');

  const reloaded = personalActions.applyPersonalActionsOutcome(withErrors, {
    kind: 'initial-page',
    page: { results: [{ id: 9 }], has_more: false, next_offset: null },
  });

  assert.equal(reloaded.error, null);
  assert.equal(reloaded.loadMoreError, null);
  assert.equal(
    JSON.stringify(reloaded.entries.map((entry) => entry.id)),
    JSON.stringify([9]),
  );
});

test('the empty personal actions state carries no error', () => {
  const empty = personalActions.EMPTY_PERSONAL_ACTIONS_STATE;
  assert.equal(empty.error, null);
  assert.equal(empty.loadMoreError, null);
  assert.equal(empty.hasMore, false);
  assert.equal(empty.nextOffset, null);
  assert.equal(JSON.stringify(empty.entries), JSON.stringify([]));
});

test('all eight audit families use the central FR/EN presentation registry', () => {
  const expected = [
    ['measurements', 'Mesures', 'Records and measurements'],
    ['transfers', 'Transferts', 'Transfers'],
    ['subcultures', 'Repiquages', 'Transplants'],
    ['boxes', 'Boîtes', 'Boxes'],
    ['exports', 'Exports', 'Exports'],
    ['environment', 'Emplacements & sondes', 'Locations & probes'],
    ['accounts', 'Utilisateurs & accès', 'Users & access'],
    ['references', 'Référentiels', 'References'],
  ];

  assert.equal(
    JSON.stringify(audit.AUDIT_FAMILIES),
    JSON.stringify(expected.map(([family]) => family)),
  );
  assert.equal(
    JSON.stringify(Object.keys(audit.AUDIT_FAMILY_PRESENTATION)),
    JSON.stringify(audit.AUDIT_FAMILIES),
  );
  for (const [family, frLabel, enLabel] of expected) {
    assert.equal(audit.getAuditFamilyLabel(family, tFr), frLabel);
    assert.equal(audit.getAuditFamilyLabel(family, tEn), enLabel);
    assert.equal(audit.AUDIT_FAMILY_PRESENTATION[family].icon, null);
  }
});

test('event family fallback uses the canonical plural taxonomy', () => {
  const cases = [
    [
      { family: 'measurements', action: 'custom', description: '' },
      'measurements',
    ],
    [{ action: 'transfer', object_type: 'box', description: '' }, 'transfers'],
    [
      { action: 'subculture', object_type: 'box', description: '' },
      'subcultures',
    ],
    [
      { action: 'export', object_type: 'measurements', description: '' },
      'exports',
    ],
    [{ action: 'update', object_type: 'account', description: '' }, 'accounts'],
    [
      { action: 'update', object_type: 'probe', description: '' },
      'environment',
    ],
    [
      { action: 'creation', object_type: 'organization', description: '' },
      'references',
    ],
    [
      {
        action: 'custom',
        object_type: 'mystery',
        description: 'Unknown action',
      },
      'boxes',
    ],
  ];

  for (const [entry, family] of cases)
    assert.equal(audit.getAuditEventFamily(entry), family);
});

test('field ordering prioritizes biological measurements without dropping unknown keys', () => {
  const ordered = audit.orderAuditFieldEntries([
    ['source', 'web_app'],
    ['notes', 'Long note'],
    ['salinite_psu', '35'],
    ['ephyrules', 0],
    ['polypes', 4],
    ['date', '2026-09-15'],
  ]);
  assert.equal(
    JSON.stringify(ordered.map(([key]) => key)),
    JSON.stringify([
      'polypes',
      'ephyrules',
      'salinite_psu',
      'date',
      'notes',
      'source',
    ]),
  );
});

test('structured changes support French and English shapes and missing sides', () => {
  assert.equal(
    JSON.stringify(audit.getAuditValueChange({ avant: 0, apres: 0 })),
    JSON.stringify({ before: 0, after: 0 }),
  );
  assert.equal(
    JSON.stringify(audit.getAuditValueChange({ before: 4, after: 0 })),
    JSON.stringify({ before: 4, after: 0 }),
  );
  assert.equal(audit.getAuditValueChange({ value: 4 }), null);
  assert.equal(
    audit.formatAuditChange({ before: null, after: 0 }, tEn),
    '- -> 0',
  );
  assert.equal(
    audit.formatAuditChange({ before: '', after: undefined }, tFr),
    '- -> -',
  );
});

test('business metadata formatting keeps scalars readable and hides unknown structures', () => {
  assert.equal(
    audit.formatAuditMetadataValue([0, 4, 'active'], tEn),
    '0, 4, Active',
  );
  assert.equal(
    audit.formatAuditMetadataValue({ before: 4, after: 0 }, tEn),
    '4 -> 0',
  );
  assert.equal(
    audit.formatAuditMetadataValue(
      { transition: { from: 'active', to: 'inactive' } },
      tEn,
    ),
    'Information unavailable',
  );
  assert.equal(
    audit.formatAuditMetadataValue('internal_0123456789abcdef', tEn),
    '-',
  );
});

test('linked action popover displays the authorized actor supplied by the payload', () => {
  const source = readSource('../src/components/AuditLinkedActionsPopover.tsx');
  const popoverCss = readSource('../src/styles/components/popovers.css');
  assert.match(
    source,
    /formatReadableUserIdentity\(linkedEntry\.user_identity\) \|\|\s*t\('historicalUser'\)/,
  );
  assert.match(source, /auditLinkedActionAuthor/);
  assert.equal(tFr('auditLinkedActionAuthor'), 'par {name}');
  assert.equal(tEn('auditLinkedActionAuthor'), 'by {name}');
  // The author is secondary metadata, never louder than the action summary.
  assert.match(
    popoverCss,
    /\.audit-linked-action-author \{[^}]*color: var\(--color-muted\);[^}]*\}/s,
  );
  assert.match(
    resolveTypography(popoverCss),
    /\.audit-linked-action-author \{[^}]*font-size: 0?\.7rem;[^}]*\}/s,
  );
});

test('demo measurement actions are translated without mutating existing audit rows', () => {
  const source = readSource(
    '../../backend/apps/cultures/management/commands/seed_demo_data.py',
  );
  assert.match(source, /AuditLog\.objects\.get_or_create/);
  assert.doesNotMatch(source, /AuditLog\.objects\.update_or_create/);
  assert.match(source, /"description": "Biological measurement recorded"/);
  assert.doesNotMatch(
    source,
    /"description": "Demo biological measurement entry\."/,
  );
  assert.equal(
    audit.getAuditDescriptionLabel(
      { action: 'entry', description: 'Demo biological measurement entry.' },
      tFr,
    ),
    'Relevé biologique enregistré',
  );
});

test('new timeline labels exist in both languages', () => {
  const expected = {
    auditPrevious: ['Avant', 'Previous'],
    auditNew: ['Après', 'New'],
    auditValueUnavailable: [
      'Information non disponible',
      'Information unavailable',
    ],
  };
  for (const [key, [frLabel, enLabel]] of Object.entries(expected)) {
    assert.equal(tFr(key), frLabel);
    assert.equal(tEn(key), enLabel);
  }
});

test('day grouping uses the caller-selected timestamp', () => {
  const entries = [
    {
      id: 1,
      created_at: '2026-09-14T23:30:00Z',
      effective_at: '2026-09-15T10:00:00Z',
    },
    {
      id: 2,
      created_at: '2026-09-15T11:00:00Z',
      effective_at: '2026-09-15T11:00:00Z',
    },
  ];
  const profileGroups = audit.groupAuditEntriesByDay(
    entries,
    (entry) => entry.created_at,
  );
  const adminGroups = audit.groupAuditEntriesByDay(
    entries,
    (entry) => entry.effective_at,
  );
  assert.equal(profileGroups.flatMap((group) => group.entries).length, 2);
  assert.equal(adminGroups.flatMap((group) => group.entries).length, 2);
  assert.equal(adminGroups[0].entries[0].id, 1);
  assert.equal(adminGroups[0].entries[0].effective_at, '2026-09-15T10:00:00Z');
});

test('administration family and date reloads invalidate pagination state', () => {
  const sectionSource = readSource('../src/components/AdminAuditSection.tsx');
  const invalidationSource = sectionSource.slice(
    sectionSource.indexOf('function invalidateAuditRequests'),
    sectionSource.indexOf('useEffect(() =>'),
  );

  assert.match(invalidationSource, /requestGeneration\.current \+= 1/);
  assert.match(invalidationSource, /setIsLoadingMore\(false\)/);
  assert.match(
    sectionSource,
    /setState\(createAdminAuditState\(activeOrganizationId\)\)/,
  );
  assert.match(sectionSource, /offset: 0/);
  // One declaration plus the family and date filter call sites.
  assert.equal(
    (sectionSource.match(/invalidateAuditRequests\(\)/g) ?? []).length,
    3,
  );
  assert.match(
    sectionSource,
    /\[activeOrganizationId, dateFilter, familyFilter\]/,
  );
  assert.match(
    sectionSource,
    /if \(!isActive \|\| requestGeneration\.current !== generation\) return;/,
  );
  assert.match(
    sectionSource,
    /if \(requestGeneration\.current !== generation\) return;/,
  );
});

test('administration pagination failure preserves entries, filters, total, and retry offset', () => {
  const loaded = adminAudit.applyAdminAuditOutcome(
    adminAudit.createAdminAuditState(7),
    {
      kind: 'initial-page',
      organizationId: 7,
      page: {
        results: [{ id: 3 }, { id: 2 }],
        has_more: true,
        next_offset: 40,
        total_count: 47,
      },
    },
  );
  const failed = adminAudit.applyAdminAuditOutcome(loaded, {
    kind: 'load-more-error',
    organizationId: 7,
    message: 'Network error',
  });
  assert.equal(
    JSON.stringify(failed.entries.map((entry) => entry.id)),
    JSON.stringify([3, 2]),
  );
  assert.equal(failed.nextOffset, 40);
  assert.equal(failed.totalCount, 47);
  assert.equal(failed.loadMoreError, 'Network error');
  assert.equal(
    adminAudit.buildAdminAuditQuery({
      family: 'measurements',
      date: '2026-09-15',
      includeOptions: false,
      limit: 40,
      offset: failed.nextOffset,
    }),
    'limit=40&offset=40&family=measurements&date=2026-09-15',
  );
});

test('administration retry merges safely while preserving the filtered total', () => {
  const loaded = adminAudit.applyAdminAuditOutcome(
    adminAudit.createAdminAuditState(7),
    {
      kind: 'initial-page',
      organizationId: 7,
      page: {
        results: [{ id: 3 }, { id: 2 }],
        has_more: true,
        next_offset: 40,
        total_count: 47,
      },
    },
  );
  const failed = adminAudit.applyAdminAuditOutcome(loaded, {
    kind: 'load-more-error',
    organizationId: 7,
    message: 'Network error',
  });
  const retried = adminAudit.applyAdminAuditOutcome(failed, {
    kind: 'load-more-page',
    organizationId: 7,
    page: {
      results: [{ id: 2 }, { id: 1 }],
      has_more: false,
      next_offset: null,
    },
  });
  assert.equal(
    JSON.stringify(retried.entries.map((entry) => entry.id)),
    JSON.stringify([3, 2, 1]),
  );
  assert.equal(retried.loadMoreError, null);
  assert.equal(retried.nextOffset, null);
  assert.equal(retried.totalCount, 47);
});

test('administration queries preserve family, date, pagination, and empty-filter semantics', () => {
  assert.equal(
    adminAudit.buildAdminAuditQuery({
      family: 'transfers',
      date: '2026-09-15',
      includeOptions: true,
      includeTotal: true,
      limit: 40,
      offset: 80,
    }),
    'limit=40&offset=80&include_options=1&include_total=1&family=transfers&date=2026-09-15',
  );
  assert.equal(
    adminAudit.buildAdminAuditQuery({
      family: '',
      date: '',
      includeOptions: true,
      limit: 40,
      offset: 0,
    }),
    'limit=40&offset=0&include_options=1',
  );

  const sectionSource = readSource('../src/components/AdminAuditSection.tsx');
  assert.match(sectionSource, /family: familyFilter,/);
  assert.match(sectionSource, /date: dateFilter,/);
  assert.match(sectionSource, /includeOptions: true,\s*includeTotal: true,/);
  assert.match(sectionSource, /includeOptions: false,\s*includeTotal: false,/);
  assert.match(sectionSource, /offset: requestedOffset,/);
});

test('administration count uses the exact filtered backend total', () => {
  const unfiltered = adminAudit.applyAdminAuditOutcome(
    adminAudit.createAdminAuditState(7),
    {
      kind: 'initial-page',
      organizationId: 7,
      page: {
        results: [{ id: 3 }, { id: 2 }],
        has_more: true,
        next_offset: 40,
        total_count: 10,
      },
    },
  );
  const measurements = adminAudit.applyAdminAuditOutcome(
    adminAudit.createAdminAuditState(7),
    {
      kind: 'initial-page',
      organizationId: 7,
      page: {
        results: [{ id: 3 }],
        has_more: false,
        next_offset: null,
        total_count: 6,
      },
    },
  );
  const unavailable = adminAudit.applyAdminAuditOutcome(
    adminAudit.createAdminAuditState(7),
    {
      kind: 'initial-page',
      organizationId: 7,
      page: { results: [{ id: 3 }], has_more: true, next_offset: 40 },
    },
  );

  assert.equal(unfiltered.totalCount, 10);
  assert.equal(measurements.totalCount, 6);
  assert.equal(unavailable.totalCount, null);
});

test('normalized business detail forms are rendered without raw metadata fallback', () => {
  const cases = [
    [
      {
        type: 'measurement',
        values: { polypes: 0 },
        changes: { ephyrules: { before: 2, after: 0 } },
      },
      { values: null, changes: null },
    ],
    [
      { type: 'box', values: { notes: 'Stable' } },
      { values: null, changes: null },
    ],
    [
      {
        type: 'environment',
        changes: { temperature_c: { before: 12, after: 0 } },
      },
      { values: null, changes: { temperature_c: { before: 12, after: 0 } } },
    ],
    [
      { type: 'account', values: { role: 'viewer' } },
      { values: { role: 'viewer' }, changes: null },
    ],
    [
      { type: 'reference', values: { nom: 'Aurelia' } },
      { values: { nom: 'Aurelia' }, changes: null },
    ],
    [
      {
        type: 'transfer_out',
        destination_organization: 'Ocean Lab',
        date: '2026-09-15',
        polyp_count: 0,
        note: '',
      },
      { values: null, changes: null },
    ],
    [
      {
        type: 'transfer_import',
        source_global_code: 'ATL-AAU-1.001',
        source_organization: 'Aquarium',
      },
      { values: null, changes: null },
    ],
    [
      {
        type: 'box_movement',
        from_zone: 'A',
        to_zone: 'B',
        moved_at: '2026-09-15',
        note: 'Routine',
      },
      { values: null, changes: null },
    ],
    [
      {
        type: 'box_status',
        transition: { from: 'active', to: 'inactive' },
        stop_reason: 'End',
        stop_reason_missing_from_history: true,
        deactivated_on: '2026-09-15',
      },
      { values: null, changes: null },
    ],
    [
      {
        type: 'box_inventory_initialization',
        box_count: 0,
        target_status: 'active',
      },
      { values: { box_count: 0, statut: 'active' }, changes: null },
    ],
    [
      {
        type: 'export',
        box_count: 0,
        measurement_count: 0,
        week_count: 0,
        filters: { include_other_zones: false },
      },
      {
        values: {
          box_count: 0,
          measurement_count: 0,
          week_count: 0,
          include_other_zones: false,
        },
        changes: null,
      },
    ],
  ];

  for (const [details, expected] of cases) {
    assert.equal(
      JSON.stringify(audit.getAuditBusinessDetailContent(details)),
      JSON.stringify(expected),
    );
  }
  for (const details of [
    null,
    undefined,
    { type: 'subculture' },
    { type: 'unknown' },
    { type: 'future' },
  ]) {
    assert.equal(
      JSON.stringify(audit.getAuditBusinessDetailContent(details)),
      JSON.stringify({ values: null, changes: null }),
    );
  }
});

test('organization switches clear administration rows and ignore late responses', () => {
  const organizationOne = adminAudit.applyAdminAuditOutcome(
    adminAudit.createAdminAuditState(1),
    {
      kind: 'initial-page',
      organizationId: 1,
      page: { results: [{ id: 10 }], has_more: false, next_offset: null },
    },
  );
  assert.equal(organizationOne.entries.length, 1);

  const organizationTwo = adminAudit.createAdminAuditState(2);
  assert.equal(organizationTwo.entries.length, 0);
  const afterLateResponse = adminAudit.applyAdminAuditOutcome(organizationTwo, {
    kind: 'initial-page',
    organizationId: 1,
    page: { results: [{ id: 11 }], has_more: false, next_offset: null },
  });
  assert.equal(afterLateResponse, organizationTwo);
  assert.equal(afterLateResponse.organizationId, 2);
  assert.equal(afterLateResponse.entries.length, 0);
});

test('family options render eight choices in laboratory-first presentation order', () => {
  const sectionSource = readSource('../src/components/AdminAuditSection.tsx');
  const orderSource = sectionSource.slice(
    sectionSource.indexOf('const ADMIN_AUDIT_FAMILY_ORDER'),
    sectionSource.indexOf('export default function AdminAuditSection'),
  );
  const expectedOrder = [
    'measurements',
    'boxes',
    'subcultures',
    'transfers',
    'environment',
    'exports',
    'accounts',
  ];

  // The references family keeps its backend key and its audit rows, but it has
  // no filter pill until the product decision is taken again.

  assert.match(sectionSource, /family_options\?: AdminAuditFamilyOption\[\]/);
  assert.match(
    sectionSource,
    /setFamilyOptions\(response\.family_options \?\? \[\]\)/,
  );
  assert.match(
    sectionSource,
    /const counts = new Map\(\s*familyOptions\?\.map/,
  );
  assert.match(sectionSource, /const allCount = familyOptions\?\.reduce/);
  assert.equal(
    JSON.stringify(
      [...orderSource.matchAll(/'([^']+)'/g)].map((match) => match[1]),
    ),
    JSON.stringify(expectedOrder),
  );
  assert.match(sectionSource, /onSelect=\{\(\) => selectFamily\(''\)\}/);
  assert.match(
    sectionSource,
    /\{ADMIN_AUDIT_FAMILY_ORDER\.map\(\(family\) => \(/,
  );
  assert.match(sectionSource, /count=\{counts\.get\(family\)\}/);
  assert.match(sectionSource, /label=\{getAuditFamilyLabel\(family, t\)\}/);
  assert.match(sectionSource, /aria-pressed=\{isSelected\}/);
});

test('administration audit places the date filter after the family filters', () => {
  const sectionSource = readSource('../src/components/AdminAuditSection.tsx');
  const administrationCss = readSource(
    '../src/styles/pages/administration.css',
  );

  const filterBarStart = sectionSource.indexOf(
    '<div className="admin-audit-filter-bar">',
  );
  const filterBarEnd = sectionSource.indexOf(
    '<div className="admin-audit-page-body">',
    filterBarStart,
  );
  const filterBarSource = sectionSource.slice(filterBarStart, filterBarEnd);
  const familyFiltersStart = sectionSource.search(
    /<div\s+className="admin-audit-family-filters"/,
  );
  const dateFilterStart = sectionSource.indexOf(
    '<label className="admin-audit-date-filter">',
  );

  assert.doesNotMatch(
    sectionSource,
    /admin-audit-result-count|adminAuditCount|admin-audit-filter-meta/,
  );
  assert.ok(filterBarStart >= 0 && filterBarEnd > filterBarStart);
  assert.equal(
    familyFiltersStart > filterBarStart && familyFiltersStart < filterBarEnd,
    true,
  );
  assert.equal(
    dateFilterStart > familyFiltersStart && dateFilterStart < filterBarEnd,
    true,
  );
  assert.match(
    sectionSource,
    /<span className="sr-only">\{t\('adminAuditFilterDate'\)\}<\/span>/,
  );
  assert.doesNotMatch(
    filterBarSource,
    /state\.totalCount|state\.entries\.length/,
  );
  assert.match(
    administrationCss,
    /\.admin-audit-date-filter input \{[^}]*min-height: 36px;/s,
  );
  assert.doesNotMatch(administrationCss, /\.admin-audit-filter-meta/);
  assert.doesNotMatch(administrationCss, /\.admin-audit-result-count/);
  assert.match(sectionSource, /onSelect=\{\(\) => selectFamily\(''\)\}/);
  assert.match(sectionSource, /setDateFilter\(event\.target\.value\)/);
  for (const source of [
    sectionSource,
    administrationCss,
    ...[fr, en].map((catalog) => Object.keys(catalog).join('\n')),
  ]) {
    assert.equal(source.includes('adminAuditText'), false);
    assert.equal(source.includes('adminAuditClearFilters'), false);
    assert.equal(source.includes('admin-audit-clear'), false);
    assert.equal(source.includes('admin-audit-controls'), false);
  }
});

test('family filters expose an accessible group and selected state', () => {
  const sectionSource = readSource('../src/components/AdminAuditSection.tsx');
  assert.match(
    sectionSource,
    /role="group"\s+aria-label=\{t\('adminAuditFilterFamily'\)\}/,
  );
  assert.match(sectionSource, /aria-pressed=\{isSelected\}/);
});

test('history headings omit filler text and action counts while using the application body font', () => {
  const adminSource = readSource('../src/components/AdminAuditSection.tsx');
  const profileSource = readSource(
    '../src/components/ProfileActionsSection.tsx',
  );
  const profileCss = readSource('../src/styles/pages/profile.css');
  const timelineCss = readSource('../src/styles/components/audit-timeline.css');

  assert.doesNotMatch(adminSource, /adminAuditCount|admin-audit-result-count/);
  assert.doesNotMatch(
    profileSource,
    /profileActionsText|profileActionsCount|profile-actions-count/,
  );
  assert.match(
    profileCss,
    /\.profile-actions-stream \{[^}]*font-family: var\(--font-body\);/s,
  );
  assert.match(
    timelineCss,
    /\.audit-day-heading \{[^}]*font-family: var\(--font-body\);/s,
  );
  for (const catalog of [fr, en]) {
    assert.doesNotMatch(
      Object.keys(catalog).join('\n'),
      /adminAuditCount|profileActionsText|profileActionsCount/,
    );
  }
});

test('journal authors keep semantic emphasis and shared box links keep their identity styling', () => {
  const timelineCss = readSource('../src/styles/components/audit-timeline.css');
  const sectionSource = readSource('../src/components/AdminAuditSection.tsx');
  const [auditBoxLinkStart, auditBoxLinkEnd] = [
    ...timelineCss.matchAll(/:is\(\s*\.profile-action-summary/g),
  ].map((match) => match.index);
  const auditBoxLinkCss = timelineCss.slice(auditBoxLinkStart, auditBoxLinkEnd);

  // The author is a real emphasis element, like the member name column.
  assert.match(
    sectionSource,
    /<strong className="admin-audit-author" title=\{author\}>/,
  );

  // The pinned Profile frame has no action rows.
  assert.match(auditBoxLinkCss, /color: var\(--color-primary-hover\);/);
  assert.match(auditBoxLinkCss, /font-style: italic;/);
  assert.match(resolveTypography(auditBoxLinkCss), /font-weight: 800;/);
  assert.match(auditBoxLinkCss, /text-decoration-line: none;/);
});

test('profile action titles and shared inline values reuse the Polypbase display typography', () => {
  const profileCss = readSource('../src/styles/pages/profile.css');
  const timelineCss = readSource('../src/styles/components/audit-timeline.css');
  const timelineSource = readSource('../src/components/AuditTimeline.tsx');

  assert.match(
    profileCss,
    /\.profile-action-summary \{[^}]*font-family: var\(--font-display\);/s,
  );
  assert.match(
    timelineCss,
    /\.audit-inline-business-summary \{[^}]*font-family: var\(--font-display\);[^}]*font-variant-numeric: tabular-nums;/s,
  );

  // Quiet labels, readable values: the Inventory count pattern.
  assert.match(
    timelineCss,
    /\.audit-inline-label \{\s*color: var\(--color-muted\);\s*\}/,
  );
  assert.match(
    resolveTypography(timelineCss),
    /\.audit-inline-value \{\s*color: var\(--color-ink\);\s*font-weight: 600;\s*\}/,
  );
  assert.match(timelineSource, /className="audit-inline-label"/);
  assert.match(timelineSource, /className="audit-inline-value"/);

  // The box code keeps its own identity treatment and is never wrapped in the
  // inline value styling.
  assert.doesNotMatch(
    timelineSource,
    /audit-inline-value[^>]*box-tracking-preview/,
  );
});

test('administration rows use distinct hour, author, action, and controls columns', () => {
  const sectionSource = readSource('../src/components/AdminAuditSection.tsx');
  const cssSource = readSource('../src/styles/pages/administration.css');
  const rowStart = sectionSource.indexOf('<div className="admin-audit-row">');
  const rowEnd = sectionSource.indexOf('{hasDetails && isExpanded', rowStart);
  const rowSource = sectionSource.slice(rowStart, rowEnd);

  const timeStart = rowSource.indexOf('<time className="admin-audit-time"');
  const authorStart = rowSource.indexOf(
    '<strong className="admin-audit-author" title={author}>',
  );
  const actionStart = rowSource.indexOf('<div className="admin-audit-main">');
  const controlsStart = rowSource.indexOf(
    '<div className="admin-audit-row-actions">',
  );
  assert.equal(timeStart >= 0, true);
  assert.equal(authorStart > timeStart, true);
  assert.equal(actionStart > authorStart, true);
  assert.equal(controlsStart > actionStart, true);
  assert.doesNotMatch(rowSource, /admin-audit-anchor/);
  assert.match(
    cssSource,
    /\.admin-audit-author \{[^}]*overflow: hidden;[^}]*text-overflow: ellipsis;[^}]*white-space: nowrap;/s,
  );
  assert.match(
    cssSource,
    /\.admin-audit-row \{[^}]*grid-template-columns: 56px minmax\(120px, 160px\) minmax\(0, 1fr\) auto;/s,
  );
});

test('administration audit is extracted and remounts for each organization', () => {
  const adminViewSource = readSource('../src/components/AdminView.tsx');
  const sectionSource = readSource('../src/components/AdminAuditSection.tsx');

  assert.match(
    adminViewSource,
    /import AdminAuditSection from '\.\/AdminAuditSection';/,
  );
  assert.equal(
    adminViewSource.includes('function AdminAuditLogSection'),
    false,
  );
  assert.equal(adminViewSource.includes('function AdminAuditRow'), false);
  assert.match(
    adminViewSource,
    /<AdminAuditSection\s+activeOrganizationId=\{activeOrganizationId\}\s+key=\{activeOrganizationId\}/,
  );
  assert.match(
    sectionSource,
    /setState\(createAdminAuditState\(activeOrganizationId\)\)/,
  );
  assert.match(sectionSource, /requestGeneration\.current = generation/);
  assert.match(sectionSource, /setIsLoadingMore\(false\)/);
});

test('timeline changes expose accessible before and after labels', () => {
  const timelineSource = readSource('../src/components/AuditTimeline.tsx');

  assert.match(
    timelineSource,
    /<span className="sr-only">\{t\('auditPrevious'\)\}: <\/span>/,
  );
  assert.match(
    timelineSource,
    /<span className="sr-only">\{t\('auditNew'\)\}: <\/span>/,
  );
  assert.match(
    timelineSource,
    /className="audit-change-arrow" aria-hidden="true"/,
  );
  assert.doesNotMatch(
    timelineSource,
    /aria-controls=\{controls\}|aria-expanded=\{isExpanded\}/,
  );
});

test('Profile and Admin use typed box references with a plain safe fallback', () => {
  const profileSource = readSource(
    '../src/components/ProfileActionsSection.tsx',
  );
  const adminSource = readSource('../src/components/AdminAuditSection.tsx');

  for (const [source, label] of [
    [profileSource, /\{targetLabel\}/],
    [adminSource, /\{targetLabel\}/],
  ]) {
    assert.match(source, /entry\.box_reference \? \(/);
    assert.match(source, /boxId=\{entry\.box_reference\.id\}/);
    assert.match(source, /code=\{entry\.box_reference\.global_code\}/);
    assert.match(
      source,
      /speciesName=\{entry\.box_reference\.species_scientific_name\}/,
    );
    assert.match(source, label);
    // A target line only exists for the typed box reference or a safe label.
    assert.doesNotMatch(source, /\|\| '-'\}<\/span>\}/);
    assert.equal(/metadata(?:\?\.|\.)box_id/.test(source), false);

    assert.doesNotMatch(
      source,
      /<AuditDisclosureButton\b|<AuditBusinessDetail\b|isExpanded|expandedEntryId/,
    );
  }
});

test('Profile and Admin share inline summaries without duplicating resolved box targets', () => {
  const timelineSource = readSource('../src/components/AuditTimeline.tsx');
  const profileSource = readSource(
    '../src/components/ProfileActionsSection.tsx',
  );
  const adminSource = readSource('../src/components/AdminAuditSection.tsx');

  assert.match(timelineSource, /export function AuditPrimarySummary/);
  assert.match(timelineSource, /getAuditBoxSummaryParts\(entry, t\)/);
  assert.match(timelineSource, /<BoxTrackingPreview/);
  assert.match(timelineSource, /\?\.box_reference/);
  assert.match(timelineSource, /if \(hidePrimaryResource\) return null;/);
  assert.match(timelineSource, /export function AuditInlineBusinessSummary/);
  for (const source of [profileSource, adminSource]) {
    assert.match(source, /<AuditPrimarySummary/);
    assert.match(
      source,
      /<AuditInlineBusinessSummary\s+entry=\{entry\}\s+description=\{entry\.description\}\s+details=\{entry\.business_details\}/,
    );
    assert.match(
      source,
      /hasInlineBoxSummary \|\|\s*hasSubcultureSummary \? null/,
    );
    assert.match(
      source,
      /hidePrimaryResource=\{hasInlineBoxSummary \|\| hasSubcultureSummary\}/,
    );
    // Masking the parent is conditional on the rich child+parent summary.
    assert.match(
      source,
      /const hasSubcultureSummary = hasAuditSubcultureSummary\(\s*entry\.business_details,?\s*\);/,
    );
  }
});

test('normalized details do not duplicate measurement values already inline', () => {
  assert.equal(
    audit.hasAuditBusinessDetails({
      type: 'measurement',
      changes: { polypes: { before: 0, after: 5 } },
    }),
    false,
  );
  assert.equal(
    audit.hasAuditBusinessDetails({
      type: 'measurement',
      values: { date: '2026-09-15', polypes: 0 },
    }),
    false,
  );
  assert.equal(
    audit.hasAuditBusinessDetails({
      type: 'box_movement',
      from_zone: 'A',
      to_zone: 'B',
    }),
    false,
  );
  assert.equal(
    audit.hasAuditBusinessDetails({
      type: 'box_status',
      transition: { from: 'active', to: 'inactive' },
      stop_reason: 'End',
    }),
    false,
  );
  assert.equal(
    audit.hasAuditBusinessDetails({
      type: 'transfer_import',
      source_organization: 'Ocean Lab',
    }),
    false,
  );
  assert.equal(
    audit.hasAuditBusinessDetails({
      type: 'transfer_out',
      destination_organization: 'Ocean Lab',
      date: '2026-09-15',
    }),
    false,
  );
  assert.equal(
    audit.hasAuditBusinessDetails({
      type: 'box',
      values: { date: '2026-09-15' },
    }),
    false,
  );
  assert.equal(
    audit.hasAuditBusinessDetails({
      type: 'account',
      changes: { role: { before: 'viewer', after: 'admin' } },
    }),
    true,
  );
});

test('row context keeps only useful subculture and transfer relations', () => {
  const timelineSource = readSource('../src/components/AuditTimeline.tsx');

  assert.match(timelineSource, /if \(context\.subculture\)/);
  assert.match(timelineSource, /if \(context\.transfer\)/);
  assert.equal(timelineSource.includes('context.movement'), false);
  assert.equal(timelineSource.includes('context.measurement'), false);
  assert.equal(
    timelineSource.includes('auditRelationMeasurementCorrection'),
    false,
  );
  assert.equal(
    timelineSource
      .slice(timelineSource.indexOf('export function AuditContextSummary'))
      .includes('description'),
    false,
  );
  assert.equal(timelineSource.includes('deactivated'), false);
  assert.equal(timelineSource.includes('reactivated'), false);
});

for (const [language, catalog] of [
  ['fr', fr],
  ['en', en],
]) {
  test(`${language.toUpperCase()} quantitative subculture shows before/after, allocated total and final codes with zeros`, () => {
    const t = translator({
      ...catalog,
      subcultureAllocatedPolyps:
        language === 'fr' ? 'Polypes alloués' : 'Allocated polyps',
    });
    const details = {
      type: 'subculture',
      parent_global_code: 'SF.001',
      child_global_codes: ['OLD.002', 'OLD.003'],
      parent_polyp_count_before: 100,
      allocated_polyp_count: 100,
      parent_polyp_count_after: 0,
      allocations: [
        {
          child_box_id: 981723,
          child_global_code: 'SF.003',
          allocated_polyps: 100,
          position: 2,
        },
        {
          child_box_id: 981724,
          child_global_code: 'SF.002',
          allocated_polyps: 0,
          position: 1,
        },
      ],
      subculture_event_id: 981725,
    };
    const entry = {
      action: 'subculture',
      description: 'Subculture created from SF.001',
      business_details: details,
    };
    const summary = audit.getAuditBusinessSummary(entry, t);
    assert.match(summary, /SF\.002 \(0 /);
    assert.match(summary, /SF\.003 \(100 /);
    assert.doesNotMatch(summary, /OLD\.|98172/);
    const items = audit.getAuditInlineBusinessItems(details, t);
    assert.equal(items.length, 2);
    assert.equal(items[0].before, '100');
    assert.equal(items[0].after, '0');
    assert.equal(items[0].isDelta, false);
    assert.equal(items[1].label, t('subcultureAllocatedPolyps'));
    assert.equal(items[1].value, '100');
    const markup = renderBusinessRow(entry, t);
    assert.match(markup, /audit-child-allocation/);
    assert.match(markup, /\(0 /);
    assert.match(markup, /audit-change-arrow/);
    assert.doesNotMatch(
      markup,
      /OLD\.|98172|child_box_id|subculture_event_id|undefined|null|audit-inline-value-new/,
    );
  });
}

for (const [language, catalog] of [
  ['fr', fr],
  ['en', en],
]) {
  test(`${language}: partial audit shows known children and unknown allocation without a parent result`, () => {
    const t = translator(catalog);
    const details = {
      type: 'subculture',
      parent_global_code: 'SF.001',
      parent_polyp_count_before: 100,
      allocated_polyp_count: null,
      parent_polyp_count_after: null,
      allocations: [
        { child_global_code: 'SF.002', allocated_polyps: 30, position: 0 },
        { child_global_code: 'SF.003', allocated_polyps: 0, position: 1 },
        { child_global_code: 'SF.004', allocated_polyps: null, position: 2 },
      ],
    };
    const summary = audit.getAuditBusinessSummary(
      { description: '', business_details: details },
      t,
    );
    assert.ok(summary.includes(`SF.002 (30 ${catalog.polyps})`));
    assert.ok(summary.includes(`SF.003 (0 ${catalog.polyps})`));
    assert.ok(summary.includes(`SF.004 (${catalog.subcultureUnknown})`));
    assert.equal(audit.getAuditInlineBusinessItems(details, t).length, 0);
    assert.equal(summary.includes('null'), false);
  });
}

test('quantitative audit preserves allocated zero and never turns absent balance fields into zero', () => {
  const details = {
    type: 'subculture',
    parent_polyp_count_before: 0,
    parent_polyp_count_after: 0,
    allocated_polyp_count: 0,
  };
  const items = audit.getAuditInlineBusinessItems(details, tFr);
  assert.equal(items[0].before, '0');
  assert.equal(items[0].after, '0');
  assert.equal(items[1].value, '0');
  assert.equal(
    audit.getAuditInlineBusinessItems(
      {
        type: 'subculture',
        parent_polyp_count_before: null,
        parent_polyp_count_after: null,
        allocated_polyp_count: null,
      },
      tFr,
    ).length,
    0,
  );
  assert.equal(
    audit.getAuditInlineBusinessItems({ type: 'subculture' }, tFr).length,
    0,
  );
  assert.equal(
    audit.getAuditSubcultureAllocations({
      type: 'subculture',
      allocations: [
        { child_global_code: '', child_box_id: 99, allocated_polyps: 0 },
      ],
    }).length,
    0,
  );
  assert.equal(
    audit.getAuditSubcultureAllocations({
      type: 'subculture',
      allocations: [{ child_global_code: 'SF.002', allocated_polyps: null }],
    })[0].count,
    null,
  );
});

test('subculture allocation summaries degrade safely before the new translation is integrated', () => {
  const details = { type: 'subculture', allocated_polyp_count: 0 };
  for (const translator of [tFr, tEn]) {
    const fallback = (key) =>
      key === 'subcultureAllocatedPolyps' ? key : translator(key);
    const item = audit.getAuditInlineBusinessItems(details, fallback)[0];
    assert.equal(item.label, translator('polyps'));
    assert.equal(item.value, '0');
    assert.notEqual(item.label, 'subcultureAllocatedPolyps');
    const translated = audit.getAuditInlineBusinessItems(
      details,
      translator,
    )[0];
    assert.equal(translated.label, translator('subcultureAllocatedPolyps'));
    assert.equal(translated.value, '0');
  }
});

test('inline facts use normalized business data and never expose raw metadata', () => {
  const sources = [
    readSource('../src/components/ProfileActionsSection.tsx'),
    readSource('../src/components/AdminAuditSection.tsx'),
    readSource('../src/components/AuditTimeline.tsx'),
    readSource('../src/components/AuditLinkedActionsPopover.tsx'),
    readSource('../src/utils/adminAudit.ts'),
    readSource('../src/utils/personalActions.ts'),
  ];
  const presentationSource = readSource('../src/utils/auditPresentation.ts');

  for (const source of sources) {
    assert.equal(source.includes('entry.metadata'), false);
    assert.equal(source.includes('details.technical'), false);
    assert.equal(source.includes('AuditTechnicalDetails'), false);
    assert.equal(/metadata(?:\?\.|\.)box_id/.test(source), false);
  }
  for (const source of sources.slice(0, 2)) {
    assert.match(
      source,
      /<AuditInlineBusinessSummary\s+entry=\{entry\}\s+description=\{entry\.description\}\s+details=\{entry\.business_details\}/,
    );
    assert.doesNotMatch(
      source,
      /<AuditDisclosureButton\b|<AuditBusinessDetail\b|aria-expanded|isExpanded/,
    );
  }
  assert.doesNotMatch(
    sources[2],
    /<AuditDisclosureButton\b|<AuditBusinessDetail\b|chevron-down/,
  );
  assert.doesNotMatch(presentationSource, /entry\.metadata\?\.valeurs/);
});

test('audit measurement actions reuse RowActionMenu and remain capability-driven', () => {
  const adminSource = readSource('../src/components/AdminAuditSection.tsx');
  const actionsSource = readSource(
    '../src/components/AuditLinkedActionsPopover.tsx',
  );
  const rowMenuSource = readSource('../src/components/RowActionMenu.tsx');

  assert.match(adminSource, /<AuditLinkedActionsPopover/);
  assert.match(actionsSource, /<RowActionMenu/);
  assert.match(actionsSource, /if \(entry\.editable_measurement\)/);
  assert.match(
    actionsSource,
    /onEditMeasurement\(entry\.editable_measurement\)/,
  );
  assert.match(actionsSource, /if \(entry\.related_action_count > 0\)/);
  assert.match(actionsSource, /action: 'view-linked-actions'/);
  assert.match(actionsSource, /if \(!actions\.length\) return null/);
  assert.match(actionsSource, /triggerRef=\{linkedAnchorRef\}/);
  assert.match(rowMenuSource, /close\(true\);\s*onAction\(item\.action\)/);
  assert.equal(actionsSource.includes('auditOpenBox'), false);
  assert.equal(actionsSource.includes('Voir la boîte'), false);
  assert.equal(adminSource.includes('admin-audit-correct-button'), false);
  assert.equal(adminSource.includes('onDelete'), false);
  assert.equal(adminSource.includes('apiDelete'), false);
});

test('linked measurement popup is lazy, anchored, retryable, and chronological', () => {
  const source = readSource('../src/components/AuditLinkedActionsPopover.tsx');
  const hookSource = readSource('../src/hooks/useAnchoredPopover.ts');

  assert.match(
    source,
    /useAnchoredPopover<HTMLButtonElement>\(isLinkedOpen, closeLinked, 'end'\)/,
  );
  assert.match(source, /role="dialog"/);
  assert.match(
    source,
    /apiGet<LinkedAuditResponse>\(\s*`\/api\/accounts\/audit-log\/\$\{entryId\}\/linked\/`/,
  );
  assert.match(
    source,
    /if \(!controller\.signal\.aborted\) setEntries\(response\.results\)/,
  );
  assert.match(source, /setRetry\(\(current\) => current \+ 1\)/);
  assert.match(source, /<time dateTime=\{linkedEntry\.effective_at\}>/);
  assert.match(
    source,
    /<AuditInlineBusinessSummary\s+entry=\{linkedEntry\}\s+description=\{linkedEntry\.description\}\s+details=\{linkedEntry\.business_details\}/,
  );
  assert.match(
    source,
    /<AuditBusinessNote details=\{linkedEntry\.business_details\}/,
  );
  assert.match(
    source,
    /linkedAnchorRef\.current\?\.focus\(\{ preventScroll: true \}\)/,
  );
  assert.match(hookSource, /event\.key !== 'Escape'/);
  assert.match(
    hookSource,
    /document\.dispatchEvent\(new CustomEvent\(OPEN_EVENT/,
  );
});

test('audit presentation avoids technical UI, rigid rails, and final family icons', () => {
  const profileSource = readSource(
    '../src/components/ProfileActionsSection.tsx',
  );
  const adminSource = readSource('../src/components/AdminAuditSection.tsx');
  const timelineSource = readSource('../src/components/AuditTimeline.tsx');
  const linkedSource = readSource(
    '../src/components/AuditLinkedActionsPopover.tsx',
  );
  const presentationSource = readSource('../src/utils/auditPresentation.ts');
  const adminCss = readSource('../src/styles/pages/administration.css');
  const timelineCss = readSource('../src/styles/components/audit-timeline.css');
  const middleDot = String.fromCodePoint(0xb7);

  for (const source of [
    profileSource,
    adminSource,
    timelineSource,
    linkedSource,
    presentationSource,
    ...[fr, en].map((catalog) => Object.entries(catalog).flat().join('\n')),
  ]) {
    assert.equal(source.includes(middleDot), false);
    assert.equal(source.includes('auditDetailTechnical'), false);
  }
  assert.equal(adminSource.includes('PolypbaseIcon'), false);
  assert.equal(adminSource.includes('FAMILY_ICONS'), false);
  assert.equal(adminCss.includes('.admin-audit-grid'), false);
  assert.equal(adminCss.includes('.admin-audit-rail'), false);
  assert.equal(adminCss.includes('.admin-audit-table'), false);
  assert.equal(adminCss.includes('.admin-audit-timeline'), false);
  assert.doesNotMatch(
    timelineCss,
    /\.audit-detail-region|\.audit-disclosure-button/,
  );
  for (const family of audit.AUDIT_FAMILIES) {
    assert.equal(audit.AUDIT_FAMILY_PRESENTATION[family].icon, null);
  }
});
