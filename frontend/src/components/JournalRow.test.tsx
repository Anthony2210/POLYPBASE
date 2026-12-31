import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';
import { createTranslator, getLanguageLocale, type Language } from '../i18n';
import type { JournalEntry } from '../utils/auditJournal';
import JournalRow from './JournalRow';

afterEach(cleanup);

const tFr = createTranslator('fr');

function correction(overrides: Partial<JournalEntry> = {}): JournalEntry {
  return {
    created_at: '2026-12-14T10:15:00+00:00',
    person: { name: 'Demo Member' },
    action_code: 'biological_measurement_corrected',
    group: 'measurements',
    sentence_key: 'auditActionBiologicalMeasurementCorrectedText',
    facts: { boxCode: 'DEMO-AAA-1.001' },
    details: {
      date: '2026-12-10',
      polypes: 140,
      ephyrules: 3,
      salinite_psu: '32.00',
    },
    box: {
      code: 'DEMO-AAA-1.001',
      href: '/boxes/DEMO-AAA-1.001',
      formerly: null,
      species: null,
    },
    location: null,
    comparison: null,
    proof_link: null,
    ...overrides,
  };
}

function renderRow(
  entry: JournalEntry,
  {
    language = 'fr',
    search = '',
    box = false,
  }: { language?: Language; search?: string; box?: boolean } = {},
) {
  const t = createTranslator(language);
  const { container } = render(
    // biome-ignore lint/a11y/noRedundantRoles: matches JournalDayStream.
    <ul role="list">
      <JournalRow
        entry={entry}
        hideBox={box}
        locale={getLanguageLocale(language)}
        search={search}
        showComparisonDetails={box}
        t={t}
        timeZone="Europe/Paris"
        variant={box ? 'box' : 'journal'}
      />
    </ul>,
  );
  const lines = Array.from(
    container.querySelectorAll(
      '.admin-audit-main > p:not(.admin-audit-summary)',
    ),
  ).map((line) => line.textContent ?? '');
  return { container, lines, t };
}

function noteButton() {
  return screen.getByRole('button', { name: /^(Observation|Note) : / });
}

describe('JournalRow corrected records', () => {
  it('shows only that the observation changed when it changed alone', () => {
    const { lines } = renderRow(
      correction({
        details: {
          ...correction().details,
          note: { before: 'Colonie claire', after: 'Colonie dense' },
        },
      }),
    );
    expect(lines).toEqual(['Observation modifiée']);
    const button = noteButton();
    expect(button.className).toMatch(/noteChanged/);
    expect(button.className).not.toMatch(/noteMatch/);
    expect(button.getAttribute('aria-label')).toMatch(/\. Texte modifié$/);
  });

  it('counts an added or a removed observation as a change', () => {
    for (const note of [
      { before: null, after: 'Ajoutée' },
      { before: 'Retirée', after: '' },
    ]) {
      const { lines } = renderRow(
        correction({ details: { ...correction().details, note } }),
      );
      expect(lines).toEqual(['Observation modifiée']);
      expect(noteButton().className).toMatch(/noteChanged/);
      cleanup();
    }
  });

  it('lists the changed counts, then the changed observation', () => {
    const { lines } = renderRow(
      correction({
        details: {
          ...correction().details,
          polypes: { before: 140, after: 148 },
          note: { before: 'Colonie claire', after: 'Colonie dense' },
        },
      }),
    );
    expect(lines).toEqual([
      'Polypes Avant: 140→Après: 148/Observation modifiée',
    ]);
  });

  it('shows only the changed counts and keeps 0 distinct from empty', () => {
    const { lines } = renderRow(
      correction({
        details: {
          ...correction().details,
          polypes: { before: 3, after: 0 },
          ephyrules: { before: 0, after: null },
          note: 'Colonie dense',
        },
      }),
    );
    expect(lines).toEqual([
      'Polypes Avant: 3→Après: 0/Éphyrules Avant: 0→Après: Non précisé',
    ]);
    // An unchanged observation keeps the neutral icon and name.
    const button = noteButton();
    expect(button.className).not.toMatch(/noteChanged/);
    expect(button.getAttribute('aria-label')).not.toMatch(/modifié/);
  });

  it('keeps the count of an estimate that changed alone', () => {
    const estimated = tFr('auditEstimateSuffix');
    const { lines } = renderRow(
      correction({
        details: {
          ...correction().details,
          polypes: { before: 8, after: 8 },
          polypes_estime: { before: false, after: true },
        },
      }),
    );
    expect(lines).toEqual([`Polypes Avant: 8→Après: 8 ${estimated}`]);
  });

  it('keeps the count of an estimate change when its count has no pair', () => {
    const { lines } = renderRow(
      correction({
        details: {
          ...correction().details,
          polypes: 8,
          polypes_estime: { before: true, after: false },
        },
      }),
    );
    expect(lines).toEqual(['Polypes 8']);
  });

  it('keeps every value of an older correction without a known change', () => {
    const { lines } = renderRow(correction());
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain('Polypes 140');
    expect(lines[0]).toContain('Éphyrules 3');
    expect(lines[0]).toContain('32,00');
    expect(lines[0]).not.toContain('modifiée');
  });

  it('keeps every value of entered, initial, CSV, and reassigned records', () => {
    for (const action_code of [
      'biological_measurement_recorded',
      'initial_biological_measurement_recorded',
      'csv_biological_measurement_recorded',
      'historical_record_reassigned',
    ]) {
      const { lines } = renderRow(
        correction({
          action_code,
          details: {
            ...correction().details,
            polypes: { before: 140, after: 148 },
          },
        }),
      );
      expect(lines[0]).toContain('Éphyrules 3');
      expect(lines[0]).toContain('Polypes Avant: 140→Après: 148');
      cleanup();
    }
  });

  it('keeps the search match visible on a changed observation', () => {
    renderRow(
      correction({
        details: {
          ...correction().details,
          note: { before: 'Colonie claire', after: 'Colonie dense' },
        },
      }),
      { search: 'dense' },
    );
    const button = noteButton();
    expect(button.className).toMatch(/noteChanged/);
    expect(button.className).toMatch(/noteMatch/);
    expect(button.getAttribute('aria-label')).toMatch(
      /\. Texte modifié, correspond à la recherche$/,
    );
  });

  it('says the observation changed in English and Japanese', () => {
    const entry = correction({
      details: {
        ...correction().details,
        polypes: { before: 140, after: 148 },
        note: { before: 'A', after: 'B' },
      },
    });
    const en = renderRow(entry, { language: 'en' });
    expect(en.lines).toEqual([
      'Polyps Previous: 140→New: 148/Observation changed',
    ]);
    expect(
      screen.getByRole('button', { name: /\. Text changed$/ }).className,
    ).toMatch(/noteChanged/);
    cleanup();
    const ja = renderRow(entry, { language: 'ja', search: 'b' });
    expect(ja.lines[0]).toMatch(/\/観察記録を変更$/);
    expect(ja.lines[0]).not.toContain(ja.t('auditMetaEphyrae'));
    expect(
      screen.getByRole('button', { name: /。本文を変更。検索語を含みます$/ }),
    ).toBeTruthy();
  });
});

describe('JournalRow notes of boxes and movements', () => {
  it('says that a box note changed after the other changes', () => {
    const { lines } = renderRow(
      correction({
        action_code: 'box_details_updated',
        group: 'boxes',
        sentence_key: 'auditActionBoxDetailsUpdatedText',
        details: {
          volume_litres: { before: '0.50', after: '0.00' },
          note: { before: null, after: 'Nouvelle note' },
        },
      }),
    );
    expect(lines).toEqual([
      'Volume (L) Avant: 0,50 L→Après: 0,00 L/Note modifiée',
    ]);
    expect(
      screen.getByRole('button', { name: /^Note : .*\. Texte modifié$/ })
        .className,
    ).toMatch(/noteChanged/);
  });

  it('shows only the changed movement note from the box Journal comparison', () => {
    const { lines } = renderRow(
      correction({
        action_code: 'box_movement_corrected',
        group: 'boxes',
        sentence_key: 'auditActionBoxMovementCorrectedText',
        details: {},
        comparison: {
          available: true,
          before: {
            date_deplacement: '2026-12-01',
            nouvelle_zone: 'Étagère Nord',
            note: 'Déplacement initial',
          },
          after: {
            date_deplacement: '2026-12-01',
            nouvelle_zone: 'Étagère Nord',
            note: 'Déplacement corrigé',
          },
        },
      }),
      { box: true },
    );
    expect(lines).toEqual(['Note modifiée']);
    expect(noteButton().className).toMatch(/noteChanged/);
  });

  it('keeps unchanged comparison values of a movement correction without a known change', () => {
    const { lines } = renderRow(
      correction({
        action_code: 'box_movement_corrected',
        group: 'boxes',
        sentence_key: 'auditActionBoxMovementCorrectedText',
        details: {},
        comparison: {
          available: true,
          before: { nouvelle_zone: 'Étagère Nord' },
          after: { nouvelle_zone: 'Étagère Nord' },
        },
      }),
      { box: true },
    );
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain('Étagère Nord');
  });

  it('applies the box Journal comparison to corrected records', () => {
    const { lines } = renderRow(
      correction({
        details: { polypes: { before: 140, after: 148 } },
        comparison: {
          available: true,
          before: { polypes: 140, ephyrules: 3 },
          after: { polypes: 148, ephyrules: 3 },
        },
      }),
      { box: true },
    );
    expect(lines).toEqual(['Polypes Avant: 140→Après: 148']);
  });
});

describe('JournalRow removed movements', () => {
  const removed = (reason: string) =>
    correction({
      action_code: 'box_movement_removed',
      group: 'boxes',
      sentence_key: 'auditActionBoxMovementRemovedText',
      details: {},
      movement_removed: {
        origin: 'Armoire Sud',
        destination: 'Étagère Nord',
        moved_date: '2026-12-29',
        reason,
      },
    });

  it('formats the date and keeps a reason', () => {
    const { lines } = renderRow(removed('Saisie en double'));
    expect(lines).toEqual([
      'Armoire Sud → Étagère Nord, le 29 déc. 2026 / Motif : Saisie en double',
    ]);
  });

  it('leaves out an empty reason in every language', () => {
    expect(renderRow(removed('')).lines).toEqual([
      'Armoire Sud → Étagère Nord, le 29 déc. 2026',
    ]);
    cleanup();
    expect(renderRow(removed('  '), { language: 'en' }).lines).toEqual([
      'Armoire Sud → Étagère Nord, on 29 Dec 2026',
    ]);
    cleanup();
    expect(renderRow(removed(''), { language: 'ja' }).lines).toEqual([
      'Armoire Sud → Étagère Nord、2026/12/29',
    ]);
  });

  it('keeps a reason that is 0', () => {
    expect(renderRow(removed('0')).lines[0]).toMatch(/Motif : 0$/);
  });
});
