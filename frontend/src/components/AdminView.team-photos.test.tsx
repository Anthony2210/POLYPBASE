import { screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { apiGet } from '../api/client';
import { createTranslator } from '../i18n';
import { renderWithLocale } from '../test/renderWithLocale';
import type { AccountInvitations, AccountMembers, UserProfile } from '../types';
import AdminView from './AdminView';

vi.mock('../api/client', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../api/client')>();
  return { ...actual, apiGet: vi.fn() };
});

beforeEach(() => {
  vi.clearAllMocks();
  vi.stubGlobal(
    'ResizeObserver',
    class {
      observe() {}
      disconnect() {}
    },
  );
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

const organization = { id: 4, name: 'Aquarium Démo', slug: 'aquarium-demo' };

const profile: UserProfile = {
  id: 1,
  email: 'admin@example.test',
  first_name: 'Ari',
  last_name: 'Admin',
  is_superuser: false,
  password_reset_timeout_seconds: 3600,
  interface_language: 'fr',
  overview_grouping: 'weekday',
  box_search_filter_desktop: 'active',
  box_search_filter_tablet: 'active',
  box_search_filter_phone: 'active',
  default_organization_id: organization.id,
  organizations: [organization],
  admin_organization_ids: [organization.id],
  active_organization: organization,
  memberships: [
    {
      organization,
      role: 'admin',
      role_label: 'Administrateur',
      is_responsable: true,
    },
  ],
  available_languages: [
    { code: 'fr', label: 'Français' },
    { code: 'en', label: 'English' },
    { code: 'ja', label: '日本語' },
  ],
};

const membersResponse: AccountMembers = {
  members: [
    {
      membership_id: 11,
      user_id: 1,
      full_name: 'Ari Admin',
      first_name: 'Ari',
      last_name: 'Admin',
      email: 'admin@example.test',
      organization: { id: 4, name: 'Aquarium Démo' },
      role: 'admin',
      role_label: 'Administrateur',
      is_responsable: true,
      is_active: true,
      last_login: null,
      is_self: true,
      photo_url: '/api/profile/photo/synthetic-ari/',
    },
    {
      membership_id: 12,
      user_id: 2,
      full_name: 'Mina Member',
      first_name: 'Mina',
      last_name: 'Member',
      email: 'mina@example.test',
      organization: { id: 4, name: 'Aquarium Démo' },
      role: 'viewer',
      role_label: 'Lecture seule',
      is_responsable: false,
      is_active: false,
      last_login: null,
      is_self: false,
      photo_url: null,
    },
  ],
  manageable_organizations: [{ id: 4, name: 'Aquarium Démo' }],
  roles: [],
  can_manage_admin_memberships: true,
  can_relinquish_responsable: false,
};

const invitationsResponse: AccountInvitations = {
  invitations: [],
  server_time: '2026-12-30T10:00:00Z',
};

const sectionPaths = {
  accounts: '/administration/team',
  inventory: '/administration/box-inventory',
  species: '/administration/species',
  environment: '/administration/laboratory',
  transfers: '/administration/transfers',
  history: '/administration/history',
  institution: '/administration/settings',
} as const;

describe('Administration > Team profile photos and person cards', () => {
  it.each(['fr', 'en', 'ja'] as const)(
    'shows badges and opens person cards with photo or initials in %s',
    async (language) => {
      const user = userEvent.setup();
      vi.mocked(apiGet).mockImplementation(async (path) => {
        if (path === '/api/accounts/members/') return membersResponse;
        if (path === '/api/accounts/invitations/') return invitationsResponse;
        throw new Error(`Unexpected GET ${path}`);
      });

      const t = createTranslator(language);
      renderWithLocale(language, (translator) => (
        <AdminView
          activeOrganizationId={organization.id}
          activeSection="accounts"
          sectionPaths={sectionPaths}
          boxes={[]}
          boxCollectionStatus="ready"
          onRetryBoxCollection={vi.fn()}
          isLoading={false}
          language={language}
          profile={profile}
          onResponsableChange={vi.fn()}
          onSelectSection={vi.fn()}
          onSettingsDirtyChange={vi.fn()}
          onCreateZone={vi.fn()}
          onUpdateZone={vi.fn()}
          onLoadZoneDeletion={vi.fn()}
          onDeleteZone={vi.fn()}
          onCreateLocationBlock={vi.fn()}
          onUpdateLocationBlock={vi.fn()}
          onDeleteLocationBlock={vi.fn()}
          onSetLocationBlockLocations={vi.fn()}
          onAssignBoxLocation={vi.fn()}
          onOpenBox={vi.fn()}
          onOpenBoxByCode={vi.fn()}
          onOpenZone={vi.fn()}
          onBatchQualifyBoxes={vi.fn()}
          onDeactivateBox={vi.fn()}
          onQualifyBox={vi.fn()}
          onReactivateBox={vi.fn()}
          onEditMeasurement={vi.fn()}
          speciesTarget={null}
          speciesBoxTableVersion={0}
          onOpenSpecies={vi.fn()}
          onOpenMemberSpecies={vi.fn()}
          onCloseSpecies={vi.fn()}
          t={translator}
          zones={[]}
        />
      ));

      const ariButton = await screen.findByRole('button', {
        name: 'Ari ADMIN',
      });
      const ariRow = ariButton.closest('tr') as HTMLElement;
      expect(ariRow.querySelector('img')?.getAttribute('src')).toBe(
        '/api/profile/photo/synthetic-ari/',
      );

      await user.click(ariButton);
      const ariDialog = screen.getByRole('dialog', { name: 'Ari ADMIN' });
      expect(ariDialog.querySelector('img')?.getAttribute('src')).toBe(
        '/api/profile/photo/synthetic-ari/',
      );
      expect(within(ariDialog).getByText(t('roleResponsable'))).toBeTruthy();
      expect(within(ariDialog).getByText('Aquarium Démo')).toBeTruthy();
      expect(within(ariDialog).queryByText('admin@example.test')).toBeNull();

      await user.keyboard('{Escape}');
      expect(screen.queryByRole('dialog')).toBeNull();
      expect(document.activeElement).toBe(ariButton);

      const minaButton = screen.getByRole('button', { name: 'Mina MEMBER' });
      const minaRow = minaButton.closest('tr') as HTMLElement;
      expect(minaRow.querySelector('img')).toBeNull();
      expect(within(minaRow).getByText('MM')).toBeTruthy();

      await user.click(minaButton);
      const minaDialog = screen.getByRole('dialog', { name: 'Mina MEMBER' });
      expect(minaDialog.querySelector('img')).toBeNull();
      expect(within(minaDialog).getByText('MM')).toBeTruthy();
      expect(within(minaDialog).getByText('Lecture seule')).toBeTruthy();
      expect(within(minaDialog).getByText('Aquarium Démo')).toBeTruthy();
    },
  );
});
