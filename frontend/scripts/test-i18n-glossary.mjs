import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import {
  checkGlossary,
  compileGlossary,
  validateGlossaryEvidence,
} from './check-i18n-glossary.mjs';
import { readSections, sha256 } from './i18n-sections.mjs';

const read = (file) =>
  JSON.parse(
    readFileSync(new URL(`../src/i18n/${file}.json`, import.meta.url), 'utf8'),
  );
const data = read('glossary');
const exceptions = read('glossary-exceptions');
const glossary = compileGlossary(data, exceptions);
const inventory = (...rows) =>
  new Map(
    rows.map(([key, fr, en, ja]) => [key, { key, values: { fr, en, ja } }]),
  );
const check = (current, previous = inventory()) =>
  checkGlossary(previous, current, glossary);
const ids = (issues) => [...new Set(issues.map(({ id }) => id))];

for (const [label, rows, expected] of [
  [
    'new biological labels',
    [['biologicalLabel', 'Relevés', 'Readings', '測定値']],
    ['biological-record'],
  ],
  [
    'new environmental labels',
    [
      [
        'salinityLabel',
        'Mesure de salinité',
        'Salinity record',
        '塩分の測定記録',
      ],
    ],
    ['physical-measurement'],
  ],
  [
    'temperature target',
    [['temperatureLabel', 'Consigne', 'Settings']],
    ['temperature-target'],
  ],
  [
    'destination institution',
    [['destinationLabel', 'Structure destinataire', 'Recipient institution']],
    ['destination-institution'],
  ],
  [
    'deactivation',
    [['actionLabel', 'Désactiver', 'Disabling']],
    ['deactivate'],
  ],
  [
    'movement and transfer',
    [
      ['transferLabel', 'Transfert', 'Transfer', '移動'],
      ['moveLabel', 'Déplacement', 'Move', '移管'],
    ],
    ['transfer', 'move'],
  ],
  [
    'distinct origin meanings',
    [
      ['movementOrigin', 'Origine', 'Origin', '由来'],
      ['speciesStrainOrigin', 'Origine', 'Origin', '移動元'],
    ],
    ['movement-origin', 'strain-origin'],
  ],
  [
    'box status outside its context',
    [['temperatureReview', 'À vérifier', 'Needs review']],
    ['box-needs-review'],
  ],
  [
    'institution aliases',
    [['anotherKey', 'Institution', 'ORGANISATION']],
    ['institution'],
  ],
  [
    'transplant noun',
    [['subcultureEvent', 'Repiquage', 'Transplanting']],
    ['transplant'],
  ],
]) {
  test(`blocks forbidden variants: ${label}`, () => {
    const { errors, legacy } = check(inventory(...rows));
    assert.deepEqual(ids(errors), expected);
    assert.deepEqual(legacy, []);
    assert.ok(errors.every((issue) => issue.allowed));
  });
}

test('allows separate meanings, full word boundaries and exact mixed phrases', () => {
  const current = inventory(
    [
      'bio',
      'Relevé biologique',
      'Record with a temperature measurement',
      '測定記録と水温の測定値',
    ],
    ['zoneSalinityCreateAction', 'Mesurer la salinité', 'Record a measurement'],
    ['settings', 'Paramètres', 'Settings'],
    [
      'temperatureTargetHelp',
      'Consigne et paramètres',
      'Target and application settings',
    ],
    ['recorded', 'Mesure de température', 'Measurement recorded'],
    ['movementOrigin', 'Origine', 'Origin', '移動元'],
    ['speciesStrainOrigin', 'Origine', 'Origin', '由来'],
    ['boxInventoryStatusPending', 'À vérifier', 'Needs review', '確認待ち'],
    ['destination', 'Structure destinataire', 'Destination institution'],
    ['subcultureHelp', 'En repiquant', 'By transplanting'],
    ['placeholder', 'Structure {organization}', 'Institution {organization}'],
  );
  assert.deepEqual(check(current).errors, []);
  const mixed = inventory([
    'mixed',
    'Relevé biologique',
    'Temperature measurement with a biological reading',
  ]);
  assert.deepEqual(
    check(mixed).errors.map(({ form }) => form),
    ['reading'],
  );
});

test('accepts institutional terms in singular and plural and warns on legacy aliases', () => {
  const allowed = inventory(
    ['workspace', 'Structure de travail', 'Working institution', '機関'],
    [
      'destinationSingular',
      'Structure destinataire',
      'Destination institution',
      '移管先の機関',
    ],
    [
      'destinationPlural',
      'Structures destinataires',
      'Destination institutions',
      '移管先の機関',
    ],
    ['partners', 'Structures partenaires', 'Partner institutions'],
  );
  assert.deepEqual(check(allowed).errors, []);
  const wrong = inventory(
    ['workspace', 'Institution de travail', 'Working structure'],
    ['partners', 'Institutions partenaires', 'Partner structures', '組織'],
    [
      'destinationPlural',
      'Structures destinataires',
      'Receiving institutions',
      '移動先の機関',
    ],
    [
      'destinationSingular',
      'Institution destinataire',
      'Destination institution',
    ],
  );
  const result = check(wrong, wrong);
  assert.deepEqual(result.errors, []);
  assert.equal(result.legacy.length, 9);
  assert.ok(
    result.legacy.some(
      ({ id, allowed }) =>
        id === 'destination-institution' && allowed === '移管先の機関',
    ),
  );
  assert.equal(
    data.entries.some(({ id }) => id === 'membership'),
    false,
  );
  assert.equal(
    data.entries.find(({ id }) => id === 'destination-institution').review.ja
      .status,
    'ai',
  );
});

test('matches broader French cues at new keys while respecting physical contexts', () => {
  const changed = inventory(
    [
      'arbitraryA',
      'Télécharger les relevés récents',
      'Download recent readings',
      '最近の測定値',
    ],
    ['arbitraryB', 'Choisir la structure', 'Choose the institution', '組織'],
    ['arbitraryC', 'Contenu des armoires', 'Cabinet contents'],
    ['arbitraryD', 'Accès en lecture seule', 'Viewer access', '閲覧者'],
    ['arbitraryE', 'Repiquages', 'Transplanting'],
    ['arbitraryF', 'Choisir un repiquage', 'Choose a subculture'],
    [
      'arbitraryG',
      'Relevés de température et relevé biologique',
      'Temperature reading and biological measurement',
    ],
  );
  const errors = check(changed).errors;
  assert.deepEqual(
    [...new Set(errors.map(({ entry }) => entry.key))],
    [...changed.keys()],
  );
  assert.deepEqual(
    errors
      .filter(
        ({ entry, id }) =>
          entry.key === 'arbitraryG' && id === 'biological-record',
      )
      .map(({ form }) => form),
    ['measurement'],
  );
  const physical = inventory(
    [
      'temp',
      'Dernier relevé de température',
      'Latest temperature reading',
      '測定値',
    ],
    ['salt', 'Relevés de salinité', 'Salinity measurements', '測定値'],
  );
  assert.equal(
    check(physical).errors.some(({ id }) => id === 'biological-record'),
    false,
  );
});

test('does not flag the verb record in physical-measurement copy', () => {
  const verbs = inventory(
    [
      'probeReadingsTitle',
      'Cette sonde mesure toutes les dix minutes',
      'This probe records every 10 minutes',
    ],
    [
      'zoneSalinityCreateAction',
      'Saisir la mesure de salinité',
      'Please record the value',
    ],
    [
      'newTempAction',
      'Mesure de température à saisir',
      'Record the temperature',
    ],
  );
  assert.deepEqual(check(verbs).errors, []);
  const nouns = inventory(
    ['probeReadingsTitle', 'Mesure', 'Record'],
    ['newTempLabel', 'Dernière mesure de température', 'Latest record'],
    ['newProbeLabel', 'Mesures des sondes', 'Probe records'],
  );
  assert.deepEqual(ids(check(nouns).errors), ['physical-measurement']);
  assert.equal(
    new Set(check(nouns).errors.map(({ entry }) => entry.key)).size,
    3,
  );
});

test('keeps retired variants forbidden', () => {
  const current = inventory(
    ['historicalTemperaturePeriod', 'Période disponible'],
    ['django:gettext:Provenance non établie', undefined, 'Origin unknown'],
    ['boxInventoryStatusPending', 'À vérifier', 'To be checked'],
  );
  assert.deepEqual(
    check(current).errors.map(({ form }) => form),
    ['Période disponible', 'Origin unknown', 'To be checked'],
  );
});

test('strips named printf formats without masking neighboring prose', () => {
  const placeholders = inventory([
    'format',
    'Structure',
    'Institution %(structure).1f, %(organization)02d, %(aquarium)+08.2f',
  ]);
  assert.deepEqual(check(placeholders).errors, []);
  const invalid = inventory([
    'format',
    'Structure',
    'Organization %(organization)02d',
  ]);
  assert.equal(check(invalid).errors.length, 1);
});

test('requires exact exceptions for ordinary English senses and Japanese compounds', () => {
  const current = inventory(
    ['exhibits', 'Expositions', 'The organization of the aquarium exhibits'],
    ['transferNavigation', 'Transfert', 'Transfer', '画面移動'],
  );
  const findings = check(current).errors;
  assert.deepEqual(
    findings.map(({ form }) => form),
    ['organization', 'aquarium', '移動'],
  );
  const exact = findings.map(({ entry, language, id, form }) => ({
    key: entry.key,
    language,
    term: id,
    form,
    text_sha256: sha256(entry.values[language]),
    reason:
      'Describes exhibit layout or screen navigation, not a glossary concept.',
  }));
  assert.deepEqual(
    checkGlossary(
      inventory(),
      current,
      compileGlossary(data, [...exceptions, ...exact]),
    ).errors,
    [],
  );
});

test('checks evidence against current translations in the cited language', () => {
  const catalog = readSections().entries;
  assert.doesNotThrow(() => validateGlossaryEvidence(data.entries, catalog));
  const org = data.entries.find(({ id }) => id === 'institution');
  const evidence = org.review.en.evidence;
  const original = catalog.get(evidence);
  assert.throws(
    () => validateGlossaryEvidence([org], new Map()),
    /must cite a current validated catalog value/,
  );
  for (const replacement of [
    {
      ...original,
      statuses: {
        ...original.statuses,
        en: { ...original.statuses.en, status: 'ai' },
      },
    },
    { ...original, values: { ...original.values, en: 'Unrelated' } },
  ]) {
    assert.throws(
      () => validateGlossaryEvidence([org], new Map([[evidence, replacement]])),
      /institution\.en:.*must cite a current validated catalog value/,
    );
  }
});

test('does not exempt changed wording, other keys or other variants', () => {
  const exact = ['auditValuePendingReview', 'À vérifier', 'Needs review'];
  assert.deepEqual(check(inventory(exact)).errors, []);
  assert.equal(
    check(inventory([exact[0], exact[1], 'Needs review now'])).errors.length,
    1,
  );
  assert.equal(
    check(inventory(['otherKey', exact[1], exact[2]])).errors.length,
    2,
  );
});

test('keeps contextual wording exceptions exact to their keys and values', () => {
  const rows = [
    [
      'weeklyMeasurementReadOnly',
      'Ce relevé est disponible en lecture seule.',
      'This record is read-only.',
    ],
    [
      'speciesDetailActionsUnavailable',
      'Ces actions nécessitent une fiche d’espèce dans cette structure. Cette référence historique est disponible en lecture seule.',
      'These actions require a species record in this institution. This historical reference is available as read-only.',
    ],
    [
      'shareErrorDelivery',
      'L’envoi des invitations est désactivé côté serveur. Contactez un administrateur avant de créer ou régénérer une invitation.',
      'Invitation delivery is disabled on the server. Contact an administrator before creating or regenerating an invitation.',
    ],
  ];
  const original = inventory(...rows);
  assert.deepEqual(check(original, original).legacy, []);
  const changedRows = rows.map((row) =>
    row[0] === 'weeklyMeasurementReadOnly'
      ? [row[0], row[1], 'This record remains read-only.', row[3]]
      : row,
  );
  const changed = inventory(...changedRows);
  assert.deepEqual(ids(check(changed, original).errors), ['read-only-role']);
});

test('only blocks a changed offending value or a newly incompatible context', () => {
  const previous = inventory(
    ['bio', 'Relevé', 'Reading', '測定記録'],
    ['another', 'Paramètres', 'Settings'],
  );
  const current = inventory(
    ['bio', 'Relevé', 'Reading', '測定記録です'],
    ['another', 'Consigne', 'Settings'],
  );
  const { legacy, errors } = check(current, previous);
  assert.deepEqual(ids(legacy), ['biological-record']);
  assert.deepEqual(ids(errors), ['temperature-target']);
  assert.deepEqual(check(previous, previous).errors, []);
});

test('suggests recurring unlisted label words without failing the check', () => {
  const before = inventory(
    ['noun', 'Chambre', 'Chamber'],
    ['heading', 'Chambre active', 'Active chamber'],
  );
  const now = new Map([
    ...before,
    ...inventory(
      ['newLabel', 'Chambre vide', 'Empty chamber'],
      ['unrelated', 'Texte unique', 'One-off text'],
    ),
  ]);
  const result = check(now, before);
  assert.deepEqual(result.errors, []);
  assert.deepEqual(
    result.unlisted.map(({ entry, language, word, count }) => [
      entry.key,
      language,
      word,
      count,
    ]),
    [
      ['newLabel', 'fr', 'chambre', 3],
      ['newLabel', 'en', 'chamber', 3],
    ],
  );
  assert.deepEqual(check(now, now).unlisted, []);
});

test('rejects invalid hashes, undeclared variants and empty contexts', () => {
  const stale = structuredClone(data);
  stale.entries[0].review.en.text_sha256 = sha256('outdated');
  assert.throws(
    () => compileGlossary(stale, exceptions),
    /stale glossary review hash/,
  );
  assert.throws(
    () => compileGlossary(data, [{ ...exceptions[0], form: 'arbitrary' }]),
    /invalid or duplicate exception/,
  );
  const invalid = structuredClone(data);
  invalid.entries.find(({ forbidden }) => forbidden.length).forbidden[0].when =
    {};
  assert.throws(
    () => compileGlossary(invalid, exceptions),
    /invalid rule context/,
  );
});
