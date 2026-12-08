import type { UserProfile } from '../types';
import {
  getActiveOrganizationId,
  userHasAdminRole,
} from './profilePermissions';
import { adminSpeciesPath } from './speciesCatalog';

/**
 * The species page a box may link to, or null when the user cannot open it
 * today. That page lives in Administration, which is desktop-only and limited
 * to administrators of the active institution, so the box must belong to that
 * institution too. This only hides a link: Django authorizes the page's data.
 */
export function boxSpeciesPageHref(
  speciesId: number,
  {
    profile,
    boxOrganizationId,
    isDesktopApp,
  }: {
    profile: UserProfile | null;
    boxOrganizationId: number;
    isDesktopApp: boolean;
  },
): string | null {
  const activeOrganizationId = getActiveOrganizationId(profile);
  if (
    !isDesktopApp ||
    activeOrganizationId !== boxOrganizationId ||
    !userHasAdminRole(profile, activeOrganizationId)
  )
    return null;
  return adminSpeciesPath({ kind: 'historical', id: speciesId });
}
