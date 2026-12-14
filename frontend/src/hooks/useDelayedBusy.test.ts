import { act, renderHook } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { DEFAULT_BUSY_DELAY_MS, useDelayedBusy } from './useDelayedBusy';

describe('useDelayedBusy', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('waits 150 ms before returning true and clears immediately when done', () => {
    vi.useFakeTimers();

    const { result, rerender } = renderHook(
      ({ busy }) => useDelayedBusy(busy),
      { initialProps: { busy: true } },
    );

    expect(DEFAULT_BUSY_DELAY_MS).toBe(150);
    expect(result.current).toBe(false);

    act(() => {
      vi.advanceTimersByTime(149);
    });
    expect(result.current).toBe(false);

    act(() => {
      vi.advanceTimersByTime(1);
    });
    expect(result.current).toBe(true);

    rerender({ busy: false });
    expect(result.current).toBe(false);
  });

  it('never turns true when loading finishes before 150 ms', () => {
    vi.useFakeTimers();

    const { result, rerender } = renderHook(
      ({ busy }) => useDelayedBusy(busy),
      { initialProps: { busy: true } },
    );

    act(() => {
      vi.advanceTimersByTime(100);
    });
    expect(result.current).toBe(false);

    rerender({ busy: false });
    act(() => {
      vi.advanceTimersByTime(200);
    });
    expect(result.current).toBe(false);
  });

  it('shows immediately when delayMs is 0', () => {
    const { result } = renderHook(() => useDelayedBusy(true, 0));
    expect(result.current).toBe(true);
  });
});
