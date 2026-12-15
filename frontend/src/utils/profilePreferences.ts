import type { DeviceClass } from '../hooks/useDeviceClass';
import type {
  BoxSearchFilterPreference,
  Organization,
  OverviewGroupingPreference,
  UserProfile,
} from '../types';
import { DEFAULT_BOX_SEARCH_FILTER } from './boxLookup';

export const DEFAULT_OVERVIEW_GROUPING: OverviewGroupingPreference = 'weekday';

export function getDefaultOverviewGrouping(
  profile: UserProfile | null,
): OverviewGroupingPreference {
  return profile?.overview_grouping ?? DEFAULT_OVERVIEW_GROUPING;
}

export function getDefaultBoxSearchFilter(
  profile: UserProfile | null,
  deviceClass: DeviceClass,
): BoxSearchFilterPreference {
  if (!profile) return DEFAULT_BOX_SEARCH_FILTER;
  if (deviceClass === 'desktop') {
    return profile.box_search_filter_desktop ?? DEFAULT_BOX_SEARCH_FILTER;
  }
  if (deviceClass === 'tablet') {
    return profile.box_search_filter_tablet ?? DEFAULT_BOX_SEARCH_FILTER;
  }
  return profile.box_search_filter_phone ?? DEFAULT_BOX_SEARCH_FILTER;
}

export function getLinkOrganizationId(
  selectableOrganizations: readonly Organization[],
  search: string,
): number | null {
  if (!search) return null;
  const params = new URLSearchParams(search);
  const raw = (params.get('organization') ?? params.get('org') ?? '').trim();
  if (!raw) return null;

  if (/^\d+$/.test(raw)) {
    const id = Number(raw);
    const byId = selectableOrganizations.find((org) => org.id === id);
    if (byId) return byId.id;
  }

  const normalized = raw.toLowerCase();
  const bySlug = selectableOrganizations.find(
    (org) => org.slug != null && org.slug.toLowerCase() === normalized,
  );
  return bySlug ? bySlug.id : null;
}

export function resolveStartupOrganizationId({
  profile,
  selectableOrganizations,
  linkOrganizationId,
  inMemoryOrganizationId,
  storedOrganizationId,
  isFreshLogin,
}: {
  profile: UserProfile | null;
  selectableOrganizations: readonly Organization[];
  linkOrganizationId: number | null;
  inMemoryOrganizationId: number | null;
  storedOrganizationId: number | null;
  isFreshLogin: boolean;
}): number | null {
  const isSelectable = (id: number | null | undefined): id is number =>
    id != null && selectableOrganizations.some((org) => org.id === id);

  if (isSelectable(linkOrganizationId)) {
    return linkOrganizationId;
  }

  const defaultOrgId = profile?.default_organization_id ?? null;

  if (isFreshLogin) {
    if (isSelectable(defaultOrgId)) {
      return defaultOrgId;
    }
    // "None, ask me" (null default) always shows the choice screen at login
    // when the user has several memberships.
    if (selectableOrganizations.length === 1) {
      return selectableOrganizations[0].id;
    }
    return null;
  }

  const deviceLastChoice = inMemoryOrganizationId ?? storedOrganizationId;
  if (isSelectable(deviceLastChoice)) {
    return deviceLastChoice;
  }

  if (isSelectable(defaultOrgId)) {
    return defaultOrgId;
  }

  if (selectableOrganizations.length === 1) {
    return selectableOrganizations[0].id;
  }

  return null;
}
