import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import type { ProfilePhotoResource } from '../hooks/useProfilePhoto';
import { createTranslator } from '../i18n';
import ProfilePhotoControls from './ProfilePhotoControls';
import { loadProfilePhoto, ProfilePhotoImageError } from './profilePhotoImage';

vi.mock('./profilePhotoImage', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./profilePhotoImage')>()),
  loadProfilePhoto: vi.fn(),
}));

const t = createTranslator('fr');
const photoUrl = '/api/profile/photo/synthetic/';

beforeEach(() => {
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

type PhotoState =
  | { status: 'ready'; url: string | null; visibleToColleagues: boolean }
  | { status: 'loading' | 'error'; url: null; visibleToColleagues: false };

function setup(
  initial: PhotoState = {
    status: 'ready',
    url: null,
    visibleToColleagues: false,
  },
) {
  const user = userEvent.setup();
  const photo: ProfilePhotoResource = {
    ...initial,
    changePhoto: vi.fn().mockResolvedValue(undefined),
    changeVisibility: vi.fn().mockResolvedValue(undefined),
    retryPhoto: vi.fn(),
  };
  function view(resource: ProfilePhotoResource) {
    return (
      <>
        <ProfilePhotoControls
          initials="DR"
          isPhoneLayout={false}
          photo={resource}
          t={t}
        >
          <h2>Demo Researcher</h2>
        </ProfilePhotoControls>
        <button type="button">Outside</button>
      </>
    );
  }
  const { container, rerender } = render(view(photo));
  const input = container.querySelector<HTMLInputElement>('input[type="file"]');
  if (!input) throw new Error('Missing profile photo file input');
  const trigger = screen.getByRole('button', {
    name: 'Gérer la photo de profil',
  });
  return {
    user,
    photo,
    input,
    trigger,
    update: (next: ProfilePhotoResource) => rerender(view(next)),
  };
}

it('uses the initials as the named trigger and offers only Add without a photo', async () => {
  const { user, trigger, input } = setup();
  const openFile = vi.spyOn(input, 'click').mockImplementation(() => {});
  expect(trigger.textContent).toBe('DR');
  expect(screen.queryByRole('button', { name: 'Changer la photo' })).toBeNull();
  await user.tab();
  expect(document.activeElement).toBe(trigger);
  await user.keyboard('{ArrowDown}');
  const menu = screen.getByRole('menu', { name: 'Gérer la photo de profil' });
  const [add] = within(menu).getAllByRole('menuitem');
  expect(within(menu).getAllByRole('menuitem')).toHaveLength(1);
  expect(add.textContent).toBe('Ajouter une photo');
  expect(
    screen.getByText('Visible par les membres de vos structures.'),
  ).toBeTruthy();
  expect(document.activeElement).toBe(add);
  await user.keyboard('{Enter}');
  expect(openFile).toHaveBeenCalledOnce();
  expect(screen.queryByRole('menu')).toBeNull();
  expect(document.activeElement).toBe(trigger);
});

it('offers Change, Hide/Show, and Remove with a photo, and reuses keyboard and pointer dismissal', async () => {
  const { user, trigger, photo, update } = setup({
    status: 'ready',
    url: photoUrl,
    visibleToColleagues: true,
  });
  expect(trigger.querySelector('img')?.getAttribute('src')).toBe(photoUrl);
  await user.click(trigger);
  expect(
    screen.getAllByRole('menuitem').map((item) => item.textContent),
  ).toEqual(['Changer la photo', 'Masquer aux membres', 'Retirer la photo']);
  await user.keyboard('{End}');
  expect(document.activeElement?.textContent).toBe('Retirer la photo');
  await user.keyboard('{Escape}');
  expect(document.activeElement).toBe(trigger);
  expect(screen.queryByRole('menu')).toBeNull();
  await user.click(trigger);
  await user.click(
    screen.getByRole('menuitem', { name: 'Masquer aux membres' }),
  );
  expect(photo.changeVisibility).toHaveBeenCalledWith(false);
  expect(document.activeElement).toBe(trigger);

  update({
    ...photo,
    status: 'ready',
    url: photoUrl,
    visibleToColleagues: false,
  });
  await user.click(trigger);
  expect(
    screen.getAllByRole('menuitem').map((item) => item.textContent),
  ).toEqual(['Changer la photo', 'Afficher aux membres', 'Retirer la photo']);
  await user.click(
    screen.getByRole('menuitem', { name: 'Afficher aux membres' }),
  );
  expect(photo.changeVisibility).toHaveBeenCalledWith(true);

  await user.click(trigger);
  const outside = screen.getByRole('button', { name: 'Outside' });
  await user.click(outside);
  expect(screen.queryByRole('menu')).toBeNull();
  expect(document.activeElement).toBe(outside);
  await user.click(trigger);
  await user.click(screen.getByRole('menuitem', { name: 'Retirer la photo' }));
  expect(photo.changePhoto).toHaveBeenCalledWith(null);
  expect(document.activeElement).toBe(trigger);
  update({
    ...photo,
    status: 'ready',
    url: null,
    visibleToColleagues: false,
  });
  await user.click(trigger);
  expect(
    screen.getAllByRole('menuitem').map((item) => item.textContent),
  ).toEqual(['Ajouter une photo']);
});

it('keeps progress and load errors beside the identity and allows retry without opening an unknown menu', async () => {
  const { user, trigger, photo, update } = setup({
    status: 'loading',
    url: null,
    visibleToColleagues: false,
  });
  expect(screen.getByRole('status').textContent).toBe(
    'Chargement de la photo…',
  );
  expect(trigger.getAttribute('aria-disabled')).toBe('true');
  await user.click(trigger);
  expect(screen.queryByRole('menu')).toBeNull();
  update({
    ...photo,
    status: 'error',
    url: null,
    visibleToColleagues: false,
  });
  expect(screen.getByRole('alert').textContent).toBe(
    'Impossible de charger la photo de profil.',
  );
  await user.click(screen.getByRole('button', { name: 'Réessayer' }));
  expect(photo.retryPhoto).toHaveBeenCalledOnce();
  expect(document.activeElement).toBe(trigger);
  update({
    ...photo,
    status: 'ready',
    url: null,
    visibleToColleagues: false,
  });
  expect(screen.getByRole('alert').textContent).toBe('');
  expect(screen.getByRole('status').textContent).toBe('');
  expect(screen.queryByText('Chargement de la photo…')).toBeNull();
  expect(
    screen.queryByText('Impossible de charger la photo de profil.'),
  ).toBeNull();
  await user.click(trigger);
  expect(
    screen.getByRole('menuitem', { name: 'Ajouter une photo' }),
  ).toBeTruthy();
});

it('announces a rejected file and leaves focus on the badge for another attempt', async () => {
  const { user, trigger, input } = setup();
  vi.mocked(loadProfilePhoto).mockRejectedValueOnce(
    new ProfilePhotoImageError('unreadable'),
  );
  await user.upload(
    input,
    new File(['broken'], 'synthetic.png', { type: 'image/png' }),
  );
  expect(screen.getByRole('alert').textContent).toBe(
    'Impossible de lire cette image. Choisissez un autre fichier.',
  );
  expect(document.activeElement).toBe(trigger);
  expect(trigger.getAttribute('aria-disabled')).toBeNull();
});

it.each([
  [
    'fr',
    'Visible par les membres de vos structures.',
    'Masquer aux membres',
    'Afficher aux membres',
  ],
  [
    'en',
    'Visible to members of your institutions.',
    'Hide from members',
    'Show to members',
  ],
  [
    'ja',
    '所属する機関のメンバーに表示されます。',
    'メンバーから隠す',
    'メンバーに表示',
  ],
] as const)(
  'renders localized photo visibility notice and menu items in %s',
  async (language, notice, hideLabel, showLabel) => {
    const user = userEvent.setup();
    const translator = createTranslator(language);
    const basePhoto: ProfilePhotoResource = {
      status: 'ready',
      url: null,
      visibleToColleagues: false,
      changePhoto: vi.fn().mockResolvedValue(undefined),
      changeVisibility: vi.fn().mockResolvedValue(undefined),
      retryPhoto: vi.fn(),
    };
    const { rerender } = render(
      <ProfilePhotoControls
        initials="DR"
        isPhoneLayout={false}
        photo={basePhoto}
        t={translator}
      >
        <h2>Demo Researcher</h2>
      </ProfilePhotoControls>,
    );
    const trigger = screen.getByRole('button', {
      name: translator('profilePhotoMenuLabel'),
    });
    await user.click(trigger);
    expect(screen.getByText(notice)).toBeTruthy();
    await user.keyboard('{Escape}');

    rerender(
      <ProfilePhotoControls
        initials="DR"
        isPhoneLayout={false}
        photo={{ ...basePhoto, url: photoUrl, visibleToColleagues: true }}
        t={translator}
      >
        <h2>Demo Researcher</h2>
      </ProfilePhotoControls>,
    );
    await user.click(trigger);
    expect(screen.getByRole('menuitem', { name: hideLabel })).toBeTruthy();
    await user.keyboard('{Escape}');

    rerender(
      <ProfilePhotoControls
        initials="DR"
        isPhoneLayout={false}
        photo={{ ...basePhoto, url: photoUrl, visibleToColleagues: false }}
        t={translator}
      >
        <h2>Demo Researcher</h2>
      </ProfilePhotoControls>,
    );
    await user.click(trigger);
    expect(screen.getByRole('menuitem', { name: showLabel })).toBeTruthy();
  },
);
