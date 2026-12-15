// Member-facing species page: route and API helpers. The page lives outside
// /administration and is available to every active member of the active
// institution on every device; the server computes the capabilities and owns
// every permission check.

import type { BoxItem } from '../types';
import type { PreviousSpeciesName, SpeciesStrain } from './speciesCatalog';

// Server-computed capabilities of the member-facing species page, by role:
// viewer has none, technician only can_add_box, admin has all of them.
export type MemberSpeciesCapabilities = {
  can_add_box: boolean;
  can_add_strain: boolean;
  can_edit_strain?: boolean;
  can_edit_species: boolean;
  can_use_worms: boolean;
};

export type MemberSpeciesDetail = {
  species_id: number;
  shared_scientific_name: string;
  institution_species_id: number | null;
  scientific_name: string;
  worms_aphia_id: number | null;
  worms_url: string | null;
  species_code: string | null;
  requires_historical_adoption: boolean;
  previous_names?: PreviousSpeciesName[];
  strain_count: number;
  box_count: number;
  active_box_count: number;
  // Same read-only strain-creation readiness as the Administration detail.
  can_create_strain: boolean;
  strain_creation_issue:
    | 'species_code_missing'
    | 'species_code_unusable'
    | 'species_code_inconsistent'
    | null;
  capabilities: MemberSpeciesCapabilities;
  strains: SpeciesStrain[];
};

export type MemberSpeciesStrainsResponse = {
  species_id: number;
  institution_species_id: number | null;
  capabilities: MemberSpeciesCapabilities;
  strains: SpeciesStrain[];
};

export type SpeciesTableBox = Pick<
  BoxItem,
  | 'id'
  | 'global_code'
  | 'status'
  | 'first_measurement_on'
  | 'last_measurement_on'
> & {
  organization: Pick<BoxItem['organization'], 'id'>;
  strain: Pick<BoxItem['strain'], 'id'>;
  thermal_zone: Pick<
    NonNullable<BoxItem['thermal_zone']>,
    'id' | 'name'
  > | null;
  latest_measurement: Pick<
    NonNullable<BoxItem['latest_measurement']>,
    'polyp_count' | 'ephyrae_count'
  > | null;
};

export type MemberSpeciesBoxesResponse = {
  species_id: number;
  boxes: SpeciesTableBox[];
};

export function memberSpeciesPath(speciesId: number) {
  return `/species/${speciesId}`;
}

// The member-facing species page route, by shared Species reference ID.
export function parseMemberSpeciesPath(pathname: string): number | null {
  const match = pathname.match(/^\/species\/(\d+)\/?$/);
  if (!match) return null;
  const id = Number(match[1]);
  if (!Number.isSafeInteger(id) || id <= 0) return null;
  return id;
}

export function memberSpeciesDetailPath(speciesId: number) {
  return `/api/species/${speciesId}/`;
}

export function memberSpeciesStrainsPath(speciesId: number) {
  return `/api/species/${speciesId}/strains/`;
}

export function memberSpeciesBoxesPath(speciesId: number) {
  return `/api/species/${speciesId}/boxes/?view=table`;
}

export function memberSpeciesStrainBoxesPath(
  speciesId: number,
  strainId: number,
) {
  return `/api/species/${speciesId}/strains/${strainId}/boxes/`;
}
