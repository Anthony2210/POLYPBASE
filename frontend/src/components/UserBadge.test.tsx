import { fireEvent, render } from '@testing-library/react';
import { expect, it } from 'vitest';

import UserBadge from './UserBadge';

it('shows initials, a photo when one is given, or a generic icon', () => {
  const { container, rerender } = render(<UserBadge initials="CD" />);
  const badge = container.firstElementChild as HTMLElement;
  expect(badge.getAttribute('aria-hidden')).toBe('true');
  expect(badge.textContent).toBe('CD');

  rerender(<UserBadge initials="CD" imageUrl="/media/avatar.png" />);
  const photo = badge.querySelector('img');
  expect(photo?.getAttribute('src')).toBe('/media/avatar.png');
  expect(photo?.getAttribute('alt')).toBe('');
  expect(badge.textContent).toBe('');

  rerender(<UserBadge initials="" />);
  expect(badge.textContent).toBe('');
  expect(badge.querySelector('svg')).not.toBeNull();
});

it('falls back to initials when the image is unavailable, but tries a new version', () => {
  const { container, rerender } = render(
    <UserBadge initials="CD" imageUrl="/first" />,
  );
  const badge = container.firstElementChild as HTMLElement;
  fireEvent.error(badge.querySelector('img') as HTMLImageElement);
  expect(badge.querySelector('img')).toBeNull();
  expect(badge.textContent).toBe('CD');

  rerender(<UserBadge initials="CD" imageUrl="/replacement" />);
  expect(badge.querySelector('img')?.getAttribute('src')).toBe('/replacement');
});
