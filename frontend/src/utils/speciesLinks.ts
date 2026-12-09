import type { UserProfile } from '../types';
import { memberSpeciesPath } from './memberSpecies';
import {
  getActiveOrganizationId,
  getMembershipRole,
} from './profilePermissions';

export function boxSpeciesPageHref(
  speciesId: number,
  profile: UserProfile | null,
): string | null {
  const organizationId = getActiveOrganizationId(profile);
  return organizationId != null &&
    (profile?.is_superuser || getMembershipRole(profile, organizationId))
    ? memberSpeciesPath(speciesId)
    : null;
}
