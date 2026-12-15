import { describe, expect, it } from 'vitest';

import { createTranslator } from '../i18n';
import { getJournalFieldLabel } from './auditJournal';

import {
  buildThresholdDraft,
  getDecimalSeparator,
  getThresholdApiErrors,
  parseThresholdDraft,
} from './temperatureThresholds';

function parse(watch: string, out: string) {
  return parseThresholdDraft({
    temperature_watch_threshold_c: watch,
    temperature_out_threshold_c: out,
  });
}

describe('parseThresholdDraft', () => {
  it('accepts one decimal place, a comma, and trailing zeros', () => {
    expect(parse('0,5', '1.50')).toEqual({
      ok: true,
      values: {
        temperature_watch_threshold_c: '0.5',
        temperature_out_threshold_c: '1.5',
      },
    });
    expect(parse(' 2 ', '99.9')).toEqual({
      ok: true,
      values: {
        temperature_watch_threshold_c: '2.0',
        temperature_out_threshold_c: '99.9',
      },
    });
  });

  it('reports the same field codes as the server', () => {
    const cases: Array<[string, string, object]> = [
      [
        '',
        ' ',
        {
          temperature_watch_threshold_c: 'required',
          temperature_out_threshold_c: 'required',
        },
      ],
      [
        'abc',
        '1..5',
        {
          temperature_watch_threshold_c: 'invalid',
          temperature_out_threshold_c: 'invalid',
        },
      ],
      [
        '0',
        '-1',
        {
          temperature_watch_threshold_c: 'not_positive',
          temperature_out_threshold_c: 'not_positive',
        },
      ],
      [
        '0.0',
        '-0',
        {
          temperature_watch_threshold_c: 'not_positive',
          temperature_out_threshold_c: 'not_positive',
        },
      ],
      [
        '0.55',
        '1.25',
        {
          temperature_watch_threshold_c: 'too_precise',
          temperature_out_threshold_c: 'too_precise',
        },
      ],
      ['0.5', '100', { temperature_out_threshold_c: 'too_large' }],
      ['0.5', '99.95', { temperature_out_threshold_c: 'too_large' }],
      ['1.5', '1.5', { temperature_out_threshold_c: 'not_above_watch' }],
      ['2', '1.5', { temperature_out_threshold_c: 'not_above_watch' }],
    ];
    for (const [watch, out, errors] of cases) {
      expect(parse(watch, out), `${watch} / ${out}`).toEqual({
        ok: false,
        errors,
      });
    }
  });

  it('compares in tenths so 0.3 is not above 0.1 + 0.2 by rounding', () => {
    expect(parse('0.3', '0.3')).toEqual({
      ok: false,
      errors: { temperature_out_threshold_c: 'not_above_watch' },
    });
    expect(parse('0.1', '0.2').ok).toBe(true);
  });
});

describe('server contract helpers', () => {
  it('shows stored values without their storage format', () => {
    expect(
      buildThresholdDraft(
        {
          temperature_watch_threshold_c: '0.5',
          temperature_out_threshold_c: '2.0',
        },
        'en-GB',
      ),
    ).toEqual({
      temperature_watch_threshold_c: '0.5',
      temperature_out_threshold_c: '2',
    });
  });

  it('shows the decimal separator of the interface language', () => {
    const stored = {
      temperature_watch_threshold_c: '0.5',
      temperature_out_threshold_c: '1.5',
    };
    expect(buildThresholdDraft(stored, 'fr-FR')).toEqual({
      temperature_watch_threshold_c: '0,5',
      temperature_out_threshold_c: '1,5',
    });
    expect(buildThresholdDraft(stored, 'en-GB')).toEqual(stored);
    expect(buildThresholdDraft(stored, 'ja-JP')).toEqual(stored);
    expect(getDecimalSeparator('fr-FR')).toBe(',');
    // The French draft round-trips to the API format, and a dot still works.
    expect(parseThresholdDraft(buildThresholdDraft(stored, 'fr-FR'))).toEqual({
      ok: true,
      values: {
        temperature_watch_threshold_c: '0.5',
        temperature_out_threshold_c: '1.5',
      },
    });
    expect(parse('0.5', '1,5').ok).toBe(true);
  });

  it('reads only known field codes from a validation response', () => {
    expect(
      getThresholdApiErrors({
        code: 'invalid_temperature_thresholds',
        errors: {
          temperature_out_threshold_c: 'not_above_watch',
          other: 'invalid',
          temperature_watch_threshold_c: 'unknown',
        },
      }),
    ).toEqual({ temperature_out_threshold_c: 'not_above_watch' });
    expect(getThresholdApiErrors({ detail: 'Bad request' })).toBeNull();
    expect(getThresholdApiErrors(null)).toBeNull();
  });
});

describe('History journal', () => {
  it('labels both threshold changes with the level each one closes', () => {
    const t = createTranslator('fr');
    expect(getJournalFieldLabel('temperature_watch_threshold_c', t)).toBe(
      'Normal jusqu’à (°C)',
    );
    expect(getJournalFieldLabel('temperature_out_threshold_c', t)).toBe(
      'À surveiller jusqu’à (°C)',
    );
  });
});
