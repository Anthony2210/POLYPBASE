import { useEffect, useState } from 'react';

export const DEFAULT_BUSY_DELAY_MS = 150;

/**
 * Delays showing a busy indicator so fast requests (< 150 ms) do not flicker.
 * Clears immediately as soon as `isBusy` returns to `false`.
 */
export function useDelayedBusy(
  isBusy: boolean,
  delayMs = DEFAULT_BUSY_DELAY_MS,
): boolean {
  const [isVisible, setIsVisible] = useState(isBusy && delayMs <= 0);

  useEffect(() => {
    if (!isBusy) {
      setIsVisible(false);
      return;
    }

    if (delayMs <= 0) {
      setIsVisible(true);
      return;
    }

    const timer = window.setTimeout(() => {
      setIsVisible(true);
    }, delayMs);

    return () => {
      window.clearTimeout(timer);
    };
  }, [isBusy, delayMs]);

  return isBusy && isVisible;
}
