import { describe, expect, it } from 'vitest';

import { resolveDeviceClass } from '../hooks/useDeviceClass';
import type { Organization, UserProfile } from '../types';
import {
  getDefaultBoxSearchFilter,
  getDefaultOverviewGrouping,
  getLinkOrganizationId,
  resolveStartupOrganizationId,
} from './profilePreferences';

const ORG_A: Organization = { id: 1, name: 'Lab Alpha', slug: 'lab-alpha' };
const ORG_B: Organization = { id: 2, name: 'Lab Beta', slug: 'lab-beta' };

function makeProfile(overrides: Partial<UserProfile> = {}): UserProfile {
  return {
    id: 10,
    email: 'user@example.test',
    first_name: 'Ada',
    last_name: 'Lovelace',
    is_superuser: false,
    interface_language: 'fr',
    overview_grouping: 'weekday',
    box_search_filter_desktop: 'active',
    box_search_filter_tablet: 'active',
    box_search_filter_phone: 'active',
    default_organization_id: null,
    organizations: [ORG_A, ORG_B],
    active_organization: null,
    memberships: [
      {
        organization: ORG_A,
        role: 'lab_technician',
        role_label: 'Technicien laboratoire',
        is_responsable: false,
      },
      {
        organization: ORG_B,
        role: 'viewer',
        role_label: 'Lecture seule',
        is_responsable: false,
      },
    ],
    available_languages: [
      { code: 'fr', label: 'Français' },
      { code: 'en', label: 'English' },
      { code: 'ja', label: '日本語' },
    ],
    ...overrides,
  };
}

describe('resolveDeviceClass', () => {
  it('classifies phone, desktop, tablet, and wide coarse-pointer fallback', () => {
    expect(
      resolveDeviceClass({ isDesktop: false, isTablet: false, isPhone: true }),
    ).toBe('phone');
    expect(
      resolveDeviceClass({ isDesktop: true, isTablet: false, isPhone: false }),
    ).toBe('desktop');
    expect(
      resolveDeviceClass({ isDesktop: false, isTablet: true, isPhone: false }),
    ).toBe('tablet');
    // Wide coarse-pointer tablet (>1180px) falls back to tablet.
    expect(
      resolveDeviceClass({ isDesktop: false, isTablet: false, isPhone: false }),
    ).toBe('tablet');
  });
});

describe('preference readers', () => {
  it('returns safe defaults when profile is null or fields are absent', () => {
    expect(getDefaultOverviewGrouping(null)).toBe('weekday');
    expect(getDefaultBoxSearchFilter(null, 'desktop')).toBe('active');
    expect(getDefaultBoxSearchFilter(null, 'tablet')).toBe('active');
    expect(getDefaultBoxSearchFilter(null, 'phone')).toBe('active');
  });

  it('reads stored grouping and per-device box search defaults', () => {
    const profile = makeProfile({
      overview_grouping: 'species',
      box_search_filter_desktop: 'all',
      box_search_filter_tablet: 'inactive',
      box_search_filter_phone: 'active',
    });

    expect(getDefaultOverviewGrouping(profile)).toBe('species');
    expect(getDefaultBoxSearchFilter(profile, 'desktop')).toBe('all');
    expect(getDefaultBoxSearchFilter(profile, 'tablet')).toBe('inactive');
    expect(getDefaultBoxSearchFilter(profile, 'phone')).toBe('active');
  });
});

describe('getLinkOrganizationId', () => {
  it('resolves by slug or id and ignores unknown organizations', () => {
    expect(
      getLinkOrganizationId([ORG_A, ORG_B], '?organization=lab-beta'),
    ).toBe(2);
    expect(getLinkOrganizationId([ORG_A, ORG_B], '?org=LAB-ALPHA')).toBe(1);
    expect(getLinkOrganizationId([ORG_A, ORG_B], '?organization=2')).toBe(2);
    expect(getLinkOrganizationId([ORG_A, ORG_B], '?organization=999')).toBe(
      null,
    );
    expect(getLinkOrganizationId([ORG_A, ORG_B], '?other=1')).toBe(null);
  });
});

describe('resolveStartupOrganizationId', () => {
  it('applies login order: link, then default, then choice screen for "None, ask me"', () => {
    const withDefault = makeProfile({ default_organization_id: ORG_A.id });
    const withAskMe = makeProfile({ default_organization_id: null });

    // 1. Link wins over saved default and last choice.
    expect(
      resolveStartupOrganizationId({
        profile: withDefault,
        selectableOrganizations: [ORG_A, ORG_B],
        linkOrganizationId: ORG_B.id,
        inMemoryOrganizationId: null,
        storedOrganizationId: ORG_A.id,
        isFreshLogin: true,
      }),
    ).toBe(ORG_B.id);

    // 2. Saved default wins over device last choice at login.
    expect(
      resolveStartupOrganizationId({
        profile: withDefault,
        selectableOrganizations: [ORG_A, ORG_B],
        linkOrganizationId: null,
        inMemoryOrganizationId: null,
        storedOrganizationId: ORG_B.id,
        isFreshLogin: true,
      }),
    ).toBe(ORG_A.id);

    // 3. "None, ask me" always shows choice screen at login with multiple memberships.
    expect(
      resolveStartupOrganizationId({
        profile: withAskMe,
        selectableOrganizations: [ORG_A, ORG_B],
        linkOrganizationId: null,
        inMemoryOrganizationId: null,
        storedOrganizationId: ORG_B.id,
        isFreshLogin: true,
      }),
    ).toBe(null);

    // Single membership still auto-selects even with "None, ask me".
    expect(
      resolveStartupOrganizationId({
        profile: withAskMe,
        selectableOrganizations: [ORG_A],
        linkOrganizationId: null,
        inMemoryOrganizationId: null,
        storedOrganizationId: null,
        isFreshLogin: true,
      }),
    ).toBe(ORG_A.id);
  });

  it('uses device last choice on reload and falls back to default when storage is empty', () => {
    const withDefault = makeProfile({ default_organization_id: ORG_A.id });

    // On reload, keep the institution manually switched to on this device.
    expect(
      resolveStartupOrganizationId({
        profile: withDefault,
        selectableOrganizations: [ORG_A, ORG_B],
        linkOrganizationId: null,
        inMemoryOrganizationId: null,
        storedOrganizationId: ORG_B.id,
        isFreshLogin: false,
      }),
    ).toBe(ORG_B.id);

    // With empty storage on a new device, fall back to saved default.
    expect(
      resolveStartupOrganizationId({
        profile: withDefault,
        selectableOrganizations: [ORG_A, ORG_B],
        linkOrganizationId: null,
        inMemoryOrganizationId: null,
        storedOrganizationId: null,
        isFreshLogin: false,
      }),
    ).toBe(ORG_A.id);
  });
});
