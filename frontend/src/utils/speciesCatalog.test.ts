import { describe, expect, it } from 'vitest';

import { memberSpeciesPath } from './memberSpecies';
import {
  adminSpeciesPath,
  legacySpeciesAdminRedirect,
  SPECIES_ADMIN_PATH,
} from './speciesCatalog';

describe('species routes', () => {
  it('uses the new Administration catalogue path', () => {
    expect(SPECIES_ADMIN_PATH).toBe('/administration/species');
    expect(adminSpeciesPath({ kind: 'historical', id: 17 })).toBe(
      '/administration/species/historical/17',
    );
  });

  it('redirects legacy Administration species URLs to the catalogue', () => {
    for (const path of [
      '/administration/species-strains',
      '/administration/species-strains/',
      '/administration/species-strains/17',
      '/administration/species-strains/historical/17/',
    ]) {
      expect(legacySpeciesAdminRedirect(path)).toBe('/administration/species');
    }
    expect(legacySpeciesAdminRedirect('/administration/species')).toBeNull();
  });

  it('opens species from the catalogue on the shared member route', () => {
    expect(memberSpeciesPath(17)).toBe('/species/17');
  });
});
