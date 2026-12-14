import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { checkGlossary, compileGlossary } from './check-i18n-glossary.mjs';
import { sha256 } from './i18n-sections.mjs';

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
    ['boxInventoryStatusPending', 'À vérifier', 'Needs review', '要確認'],
    ['destination', 'Structure destinataire', 'Destination institution'],
    ['subcultureHelp', 'En repiquant', 'By transplanting'],
    ['placeholder', 'Institution {organization}', 'Institution {organization}'],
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
