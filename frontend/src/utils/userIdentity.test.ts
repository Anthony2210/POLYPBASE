import { describe, expect, it } from 'vitest';

import { getUserInitials } from './userIdentity';

const identity = (first_name: string, last_name: string, email = '') => ({
  first_name,
  last_name,
  email,
});

describe('getUserInitials', () => {
  it('takes the first letter of the first and last names', () => {
    expect(getUserInitials(identity('camille', 'durand'))).toBe('CD');
  });

  it('keeps accents, including decomposed ones', () => {
    expect(getUserInitials(identity('élodie', 'Œuvray'))).toBe('ÉŒ');
    expect(getUserInitials(identity('e\u0301mile', 'Zola'))).toBe('ÉZ');
  });

  it('uses only the first letter of compound and particle names', () => {
    expect(getUserInitials(identity('Jean-Pierre', 'de la Fontaine'))).toBe(
      'JD',
    );
    expect(getUserInitials(identity('  Anne Marie ', " d'Arc"))).toBe('AD');
  });

  it('handles Japanese names without case changes', () => {
    expect(getUserInitials(identity('花子', '山田'))).toBe('花山');
  });

  it('skips leading punctuation and keeps one glyph per name', () => {
    expect(getUserInitials(identity('(Léa)', '’Ndiaye'))).toBe('LN');
    expect(getUserInitials(identity('ßeta', 'Kim'))).toBe('ßK');
  });

  it('accepts a single name', () => {
    expect(getUserInitials(identity('', 'Martin'))).toBe('M');
    expect(getUserInitials(identity('Noa', '  '))).toBe('N');
  });

  it('falls back to the e-mail identifier, then to nothing', () => {
    expect(getUserInitials(identity('', '', 'lab.user@example.test'))).toBe(
      'L',
    );
    expect(getUserInitials(identity(' ', '', '  '))).toBe('');
    expect(getUserInitials(identity('1', '2', '3@example.test'))).toBe('');
    expect(getUserInitials(null)).toBe('');
  });
});
