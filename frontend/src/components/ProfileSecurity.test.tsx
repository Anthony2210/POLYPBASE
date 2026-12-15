import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  expect,
  it,
  vi,
} from 'vitest';

import { renderWithLocale } from '../test/renderWithLocale';
import ProfileSecurity from './ProfileSecurity';

const sessionUrl = '/api/profile/sessions/';
const passwordUrl = '/api/profile/password-link/';
const current = {
  id: '00000000-0000-4000-8000-000000000001',
  device: 'desktop',
  browser: 'Firefox',
  os: 'Linux',
  signed_in_at: '2026-03-04T15:15:00Z',
  last_activity_at: '2026-03-04T15:30:00Z',
  current: true,
};
const phone = {
  id: '00000000-0000-4000-8000-000000000002',
  device: 'phone',
  browser: 'Safari',
  os: 'iOS',
  signed_in_at: null,
  last_activity_at: null,
  current: false,
};
const unknown = {
  ...phone,
  id: '00000000-0000-4000-8000-000000000003',
  device: 'unknown',
  browser: null,
  os: null,
};
const closeUrl = `${sessionUrl}${phone.id}/close/`;
const fetchMock = vi.fn<typeof fetch>();
const initialSessions = [current, phone, unknown];

function renderSecurity(
  language: 'en' | 'fr' | 'ja' = 'en',
  email = 'ada@example.test',
  passwordResetTimeoutSeconds?: number,
) {
  renderWithLocale(language, (t) => (
    <ProfileSecurity
      email={email}
      passwordResetTimeoutSeconds={passwordResetTimeoutSeconds}
      t={t}
    />
  ));
  return userEvent.setup();
}

function pendingResponse() {
  let resolve!: (response: Response) => void;
  const promise = new Promise<Response>((complete) => {
    resolve = complete;
  });
  return { promise, resolve };
}

function jsonError(status: number) {
  return Response.json({ detail: 'Untranslated server detail' }, { status });
}

const dialogPrototype = HTMLDialogElement.prototype;
const addedMethods: string[] = [];
beforeAll(() => {
  // JSDOM does not implement native modal opening and closing.
  for (const [name, method] of Object.entries({
    showModal(this: HTMLDialogElement) {
      this.open = true;
    },
    close(this: HTMLDialogElement) {
      this.open = false;
    },
  })) {
    if (name in dialogPrototype) continue;
    Object.defineProperty(dialogPrototype, name, {
      configurable: true,
      value: method,
    });
    addedMethods.push(name);
  }
});
afterAll(() => {
  for (const name of addedMethods)
    Reflect.deleteProperty(dialogPrototype, name);
});

beforeEach(() => {
  fetchMock.mockReset();
  vi.stubGlobal('fetch', fetchMock);
  vi.stubGlobal('matchMedia', () => ({
    matches: false,
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
  }));
  vi.spyOn(document, 'cookie', 'get').mockReturnValue(
    'csrftoken=test-csrf-token',
  );
  window.localStorage.setItem('polypbase.activeOrganizationId', '5');
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  vi.useRealTimers();
  window.localStorage.removeItem('polypbase.activeOrganizationId');
});

it('requests a password link without a body and announces the exact French confirmation', async () => {
  const pending = pendingResponse();
  fetchMock
    .mockResolvedValueOnce(Response.json([]))
    .mockReturnValueOnce(pending.promise);
  const user = renderSecurity('fr');
  expect(
    screen.getByText('Le lien sera envoyé à ada@example.test.'),
  ).toBeTruthy();
  const send = screen.getByRole<HTMLButtonElement>('button', {
    name: 'Recevoir le lien',
  });
  await user.click(send);
  expect(send.disabled).toBe(true);
  const [path, options] = fetchMock.mock.calls[1];
  expect(path).toBe(passwordUrl);
  expect(options).toMatchObject({
    method: 'POST',
    credentials: 'include',
    body: undefined,
  });
  expect(new Headers(options?.headers).get('X-CSRFToken')).toBe(
    'test-csrf-token',
  );
  expect(new Headers(options?.headers).has('X-Organization-Id')).toBe(false);
  pending.resolve(new Response(null, { status: 204 }));
  const confirmation = await screen.findByText(
    'Lien envoyé. Pensez à vérifier vos courriers indésirables.',
  );
  expect(confirmation.getAttribute('role')).toBe('status');
});

it.each([
  [429, 'Too many attempts. Try again later.'],
  [503, 'The link could not be sent. Try again later.'],
] as const)(
  'shows a localized password-link error on %s and permits retry',
  async (status, message) => {
    fetchMock
      .mockResolvedValueOnce(Response.json([]))
      .mockResolvedValueOnce(jsonError(status));
    const user = renderSecurity();
    const send = screen.getByRole<HTMLButtonElement>('button', {
      name: 'Email me the link',
    });
    await user.click(send);
    expect((await screen.findByRole('alert')).textContent).toBe(message);
    expect(send.disabled).toBe(false);
  },
);

it.each([
  ['fr', 3600, 'Lien à usage unique, valable 1 h.'],
  ['fr', 1800, 'Lien à usage unique, valable 30 min.'],
  ['fr', 9000, 'Lien à usage unique, valable 2 h 30.'],
  ['fr', 86400, 'Lien à usage unique, valable 1 jour.'],
  ['fr', 3661, 'Lien à usage unique, valable 1 h 1 min 1 s.'],
  ['en', 9000, 'The single-use link is valid for 2 hrs 30 mins.'],
  ['en', 172800, 'The single-use link is valid for 2 days.'],
  ['ja', 9000, 'リンクは一度だけ使え、有効期限は2時間30分です。'],
  ['ja', 86400, 'リンクは一度だけ使え、有効期限は1日です。'],
] as const)(
  'shows configured validity in %s for %i seconds',
  async (language, seconds, validity) => {
    fetchMock.mockResolvedValueOnce(Response.json([]));
    renderSecurity(language, 'ada@example.test', seconds);
    expect(screen.getByText((text) => text.startsWith(validity))).toBeTruthy();
    await waitFor(() =>
      expect(screen.queryByRole('status', { busy: true })).toBeNull(),
    );
  },
);

it('does not assume a validity when the profile does not include one', async () => {
  fetchMock.mockResolvedValueOnce(Response.json([]));
  renderSecurity('fr');
  expect(
    screen.getByText(
      'Lien à usage unique. Changer votre mot de passe ferme vos autres sessions.',
    ),
  ).toBeTruthy();
  await waitFor(() =>
    expect(screen.queryByRole('status', { busy: true })).toBeNull(),
  );
});

it('keeps session management available when the account has no email', async () => {
  fetchMock.mockResolvedValueOnce(Response.json([]));
  renderSecurity('en', '');
  expect(
    screen.getByRole<HTMLButtonElement>('button', {
      name: 'Email me the link',
    }).disabled,
  ).toBe(true);
  await screen.findByText('No sessions to display.');
  expect(fetchMock).toHaveBeenCalledTimes(1);
});

it('distinguishes a loading list, a read failure, and an empty retry', async () => {
  const pending = pendingResponse();
  fetchMock
    .mockReturnValueOnce(pending.promise)
    .mockResolvedValueOnce(Response.json([]));
  const user = renderSecurity();
  const loading = await screen.findByText('Loading...');
  expect(loading.closest('[role="status"]')?.getAttribute('aria-busy')).toBe(
    'true',
  );
  expect(screen.queryByText('No sessions to display.')).toBeNull();
  pending.resolve(jsonError(503));
  expect((await screen.findByRole('alert')).textContent).toBe(
    'Could not load sessions.',
  );
  await user.click(screen.getByRole('button', { name: 'Retry' }));
  await screen.findByText('No sessions to display.');
  expect(fetchMock.mock.calls.map(([url]) => url)).toEqual([
    sessionUrl,
    sessionUrl,
  ]);
  expect(
    screen.queryByRole('button', { name: 'Sign out other devices' }),
  ).toBeNull();
});

it('renders session details while keeping the current device out of close actions', async () => {
  fetchMock.mockResolvedValueOnce(Response.json(initialSessions));
  renderSecurity();
  const currentLabel = await screen.findByText('This device');
  const currentRow = within(currentLabel.closest('li') as HTMLElement);
  expect(currentRow.getByText('Computer, Firefox on Linux')).toBeTruthy();
  expect(currentLabel.closest('li')?.querySelector('time')?.dateTime).toBe(
    current.signed_in_at,
  );
  expect(currentRow.queryByRole('button')).toBeNull();
  expect(screen.getByText('Session opened before the update')).toBeTruthy();
  expect(
    screen.getAllByRole('button', { name: 'Sign out device' }),
  ).toHaveLength(2);
});

it('shows French sign-out actions without renaming password confirmation', async () => {
  fetchMock.mockResolvedValueOnce(Response.json(initialSessions));
  const user = renderSecurity('fr');
  const devices = await screen.findAllByRole('button', { name: 'Déconnecter' });
  expect(devices).toHaveLength(2);

  await user.click(
    screen.getByRole('button', { name: 'Déconnecter les autres appareils' }),
  );
  const dialog = screen.getByRole('dialog', {
    name: 'Fermer toutes les autres sessions ?',
  });
  expect(within(dialog).getByLabelText('Mot de passe')).toBeTruthy();
  expect(
    within(dialog).getByRole('button', { name: 'Fermer toutes les autres' }),
  ).toBeTruthy();
  expect(fetchMock).toHaveBeenCalledTimes(1);
});

it('uses local calendar dates for activity and omits unavailable session timestamps', async () => {
  vi.setSystemTime(new Date(2026, 11, 15, 20, 15));
  const signedIn = new Date(2026, 11, 14, 8, 41).toISOString();
  const today = new Date(2026, 11, 15, 20, 4).toISOString();
  const yesterday = new Date(2026, 11, 14, 23, 58).toISOString();
  fetchMock.mockResolvedValueOnce(
    Response.json([
      {
        ...current,
        os: 'Windows',
        signed_in_at: signedIn,
        last_activity_at: today,
      },
      { ...phone, signed_in_at: 'invalid' },
      { ...unknown, last_activity_at: yesterday },
    ]),
  );
  renderSecurity('fr');

  const [currentRow, phoneRow, legacyRow] =
    await screen.findAllByRole('listitem');
  expect(currentRow.textContent).toContain('Ordinateur, Firefox sur Windows');
  expect(currentRow.textContent).toContain(
    'Connexion le 14 décembre à 08:41, dernière activité aujourd’hui à 20:04',
  );
  expect(legacyRow.textContent).toContain(
    'Session ouverte avant la mise à jour',
  );
  expect(legacyRow.textContent).toContain('Dernière activité hier à 23:58');
  expect(legacyRow.textContent).not.toMatch(/Connexion|Appareil inconnu|—/);
  expect(legacyRow.querySelector('time')?.dateTime).toBe(yesterday);
  expect(phoneRow.querySelector('time')).toBeNull();
  expect(phoneRow.textContent).not.toMatch(/Connexion|Dernière activité|—/);
});

it('traps focus, cancels without writing, then closes the selected session after password confirmation', async () => {
  fetchMock
    .mockResolvedValueOnce(Response.json(initialSessions))
    .mockResolvedValueOnce(new Response(null, { status: 204 }));
  const user = renderSecurity();
  const opener = (
    await screen.findAllByRole('button', { name: 'Sign out device' })
  )[0];
  await user.click(opener);
  const dialog = screen.getByRole('dialog', {
    name: 'Close the session on “Phone, Safari on iOS”?',
  });
  const input = within(dialog).getByLabelText('Password');
  expect(document.activeElement).toBe(input);
  await user.tab({ shift: true });
  expect(document.activeElement).toBe(
    within(dialog).getByRole('button', { name: 'Close session' }),
  );
  await user.tab();
  expect(document.activeElement).toBe(input);
  await user.keyboard('{Escape}');
  expect(screen.queryByRole('dialog')).toBeNull();
  expect(document.activeElement).toBe(opener);
  expect(fetchMock).toHaveBeenCalledTimes(1);

  await user.click(opener);
  const confirm = screen.getByRole('button', { name: 'Close session' });
  await user.click(confirm);
  expect((await screen.findByRole('alert')).textContent).toBe(
    'Enter your password.',
  );
  expect(fetchMock).toHaveBeenCalledTimes(1);
  await user.type(
    within(screen.getByRole('dialog')).getByLabelText('Password'),
    ' synthetic password ',
  );
  await user.click(confirm);
  await screen.findByText('Session list updated.');
  expect(fetchMock).toHaveBeenLastCalledWith(
    closeUrl,
    expect.objectContaining({
      method: 'POST',
      body: JSON.stringify({ password: ' synthetic password ' }),
    }),
  );
  expect(screen.queryByText('Phone, Safari on iOS')).toBeNull();
  expect(screen.getByText('This device')).toBeTruthy();
  expect(document.activeElement).toBe(
    screen.getByRole('heading', { name: 'My sessions' }),
  );
});

it.each([
  [400, 'Incorrect password.', true],
  [429, 'Too many attempts. Try again later.', false],
] as const)(
  'keeps the dialog open but clears the password on %s',
  async (status, message, invalid) => {
    fetchMock
      .mockResolvedValueOnce(Response.json(initialSessions))
      .mockResolvedValueOnce(jsonError(status));
    const user = renderSecurity();
    await user.click(
      (await screen.findAllByRole('button', { name: 'Sign out device' }))[0],
    );
    const password = within(
      screen.getByRole('dialog'),
    ).getByLabelText<HTMLInputElement>('Password');
    await user.type(password, 'test password');
    await user.click(screen.getByRole('button', { name: 'Close session' }));
    expect((await screen.findByRole('alert')).textContent).toBe(message);
    expect(password.value).toBe('');
    expect(password.getAttribute('aria-invalid')).toBe(invalid ? 'true' : null);
    expect(document.activeElement).toBe(password);
    expect(screen.getByText('Phone, Safari on iOS')).toBeTruthy();
  },
);

it('dismisses the stale target and refreshes the list on 404 without replaying the POST', async () => {
  fetchMock
    .mockResolvedValueOnce(Response.json(initialSessions))
    .mockResolvedValueOnce(jsonError(404))
    .mockResolvedValueOnce(Response.json([current]));
  const user = renderSecurity();
  await user.click(
    (await screen.findAllByRole('button', { name: 'Sign out device' }))[0],
  );
  await user.type(
    within(screen.getByRole('dialog')).getByLabelText('Password'),
    'test password{Enter}',
  );
  expect((await screen.findByRole('alert')).textContent).toBe(
    'This session can no longer be closed.',
  );
  await screen.findByText('This device');
  expect(screen.queryByRole('dialog')).toBeNull();
  expect(screen.queryByText('Phone, Safari on iOS')).toBeNull();
  expect(fetchMock.mock.calls.map(([url]) => url)).toEqual([
    sessionUrl,
    closeUrl,
    sessionUrl,
  ]);
});

it('closes all other sessions with a single confirmed request and preserves the current device', async () => {
  const pending = pendingResponse();
  fetchMock
    .mockResolvedValueOnce(Response.json(initialSessions))
    .mockReturnValueOnce(pending.promise);
  const user = renderSecurity();
  await user.click(
    await screen.findByRole('button', { name: 'Sign out other devices' }),
  );
  const dialog = screen.getByRole('dialog', {
    name: 'Close all other sessions?',
  });
  await user.type(
    within(dialog).getByLabelText('Password'),
    'test password{Enter}',
  );
  const cancel = within(dialog).getByRole<HTMLButtonElement>('button', {
    name: 'Cancel',
  });
  expect(cancel.disabled).toBe(true);
  await user.keyboard('{Escape}{Enter}');
  expect(fetchMock).toHaveBeenCalledTimes(2);
  expect(fetchMock).toHaveBeenLastCalledWith(
    `${sessionUrl}close-others/`,
    expect.objectContaining({
      method: 'POST',
      body: JSON.stringify({ password: 'test password' }),
    }),
  );
  pending.resolve(new Response(null, { status: 204 }));
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  expect(screen.getByText('This device')).toBeTruthy();
  expect(
    screen.queryByRole('button', { name: 'Sign out other devices' }),
  ).toBeNull();
  expect(screen.queryByText('Session opened before the update')).toBeNull();
});
