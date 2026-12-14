import type { MouseEvent } from 'react';

export function followEntityLink(
  event: MouseEvent<HTMLAnchorElement>,
  open: () => void,
) {
  if (
    event.defaultPrevented ||
    event.button !== 0 ||
    event.altKey ||
    event.ctrlKey ||
    event.metaKey ||
    event.shiftKey
  )
    return;
  event.preventDefault();
  open();
}
