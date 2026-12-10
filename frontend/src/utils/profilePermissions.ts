import type { UserProfile } from '../types';

export function getActiveOrganizationId(profile: UserProfile | null) {
  return profile?.active_organization?.id ?? null;
}

export function getMembershipRole(
  profile: UserProfile | null,
  organizationId: number | null,
) {
  if (!profile || organizationId == null) return null;
  return (
    profile.memberships.find(
      (membership) => membership.organization.id === organizationId,
    )?.role ?? null
  );
}

export function userHasAdminRole(
  profile: UserProfile | null,
  activeOrganizationId: number | null = getActiveOrganizationId(profile),
) {
  if (!profile) return false;
  if (profile.is_superuser) return true;
  return getMembershipRole(profile, activeOrganizationId) === 'admin';
}

export function userCanAccessAdministration(
  profile: UserProfile | null,
  organizationId: number | null,
) {
  if (!profile || organizationId == null) return false;
  // Older profile responses still prove active membership, but do not prove
  // that a superuser's selected organization is active without a membership.
  return (
    profile.admin_organization_ids?.includes(organizationId) ??
    getMembershipRole(profile, organizationId) === 'admin'
  );
}

export function userCanCreateBoxes(profile: UserProfile | null) {
  if (!profile) return false;
  if (profile.is_superuser) return true;
  return ['admin', 'lab_technician'].includes(
    getMembershipRole(profile, getActiveOrganizationId(profile)) ?? '',
  );
}

export function userCanWriteLabData(
  profile: UserProfile | null,
  organizationId: number,
) {
  if (!profile) return false;
  if (profile.is_superuser) return true;

  return profile.memberships.some(
    (membership) =>
      membership.organization.id === organizationId &&
      ['admin', 'lab_technician'].includes(membership.role),
  );
}
