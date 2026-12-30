import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import PersonCard from './PersonCard';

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

it('opens on click and keyboard, shows photo or initials, name, role, institution, and restores focus on Escape and outside click', async () => {
  const user = userEvent.setup();
  render(
    <div>
      <PersonCard
        name="Mina MEMBER"
        initials="MM"
        photoUrl="/api/profile/photo/synthetic/"
        roleLabel="Technicien laboratoire"
        institutionName="Aquarium Démo"
        closeLabel="Fermer"
        inlineBadge
      />
      <button type="button">Outside</button>
    </div>,
  );

  const trigger = screen.getByRole('button', { name: 'Mina MEMBER' });
  expect(trigger.querySelector('img')?.getAttribute('src')).toBe(
    '/api/profile/photo/synthetic/',
  );

  // Open with keyboard and close with Escape: focus returns to trigger.
  await user.tab();
  expect(document.activeElement).toBe(trigger);
  await user.keyboard('{Enter}');
  const dialog = screen.getByRole('dialog', { name: 'Mina MEMBER' });
  expect(dialog.querySelector('img')?.getAttribute('src')).toBe(
    '/api/profile/photo/synthetic/',
  );
  expect(within(dialog).getByText('Technicien laboratoire')).toBeTruthy();
  expect(within(dialog).getByText('Aquarium Démo')).toBeTruthy();

  await user.keyboard('{Escape}');
  expect(screen.queryByRole('dialog')).toBeNull();
  expect(document.activeElement).toBe(trigger);

  // Open on click and dismiss via close button: focus returns to trigger.
  await user.click(trigger);
  await user.click(screen.getByRole('button', { name: 'Fermer' }));
  expect(screen.queryByRole('dialog')).toBeNull();
  expect(document.activeElement).toBe(trigger);

  // Open on click and dismiss on outside click.
  await user.click(trigger);
  expect(screen.getByRole('dialog', { name: 'Mina MEMBER' })).toBeTruthy();
  await user.click(screen.getByRole('button', { name: 'Outside' }));
  expect(screen.queryByRole('dialog')).toBeNull();
});

it('shows initials when photoUrl is null', async () => {
  const user = userEvent.setup();
  render(
    <PersonCard
      name="Alex ADMIN"
      initials="AA"
      photoUrl={null}
      roleLabel="Responsable"
      institutionName="Aquarium Démo"
      closeLabel="Fermer"
      inlineBadge
    />,
  );

  const trigger = screen.getByRole('button', { name: 'Alex ADMIN' });
  expect(trigger.querySelector('img')).toBeNull();
  expect(trigger.textContent).toContain('AA');

  await user.click(trigger);
  const dialog = screen.getByRole('dialog', { name: 'Alex ADMIN' });
  expect(dialog.querySelector('img')).toBeNull();
  expect(within(dialog).getByText('AA')).toBeTruthy();
  expect(within(dialog).getByText('Responsable')).toBeTruthy();
  expect(within(dialog).getByText('Aquarium Démo')).toBeTruthy();
});
