import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const { apiGet, apiPatch, apiPost, invalidateInFlightGet, ApiError } =
  vi.hoisted(() => {
    class ApiError extends Error {
      status: number;
      data: unknown;
      constructor(status: number, message: string, data: unknown = null) {
        super(message);
        this.status = status;
        this.data = data;
      }
    }
    return {
      apiGet: vi.fn(),
      apiPatch: vi.fn(),
      apiPost: vi.fn(),
      invalidateInFlightGet: vi.fn(),
      ApiError,
    };
  });

vi.mock('../api/client', () => ({
  ApiError,
  apiGet,
  apiPatch,
  apiPost,
  invalidateInFlightGet,
}));

import { createTranslator, type Language } from '../i18n';
import { renderWithLocale } from '../test/renderWithLocale';
import type {
  AccountInvitation,
  AccountInvitations,
  AccountMembers,
  UserProfile,
} from '../types';
import AdminView from './AdminView';

const ORG = { id: 42, name: 'Laboratoire synthétique', slug: 'synthetic-lab' };

const SECTION_PATHS = {
  accounts: '/administration/team',
  inventory: '/administration/box-inventory',
  species: '/administration/species',
  environment: '/administration/laboratory',
  transfers: '/administration/transfers',
  history: '/administration/history',
  institution: '/administration/settings',
} as const;

function buildProfile(language: Language): UserProfile {
  return {
    id: 10,
    email: 'admin@example.test',
    first_name: 'Camille',
    last_name: 'Test',
    is_superuser: false,
    admin_organization_ids: [ORG.id],
    interface_language: language,
    organizations: [ORG],
    active_organization: ORG,
    memberships: [
      {
        organization: ORG,
        role: 'admin',
        role_label: 'Administrateur',
        is_responsable: true,
      },
    ],
    available_languages: [
      { code: 'fr', label: 'Français' },
      { code: 'en', label: 'Anglais' },
      { code: 'ja', label: '日本語' },
    ],
  };
}

function buildMembers(overrides: Partial<AccountMembers> = {}): AccountMembers {
  return {
    members: [
      {
        membership_id: 10,
        user_id: 10,
        full_name: 'Camille Test',
        first_name: 'Camille',
        last_name: 'Test',
        email: 'admin@example.test',
        organization: { id: ORG.id, name: ORG.name },
        role: 'admin',
        role_label: 'Administrateur',
        is_responsable: true,
        is_active: true,
        last_login: null,
        is_self: true,
      },
    ],
    manageable_organizations: [{ id: ORG.id, name: ORG.name }],
    roles: [
      { value: 'admin', label: 'Administrateur' },
      { value: 'lab_technician', label: 'Technicien' },
      { value: 'viewer', label: 'Lecteur' },
    ],
    can_manage_admin_memberships: true,
    can_relinquish_responsable: false,
    ...overrides,
  };
}

function buildInvitation(
  overrides: Partial<AccountInvitation> = {},
): AccountInvitation {
  return {
    id: 201,
    full_name: 'Kenji Sato',
    first_name: 'Kenji',
    last_name: 'Sato',
    email: 'kenji.sato@example.test',
    role: 'viewer',
    role_label: 'Lecteur',
    status: 'expired',
    email_language: 'ja',
    expires_at: null,
    can_resend: true,
    ...overrides,
  };
}

function mockTeamApi({
  members = buildMembers(),
  invitations = [],
  serverTime = '2026-12-28T10:00:00Z',
}: {
  members?: AccountMembers;
  invitations?: AccountInvitation[];
  serverTime?: string;
} = {}) {
  const invitationsPayload: AccountInvitations = {
    invitations,
    server_time: serverTime,
  };
  apiGet.mockImplementation((path: string) => {
    if (path === '/api/accounts/members/') return Promise.resolve(members);
    if (path === '/api/accounts/invitations/')
      return Promise.resolve(invitationsPayload);
    return Promise.reject(new Error(`Unexpected GET ${path}`));
  });
}

function renderTeam(language: Language = 'fr') {
  const profile = buildProfile(language);
  const noop = vi.fn();
  const asyncNoop = vi.fn().mockResolvedValue(undefined);
  return renderWithLocale(language, (t) => (
    <AdminView
      activeOrganizationId={ORG.id}
      activeSection="accounts"
      sectionPaths={SECTION_PATHS}
      boxes={[]}
      boxCollectionStatus="ready"
      onRetryBoxCollection={noop}
      isLoading={false}
      language={language}
      profile={profile}
      onResponsableChange={noop}
      onSelectSection={noop}
      onSettingsDirtyChange={noop}
      onCreateZone={vi.fn().mockResolvedValue({ id: 1 })}
      onUpdateZone={asyncNoop}
      onLoadZoneDeletion={vi.fn()}
      onDeleteZone={asyncNoop}
      onCreateLocationBlock={vi.fn()}
      onUpdateLocationBlock={vi.fn()}
      onDeleteLocationBlock={asyncNoop}
      onSetLocationBlockLocations={asyncNoop}
      onAssignBoxLocation={asyncNoop}
      onOpenBox={noop}
      onOpenBoxByCode={noop}
      onOpenZone={noop}
      onBatchQualifyBoxes={vi.fn()}
      onDeactivateBox={asyncNoop}
      onQualifyBox={asyncNoop}
      onReactivateBox={asyncNoop}
      onEditMeasurement={noop}
      speciesTarget={null}
      speciesBoxTableVersion={0}
      onOpenSpecies={noop}
      onOpenMemberSpecies={noop}
      onCloseSpecies={noop}
      t={t}
      zones={[]}
    />
  ));
}

async function fillInvitationNames(
  user: ReturnType<typeof userEvent.setup>,
  dialog: HTMLElement,
  language: Language = 'fr',
) {
  const t = createTranslator(language);
  await user.type(
    within(dialog).getByLabelText(t('manageFieldFirstName')),
    'A',
  );
  await user.type(
    within(dialog).getByLabelText(t('manageFieldLastName')),
    'Test',
  );
}

describe('Invitations in Administration', () => {
  beforeEach(() => {
    apiGet.mockReset();
    apiPatch.mockReset();
    apiPost.mockReset();
    invalidateInFlightGet.mockReset();
    window.localStorage.clear();
  });

  it.each([
    ['fr', 'Saisir une valeur.'],
    ['en', 'Enter a value.'],
    ['ja', '値を入力してください。'],
  ] as const)(
    'shows both required errors and focuses the first invalid name (%s)',
    async (language, requiredText) => {
      const user = userEvent.setup();
      const t = createTranslator(language);
      mockTeamApi();
      renderTeam(language);
      await user.click(
        await screen.findByRole('button', { name: t('manageAddTitle') }),
      );
      const dialog = within(screen.getByRole('dialog'));
      const first = dialog.getByRole('textbox', {
        name: t('manageFieldFirstName'),
      });
      const last = dialog.getByRole('textbox', {
        name: t('manageFieldLastName'),
      });
      const submit = dialog.getByRole('button', { name: t('manageAddAction') });

      await user.type(first, '  ');
      await user.click(submit);
      expect(document.activeElement).toBe(first);
      for (const field of [first, last]) {
        expect(field.hasAttribute('required')).toBe(true);
        expect(field.getAttribute('aria-invalid')).toBe('true');
        expect(
          document.getElementById(field.getAttribute('aria-describedby') ?? '')
            ?.textContent,
        ).toBe(requiredText);
      }

      await user.type(first, 'a-é');
      await user.click(submit);
      expect(document.activeElement).toBe(last);
      expect(first.getAttribute('aria-invalid')).toBe('false');
      expect(last.getAttribute('aria-invalid')).toBe('true');
      expect(apiPost).not.toHaveBeenCalled();
    },
  );

  it('shows length and server name errors on the correct field', async () => {
    const user = userEvent.setup();
    const t = createTranslator('en');
    mockTeamApi();
    apiPost.mockRejectedValueOnce(
      new ApiError(400, 'Bad request', {
        last_name: ['max_length'],
      }),
    );
    renderTeam('en');
    await user.click(
      await screen.findByRole('button', { name: t('manageAddTitle') }),
    );
    const dialog = within(screen.getByRole('dialog'));
    const first = dialog.getByRole('textbox', {
      name: t('manageFieldFirstName'),
    });
    const last = dialog.getByRole('textbox', {
      name: t('manageFieldLastName'),
    });
    const submit = dialog.getByRole('button', { name: t('manageAddAction') });
    await user.type(
      dialog.getByLabelText(t('profileEmail')),
      'member@example.test',
    );
    await user.click(first);
    await user.paste('例'.repeat(151));
    await user.click(submit);
    expect(document.activeElement).toBe(first);
    expect(first.getAttribute('aria-invalid')).toBe('true');
    expect(last.getAttribute('aria-invalid')).toBe('true');
    expect(apiPost).not.toHaveBeenCalled();

    await user.clear(first);
    await user.type(first, 'é-x');
    await user.type(last, '例');
    await user.click(submit);
    await waitFor(() => expect(document.activeElement).toBe(last));
    expect(apiPost).toHaveBeenCalledWith(
      '/api/accounts/members/',
      expect.objectContaining({ first_name: 'É-X', last_name: '例' }),
    );
    expect(first.getAttribute('aria-invalid')).toBe('false');
    expect(
      document.getElementById(last.getAttribute('aria-describedby') ?? '')
        ?.textContent,
    ).toBe('Enter a shorter name.');
  });

  it.each([
    ['fr', 'Nouvel accès', 'Langue de l’e-mail', 'Ajouter l’accès'],
    ['en', 'New access', 'Email language', 'Add access'],
    ['ja', '新しいアクセス権', 'メールの言語', 'アクセス権を追加'],
  ] as const)(
    'preselects the inviter interface language (%s) and always sends it on create',
    async (language, openLabel, fieldLabel, submitLabel) => {
      const user = userEvent.setup();
      mockTeamApi();
      const createdInvitation = buildInvitation({
        id: 301,
        full_name: 'Alice Martin',
        first_name: 'Alice',
        last_name: 'Martin',
        email: 'alice.martin@example.test',
        status: 'pending',
        email_language: language,
        expires_at: '2026-12-29T10:00:00Z',
        can_resend: false,
      });
      apiPost.mockResolvedValueOnce({
        membership_id: 301,
        user_id: 301,
        full_name: 'Alice Martin',
        first_name: 'Alice',
        last_name: 'Martin',
        email: 'alice.martin@example.test',
        organization: { id: ORG.id, name: ORG.name },
        role: 'viewer',
        role_label: 'Lecteur',
        is_responsable: false,
        is_active: true,
        last_login: null,
        is_self: false,
        invitation: createdInvitation,
      });

      renderTeam(language);
      await user.click(await screen.findByRole('button', { name: openLabel }));
      const dialog = screen.getByRole('dialog', { name: openLabel });
      const select = within(dialog).getByLabelText(
        fieldLabel,
      ) as HTMLSelectElement;

      expect(select.value).toBe(language);
      expect(Array.from(select.options).map((o) => [o.value, o.text])).toEqual([
        ['fr', 'Français'],
        ['en', 'English'],
        ['ja', '日本語'],
      ]);

      await fillInvitationNames(user, dialog, language);
      await user.type(
        within(dialog).getByLabelText(/^(Email|メールアドレス)$/),
        'alice.martin@example.test',
      );
      await user.click(
        within(dialog).getByRole('button', { name: submitLabel }),
      );

      await waitFor(() =>
        expect(apiPost).toHaveBeenCalledWith(
          '/api/accounts/members/',
          expect.objectContaining({
            email: 'alice.martin@example.test',
            email_language: language,
          }),
        ),
      );
      expect(apiPatch).not.toHaveBeenCalled();
      expect(window.localStorage.getItem('polypbase.interfaceLanguage')).toBe(
        null,
      );
    },
  );

  it('sends the chosen language and role, refreshes the invitations, and resets the form', async () => {
    const user = userEvent.setup();
    window.localStorage.setItem('polypbase.interfaceLanguage', 'fr');
    mockTeamApi();
    const createdInvitation = buildInvitation({
      id: 302,
      full_name: 'Haruto Tanaka',
      first_name: 'Haruto',
      last_name: 'Tanaka',
      email: 'haruto.tanaka@example.test',
      status: 'pending',
      email_language: 'ja',
      expires_at: '2026-12-29T10:00:00Z',
      can_resend: false,
    });
    apiPost.mockResolvedValueOnce({
      membership_id: 302,
      user_id: 302,
      full_name: 'Haruto Tanaka',
      first_name: 'Haruto',
      last_name: 'Tanaka',
      email: 'haruto.tanaka@example.test',
      organization: { id: ORG.id, name: ORG.name },
      role: 'viewer',
      role_label: 'Lecteur',
      is_responsable: false,
      is_active: true,
      last_login: null,
      is_self: false,
      invitation: createdInvitation,
    });

    renderTeam('fr');
    await user.click(
      await screen.findByRole('button', { name: 'Nouvel accès' }),
    );
    const dialog = screen.getByRole('dialog', { name: 'Nouvel accès' });
    const select = within(dialog).getByLabelText(
      'Langue de l’e-mail',
    ) as HTMLSelectElement;
    const t = createTranslator('fr');
    const roleLabel = t('commonMembershipRole');
    expect(select.value).toBe('fr');

    await user.selectOptions(
      within(dialog).getByLabelText(roleLabel, { exact: false }),
      'lab_technician',
    );
    await user.selectOptions(select, 'ja');
    expect(select.value).toBe('ja');
    await fillInvitationNames(user, dialog);
    await user.type(
      within(dialog).getByLabelText('Email'),
      'haruto.tanaka@example.test',
    );
    await user.click(
      within(dialog).getByRole('button', { name: 'Ajouter l’accès' }),
    );

    await waitFor(() =>
      expect(apiPost).toHaveBeenCalledWith(
        '/api/accounts/members/',
        expect.objectContaining({
          email: 'haruto.tanaka@example.test',
          email_language: 'ja',
          organization_id: ORG.id,
          role: 'lab_technician',
        }),
      ),
    );
    // Inviter interface preference is never altered.
    expect(window.localStorage.getItem('polypbase.interfaceLanguage')).toBe(
      'fr',
    );
    expect(apiPatch).not.toHaveBeenCalled();

    await waitFor(() => expect(dialog.isConnected).toBe(false));
    expect(
      apiGet.mock.calls.filter(
        ([path]) => path === '/api/accounts/invitations/',
      ),
    ).toHaveLength(2);
    await user.click(screen.getByRole('button', { name: 'Nouvel accès' }));
    const reopened = screen.getByRole('dialog', { name: 'Nouvel accès' });
    expect(
      (
        within(reopened).getByLabelText(
          'Langue de l’e-mail',
        ) as HTMLSelectElement
      ).value,
    ).toBe('fr');
    expect(
      (
        within(reopened).getByLabelText(roleLabel, {
          exact: false,
        }) as HTMLSelectElement
      ).value,
    ).toBe('viewer');
    expect(
      (
        within(reopened).getByLabelText(
          t('manageFieldFirstName'),
        ) as HTMLInputElement
      ).value,
    ).toBe('');
  });

  it('preselects the stored language on resend and lets the inviter change it', async () => {
    const user = userEvent.setup();
    const pendingInv = buildInvitation({
      id: 201,
      full_name: 'Alice Martin',
      first_name: 'Alice',
      last_name: 'Martin',
      email: 'alice.martin@example.test',
      status: 'pending',
      email_language: 'fr',
      expires_at: '2026-12-29T09:00:00Z',
      can_resend: false,
    });
    const expiredJa = buildInvitation({
      id: 202,
      full_name: 'Kenji Sato',
      first_name: 'Kenji',
      last_name: 'Sato',
      email: 'kenji.sato@example.test',
      status: 'expired',
      email_language: 'ja',
      can_resend: true,
    });
    const expiredEn = buildInvitation({
      id: 203,
      full_name: 'Claire Taylor',
      first_name: 'Claire',
      last_name: 'Taylor',
      email: 'claire.taylor@example.test',
      status: 'expired',
      email_language: 'en',
      can_resend: true,
    });
    mockTeamApi({ invitations: [pendingInv, expiredJa, expiredEn] });
    apiPost
      .mockResolvedValueOnce({
        invitation: {
          ...expiredJa,
          status: 'pending',
          email_language: 'ja',
          expires_at: '2026-12-29T10:00:00Z',
          can_resend: false,
        },
        server_time: '2026-12-28T10:00:05Z',
      })
      .mockResolvedValueOnce({
        invitation: {
          ...expiredEn,
          status: 'pending',
          email_language: 'fr',
          expires_at: '2026-12-29T10:00:00Z',
          can_resend: false,
        },
        server_time: '2026-12-28T10:00:10Z',
      });

    renderTeam('fr');
    await screen.findByText('alice.martin@example.test');

    // Pending invitation shows stored language as read-only text (no select).
    expect(
      screen.queryByLabelText('Langue de l’e-mail pour Alice MARTIN'),
    ).toBeNull();
    expect(screen.getByText('Français', { selector: 'span' })).toBeTruthy();

    // Resending without changing sends the stored language ('ja').
    const kenjiSelect = screen.getByLabelText(
      'Langue de l’e-mail pour Kenji SATO',
    ) as HTMLSelectElement;
    expect(kenjiSelect.value).toBe('ja');
    await user.click(
      screen.getByRole('button', {
        name: 'Renvoyer l’invitation à Kenji SATO',
      }),
    );
    await waitFor(() =>
      expect(apiPost).toHaveBeenCalledWith(
        '/api/accounts/invitations/202/resend/',
        { email_language: 'ja' },
      ),
    );
    expect(
      screen.queryByLabelText('Langue de l’e-mail pour Kenji SATO'),
    ).toBeNull();
    expect(screen.getByText('日本語', { selector: 'span' })).toBeTruthy();

    // Changing Claire's language from 'en' to 'fr' sends 'fr'.
    const claireSelect = screen.getByLabelText(
      'Langue de l’e-mail pour Claire TAYLOR',
    ) as HTMLSelectElement;
    expect(claireSelect.value).toBe('en');
    await user.selectOptions(claireSelect, 'fr');
    expect(claireSelect.value).toBe('fr');
    await user.click(
      screen.getByRole('button', {
        name: 'Renvoyer l’invitation à Claire TAYLOR',
      }),
    );
    await waitFor(() =>
      expect(apiPost).toHaveBeenCalledWith(
        '/api/accounts/invitations/203/resend/',
        { email_language: 'fr' },
      ),
    );
    expect(apiPatch).not.toHaveBeenCalled();
  });

  it('shows server field and general errors on invite without losing the chosen language', async () => {
    const user = userEvent.setup();
    mockTeamApi();
    apiPost
      .mockRejectedValueOnce(
        new ApiError(400, 'Bad request', {
          email_language: ['Langue non prise en charge.'],
        }),
      )
      .mockRejectedValueOnce(
        new ApiError(503, 'L’envoi d’e-mails est indisponible.'),
      );

    renderTeam('fr');
    await user.click(
      await screen.findByRole('button', { name: 'Nouvel accès' }),
    );
    const dialog = screen.getByRole('dialog', { name: 'Nouvel accès' });
    const select = within(dialog).getByLabelText(
      'Langue de l’e-mail',
    ) as HTMLSelectElement;

    await fillInvitationNames(user, dialog);
    await user.type(
      within(dialog).getByLabelText('Email'),
      'nouveau@example.test',
    );
    await user.selectOptions(select, 'en');
    await user.click(
      within(dialog).getByRole('button', { name: 'Ajouter l’accès' }),
    );

    expect(
      await within(dialog).findByText('Langue non prise en charge.'),
    ).toBeTruthy();
    expect(select.getAttribute('aria-invalid')).toBe('true');
    expect(select.value).toBe('en');

    // Changing the language clears the field error; a 503 shows the alert.
    await user.selectOptions(select, 'ja');
    expect(select.getAttribute('aria-invalid')).toBe('false');
    await user.click(
      within(dialog).getByRole('button', { name: 'Ajouter l’accès' }),
    );

    const alert = await within(dialog).findByRole('alert');
    expect(alert.textContent).toBe('L’envoi d’e-mails est indisponible.');
    expect(select.value).toBe('ja');
  });

  it('shows server errors on resend, preserves the selected language on 503, and resyncs on 409', async () => {
    const user = userEvent.setup();
    const expiredEn = buildInvitation({
      id: 204,
      full_name: 'Claire Taylor',
      first_name: 'Claire',
      last_name: 'Taylor',
      email: 'claire.taylor@example.test',
      status: 'expired',
      email_language: 'en',
      can_resend: true,
    });
    const refreshed = {
      ...expiredEn,
      status: 'pending' as const,
      email_language: 'fr' as const,
      expires_at: '2026-12-29T10:00:00Z',
      can_resend: false,
    };
    let getInvitationsCount = 0;
    apiGet.mockImplementation((path: string) => {
      if (path === '/api/accounts/members/')
        return Promise.resolve(buildMembers());
      if (path === '/api/accounts/invitations/') {
        getInvitationsCount += 1;
        return Promise.resolve({
          invitations: getInvitationsCount === 1 ? [expiredEn] : [refreshed],
          server_time: '2026-12-28T10:00:00Z',
        });
      }
      return Promise.reject(new Error(`Unexpected GET ${path}`));
    });
    apiPost
      .mockRejectedValueOnce(new ApiError(503, 'SMTP indisponible'))
      .mockRejectedValueOnce(
        new ApiError(409, 'Already valid', { code: 'invitation_still_valid' }),
      );

    renderTeam('fr');
    const select = (await screen.findByLabelText(
      'Langue de l’e-mail pour Claire TAYLOR',
    )) as HTMLSelectElement;
    await user.selectOptions(select, 'ja');
    await user.click(
      screen.getByRole('button', {
        name: 'Renvoyer l’invitation à Claire TAYLOR',
      }),
    );

    const alert = await screen.findByRole('alert');
    expect(alert.textContent).toContain('SMTP indisponible');
    // The user's selection is preserved so they can retry.
    expect(select.value).toBe('ja');

    // On 409 conflict, the panel reloads and applies the server's authoritative state.
    await user.click(
      screen.getByRole('button', {
        name: 'Renvoyer l’invitation à Claire TAYLOR',
      }),
    );
    await waitFor(() =>
      expect(
        screen.queryByLabelText('Langue de l’e-mail pour Claire TAYLOR'),
      ).toBeNull(),
    );
    expect(screen.getByRole('alert').textContent).toContain(
      'Cette invitation est encore valable. La liste a été actualisée.',
    );
    expect(screen.getByText('Français', { selector: 'span' })).toBeTruthy();
  });

  it('does not open the invitation form before the member list loads', () => {
    apiGet.mockReturnValue(new Promise<never>(() => undefined));
    renderTeam('fr');
    expect(screen.queryByRole('button', { name: 'Nouvel accès' })).toBeNull();
    expect(apiPost).not.toHaveBeenCalled();
  });

  it('disables invite controls while submitting and when no institution is manageable', async () => {
    const user = userEvent.setup();
    let resolvePost: (value: unknown) => void = () => {};
    mockTeamApi();
    apiPost.mockReturnValueOnce(new Promise((done) => (resolvePost = done)));

    const { unmount } = renderTeam('fr');
    await user.click(
      await screen.findByRole('button', { name: 'Nouvel accès' }),
    );
    const dialog = screen.getByRole('dialog', { name: 'Nouvel accès' });
    const select = within(dialog).getByLabelText(
      'Langue de l’e-mail',
    ) as HTMLSelectElement;
    await fillInvitationNames(user, dialog);
    await user.type(
      within(dialog).getByLabelText('Email'),
      'busy@example.test',
    );
    await user.click(
      within(dialog).getByRole('button', { name: 'Ajouter l’accès' }),
    );

    expect(select.disabled).toBe(true);
    expect(
      (
        within(dialog).getByRole('button', {
          name: 'Ajout...',
        }) as HTMLButtonElement
      ).disabled,
    ).toBe(true);

    await user.click(within(dialog).getByRole('button', { name: 'Ajout...' }));
    expect(apiPost).toHaveBeenCalledTimes(1);

    resolvePost({
      membership_id: 303,
      user_id: 303,
      full_name: '',
      first_name: '',
      last_name: '',
      email: 'busy@example.test',
      organization: { id: ORG.id, name: ORG.name },
      role: 'viewer',
      role_label: 'Lecteur',
      is_responsable: false,
      is_active: true,
      last_login: null,
      is_self: false,
      invitation: buildInvitation({
        id: 303,
        full_name: '',
        first_name: '',
        last_name: '',
        email: 'busy@example.test',
        status: 'pending',
        email_language: 'fr',
        expires_at: '2026-12-29T10:00:00Z',
        can_resend: false,
      }),
    });
    await waitFor(() =>
      expect(screen.queryByRole('dialog', { name: 'Nouvel accès' })).toBeNull(),
    );
    unmount();

    // Without a manageable institution, fields and submit stay disabled.
    mockTeamApi({
      members: buildMembers({ manageable_organizations: [] }),
    });
    renderTeam('fr');
    await user.click(
      await screen.findByRole('button', { name: 'Nouvel accès' }),
    );
    const disabledDialog = screen.getByRole('dialog', { name: 'Nouvel accès' });
    expect(
      (
        within(disabledDialog).getByLabelText(
          'Langue de l’e-mail',
        ) as HTMLSelectElement
      ).disabled,
    ).toBe(true);
    expect(
      (
        within(disabledDialog).getByRole('button', {
          name: 'Ajouter l’accès',
        }) as HTMLButtonElement
      ).disabled,
    ).toBe(true);
    await user.click(
      within(disabledDialog).getByRole('button', { name: 'Ajouter l’accès' }),
    );
    expect(apiPost).toHaveBeenCalledTimes(1);
  });

  it('disables only the busy row language selector and resend button while resending', async () => {
    const user = userEvent.setup();
    const first = buildInvitation({
      id: 205,
      full_name: 'Kenji Sato',
      first_name: 'Kenji',
      last_name: 'Sato',
      email: 'kenji.sato@example.test',
      status: 'expired',
      email_language: 'ja',
      can_resend: true,
    });
    const second = buildInvitation({
      id: 206,
      full_name: 'Claire Taylor',
      first_name: 'Claire',
      last_name: 'Taylor',
      email: 'claire.taylor@example.test',
      status: 'expired',
      email_language: 'en',
      can_resend: true,
    });
    mockTeamApi({ invitations: [first, second] });
    let resolveResend: (value: unknown) => void = () => {};
    apiPost.mockReturnValueOnce(new Promise((done) => (resolveResend = done)));

    renderTeam('fr');
    const firstSelect = (await screen.findByLabelText(
      'Langue de l’e-mail pour Kenji SATO',
    )) as HTMLSelectElement;
    const secondSelect = screen.getByLabelText(
      'Langue de l’e-mail pour Claire TAYLOR',
    ) as HTMLSelectElement;
    const firstButton = screen.getByRole('button', {
      name: 'Renvoyer l’invitation à Kenji SATO',
    });

    await user.click(firstButton);

    expect(firstSelect.disabled).toBe(true);
    expect(firstButton.getAttribute('aria-disabled')).toBe('true');
    expect(firstButton.getAttribute('aria-busy')).toBe('true');
    expect(firstButton.textContent).toBe('Renvoi...');
    expect(secondSelect.disabled).toBe(false);

    // Clicking while busy does not start a second request.
    await user.click(firstButton);
    expect(apiPost).toHaveBeenCalledTimes(1);

    resolveResend({
      invitation: {
        ...first,
        status: 'pending',
        expires_at: '2026-12-29T10:00:00Z',
        can_resend: false,
      },
      server_time: '2026-12-28T10:00:05Z',
    });
    await waitFor(() =>
      expect(
        screen.queryByLabelText('Langue de l’e-mail pour Kenji SATO'),
      ).toBeNull(),
    );
  });
});
