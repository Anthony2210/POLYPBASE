import { screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { renderWithLocale } from '../test/renderWithLocale';
import type { UserProfile } from '../types';
import { getProfileLabels } from '../utils/presentationLabels';
import ProfileView from './ProfileView';

function makeProfile(overrides: Partial<UserProfile> = {}): UserProfile {
  return {
    id: 42,
    email: 'ada@example.test',
    first_name: 'Ada',
    last_name: 'Lovelace',
    is_superuser: false,
    password_reset_timeout_seconds: 9000,
    interface_language: 'en',
    overview_grouping: 'weekday',
    box_search_filter_desktop: 'active',
    box_search_filter_tablet: 'all',
    box_search_filter_phone: 'inactive',
    default_organization_id: null,
    organizations: [
      { id: 1, name: 'Lab Alpha', slug: 'lab-alpha' },
      { id: 2, name: 'Lab Beta', slug: 'lab-beta' },
    ],
    active_organization: null,
    memberships: [
      {
        organization: { id: 1, name: 'Lab Alpha', slug: 'lab-alpha' },
        role: 'admin',
        role_label: 'Administrateur',
        is_responsable: true,
      },
      {
        organization: { id: 2, name: 'Lab Beta', slug: 'lab-beta' },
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

const noPhoto = {
  status: 'ready' as const,
  url: null,
  visibleToColleagues: false,
  changePhoto: vi.fn(),
  changeVisibility: vi.fn(),
  retryPhoto: vi.fn(),
};

function renderProfile(
  profile: UserProfile,
  language: 'fr' | 'en' | 'ja',
  isPhoneLayout = false,
) {
  return renderWithLocale(language, (t) => (
    <ProfileView
      isLoading={false}
      isPhoneLayout={isPhoneLayout}
      labels={getProfileLabels(t)}
      profile={profile}
      photo={noPhoto}
      onLogout={vi.fn()}
      onUpdatePreferences={vi.fn()}
      t={t}
    />
  ));
}

afterEach(() => vi.unstubAllGlobals());

describe('ProfileView', () => {
  it.each([
    [makeProfile(), 'Ada LOVELACE'],
    [makeProfile({ first_name: ' ', last_name: '' }), 'ada@example.test'],
  ] as const)(
    'shows the account identity without labels or repeated email ($1)',
    (profile, title) => {
      const account = {
        ...profile,
        full_name: 'Untrusted Name',
        username: 'legacy-handle',
      };
      renderWithLocale('en', (t) => (
        <ProfileView
          isLoading={false}
          isPhoneLayout={false}
          labels={getProfileLabels(t)}
          profile={account}
          photo={noPhoto}
          onLogout={vi.fn()}
          onUpdatePreferences={vi.fn()}
          t={t}
        />
      ));

      const heading = screen.getByRole('heading', { name: title });
      const header = within(heading.closest('header') as HTMLElement);
      expect(header.getAllByText('ada@example.test')).toHaveLength(1);
      expect(header.queryByText(/^account$|^e-?mail$/i)).toBeNull();
      expect(header.queryByText(/Untrusted Name|legacy-handle/)).toBeNull();
    },
  );

  it.each([
    ['fr', 'Responsable', 'Lecture seule'],
    ['en', 'Manager', 'Read only'],
    ['ja', '責任者', '閲覧のみ'],
  ] as const)(
    'shows existing role labels in bold before each institution in %s',
    (language, adminLabel, viewerLabel) => {
      const profile = makeProfile();
      const [admin, viewer] = profile.memberships;
      renderProfile(
        makeProfile({
          memberships: [admin, { ...viewer, role_label: viewerLabel }],
        }),
        language,
      );

      const header = within(
        screen
          .getByRole('heading', { name: 'Ada LOVELACE' })
          .closest('header') as HTMLElement,
      );
      const list = header.getByRole('list');
      const rows = within(list).getAllByRole('listitem');
      expect(rows.map((row) => row.textContent)).toEqual([
        `${adminLabel} Lab Alpha`,
        `${viewerLabel} Lab Beta`,
      ]);
      expect(
        rows.map((row) => row.querySelector('strong')?.textContent),
      ).toEqual([adminLabel, viewerLabel]);
      expect(
        header.getByText('ada@example.test').compareDocumentPosition(list) &
          Node.DOCUMENT_POSITION_FOLLOWING,
      ).toBeTruthy();
      expect(
        within(screen.getByRole('tabpanel')).queryByRole('list'),
      ).toBeNull();
      expect(within(list).queryByRole('button')).toBeNull();
    },
  );

  it('renders a single long institution name in full, with its role', () => {
    const longName =
      'Synthetic Institute for Long Names and Testing on Narrow Laboratory Screens';
    const [membership] = makeProfile().memberships;
    renderProfile(
      makeProfile({
        memberships: [
          {
            ...membership,
            organization: { ...membership.organization, name: longName },
            is_responsable: false,
            role_label: 'Administrator',
          },
        ],
      }),
      'en',
      true,
    );

    const item = screen.getByRole('listitem');
    expect(item.textContent).toBe(`Administrator ${longName}`);
    expect(item.querySelector('strong')?.textContent).toBe('Administrator');
  });

  it.each([
    [false, 'No institution linked to this account.'],
    [true, 'Access to every institution.'],
  ])(
    'shows the corresponding header notice without memberships (superuser: %s)',
    (superuser, notice) => {
      renderProfile(
        makeProfile({ memberships: [], is_superuser: superuser }),
        'en',
      );
      const header = within(
        screen
          .getByRole('heading', { name: 'Ada LOVELACE' })
          .closest('header') as HTMLElement,
      );
      expect(header.queryByRole('list')).toBeNull();
      expect(header.getByText(notice)).toBeTruthy();
      expect(
        within(screen.getByRole('tabpanel')).queryByText(notice),
      ).toBeNull();
    },
  );

  it('renders Preferences and Security tabs without active institution and without recent actions', async () => {
    const user = userEvent.setup();
    const onUpdatePreferences = vi.fn().mockResolvedValue(undefined);
    const onLogout = vi.fn().mockResolvedValue(undefined);
    const request = vi.fn().mockResolvedValue(Response.json([]));
    vi.stubGlobal('fetch', request);
    vi.stubGlobal('matchMedia', () => ({
      matches: false,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    }));

    renderWithLocale('en', (t) => (
      <ProfileView
        isLoading={false}
        isPhoneLayout={false}
        labels={getProfileLabels(t)}
        profile={makeProfile()}
        photo={noPhoto}
        onLogout={onLogout}
        onUpdatePreferences={onUpdatePreferences}
        t={t}
      />
    ));

    // Identity header and two tabs.
    expect(screen.queryByRole('button', { name: 'Sign out' })).toBeNull();
    expect(
      screen
        .getByRole('tab', { name: 'Preferences' })
        .getAttribute('aria-selected'),
    ).toBe('true');
    expect(
      screen
        .getByRole('tab', { name: 'Security' })
        .getAttribute('aria-selected'),
    ).toBe('false');

    // No "My recent actions" section in Profile.
    expect(screen.queryByText(/recent actions/i)).toBeNull();

    // Overview grouping preference.
    const groupingSelect = screen.getByLabelText('Default overview grouping');
    await user.selectOptions(groupingSelect, 'location');
    expect(onUpdatePreferences).toHaveBeenCalledWith({
      overview_grouping: 'location',
    });

    // Default working institution preference.
    const defaultOrgSelect = screen.getByLabelText(
      'Default working institution',
    );
    await user.selectOptions(defaultOrgSelect, '2');
    expect(onUpdatePreferences).toHaveBeenCalledWith({
      default_organization_id: 2,
    });

    // Per-device box search defaults.
    const desktopGroup = screen.getByRole('group', {
      name: 'Default box search filter Computer',
    });
    await user.click(within(desktopGroup).getByRole('button', { name: 'All' }));
    expect(onUpdatePreferences).toHaveBeenCalledWith({
      box_search_filter_desktop: 'all',
    });

    const phoneGroup = screen.getByRole('group', {
      name: 'Default box search filter Phone',
    });
    await user.click(
      within(phoneGroup).getByRole('button', { name: 'Active' }),
    );
    expect(onUpdatePreferences).toHaveBeenCalledWith({
      box_search_filter_phone: 'active',
    });

    // Account security loads only when its tab opens; sign-out is still available.
    expect(request).not.toHaveBeenCalled();
    await user.click(screen.getByRole('tab', { name: 'Security' }));
    await screen.findByText('No sessions to display.');
    expect(request).toHaveBeenCalledWith(
      '/api/profile/sessions/',
      expect.anything(),
    );
    const security = screen.getByRole('tabpanel', { name: 'Security' });
    expect(
      within(security).getByText(/valid for 2 hrs 30 mins\./),
    ).toBeTruthy();
    const signOut = within(security).getByRole('button', { name: 'Sign out' });
    expect(signOut.closest('section')).toBe(security.parentElement);
    expect(security.lastElementChild?.contains(signOut)).toBe(true);
    await user.click(signOut);
    expect(onLogout).toHaveBeenCalledOnce();
  });
});
