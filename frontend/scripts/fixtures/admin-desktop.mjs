export const organization = {
  id: 42,
  name: 'Laboratoire synthétique',
  slug: 'synthetic-lab',
};

const emptyPage = { count: 0, next: null, previous: null, results: [] };
const email = 'admin@example.test';
const role = { value: 'admin', label: 'Administrateur' };
const member = {
  organization,
  role: role.value,
  role_label: role.label,
  is_responsable: false,
};

export function adminFixtures(count) {
  const ids = Array.from({ length: count }, (_, index) => index + 10);
  return {
    '/api/auth/session/': { demo_mode: true },
    '/api/profile/': {
      id: 10,
      username: 'synthetic-admin',
      email,
      first_name: 'Camille',
      last_name: 'Test',
      active_organization: organization,
      organizations: [organization],
      memberships: [member],
      is_superuser: false,
      admin_organization_ids: [organization.id],
      interface_language: 'fr',
      available_languages: [{ code: 'fr', label: 'Français' }],
    },
    '/api/dashboard/': { stats: {}, latest_entries: [], recent_accesses: [] },
    '/api/thermal-zones/': emptyPage,
    '/api/location-blocks/': {
      ...emptyPage,
      count: 2,
      results: [
        { id: 21, name: 'EtuveHydro', display_order: 1 },
        { id: 22, name: 'BainMarieHydro', display_order: 2 },
      ],
    },
    '/api/boxes/': emptyPage,
    '/api/accounts/members/': {
      members: ids.map((id) => ({
        ...member,
        membership_id: id,
        user_id: id,
        full_name: `Membre synthétique ${id}`,
        first_name: 'Membre',
        last_name: `Synthétique ${id}`,
        email: id === 10 ? email : `member-${id}@example.test`,
        is_active: true,
        is_self: id === 10,
        last_login: null,
      })),
      roles: [role],
      manageable_organizations: [organization],
      can_manage_admin_memberships: true,
      can_relinquish_responsable: false,
    },
    '/api/accounts/invitations/': {
      invitations: [],
      server_time: '2026-12-09T12:00:00Z',
    },
    '/api/admin/box-inventory/': {
      ...emptyPage,
      count,
      results: ids.map((id) => ({
        id,
        global_code: `QA-BOX-${id}`,
        status: 'pending_review',
        species: { id: 1, scientific_name: 'Synthetic Species' },
        thermal_zone: null,
        last_location: null,
        inventory_created_on: '2026-01-01',
        latest_measurement: null,
      })),
      filter_options: { creation_years: [2026], reference_date: '2026-12-09' },
      summary: {
        pending_review_count: count,
        active_without_location_count: 0,
        pending_without_location_count: count,
      },
      selection: { eligible_count: count, max_batch_size: 500 },
    },
    '/api/admin/institution-species/': {
      institution_species: [],
      historical_species: [],
    },
    '/api/box-donations/outgoing/': emptyPage,
    '/api/box-donations/incoming/': emptyPage,
    '/api/accounts/audit-log/': {
      results: [],
      has_more: false,
      next_offset: null,
      total_count: 0,
      family_options: [],
    },
    '/api/accounts/audit-journal/': {
      results: [],
      limit: 40,
      total_count: 0,
      has_more: false,
      next_cursor: null,
      period: '7d',
      timezone: 'UTC',
      types: [],
      shortcuts: [
        'all',
        'all_except_recorded_measurements',
        'corrections_only',
      ],
      people: [],
    },
    '/api/profile/journal/': {
      results: [],
      limit: 50,
      total_count: 0,
      has_more: false,
      next_cursor: null,
      period: 'all',
      timezone: 'UTC',
      types: [],
      shortcuts: [
        'all',
        'all_except_recorded_measurements',
        'corrections_only',
      ],
    },
    '/api/institution/settings/': {
      temperature_watch_threshold_c: '0.5',
      temperature_out_threshold_c: '1.5',
      can_edit: true,
    },
  };
}
