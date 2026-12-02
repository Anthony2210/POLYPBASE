import { act, renderHook, waitFor } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';

import { setActiveOrganizationContext } from '../api/client';
import type { BoxSetpointWeek } from '../types';
import { useTemperatureSetpoints } from './useTemperatureSetpoints';

afterEach(() => {
  setActiveOrganizationContext(null);
  vi.restoreAllMocks();
});

it('warns once when an active setpoint request fails', async () => {
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  const load = vi.fn().mockRejectedValue(new Error('Network failed'));
  const { result } = renderHook(() => useTemperatureSetpoints(7, '', load));

  await waitFor(() => expect(result.current.failed).toBe(true));
  expect(result.current.loading).toBe(false);
  expect(result.current.points).toEqual([]);
  expect(warn.mock.calls).toEqual([
    ['Failed to load box temperature setpoints.'],
  ]);
});

it('does not warn when the loader rejects with an abort error', async () => {
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  const load = vi
    .fn()
    .mockRejectedValue(new DOMException('Aborted', 'AbortError'));
  await act(async () => {
    renderHook(() => useTemperatureSetpoints(7, '', load));
  });

  expect(load).toHaveBeenCalledOnce();
  expect(warn).not.toHaveBeenCalled();
});

it.each(['box change', 'organization change', 'unmount'])(
  'ignores a late failure after a request is canceled by %s',
  async (reason) => {
    setActiveOrganizationContext(1);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    let rejectFirst!: (error: Error) => void;
    const first = new Promise<BoxSetpointWeek[]>((_resolve, reject) => {
      rejectFirst = reject;
    });
    const load = vi
      .fn<(id: number, signal: AbortSignal) => Promise<BoxSetpointWeek[]>>()
      .mockResolvedValue([])
      .mockReturnValueOnce(first);
    const { result, rerender, unmount } = renderHook(
      ({ boxId }) => useTemperatureSetpoints(boxId, '', load),
      { initialProps: { boxId: 7 } },
    );
    const signal = load.mock.calls[0][1];

    if (reason === 'box change') {
      rerender({ boxId: 8 });
    } else if (reason === 'organization change') {
      setActiveOrganizationContext(2);
      rerender({ boxId: 7 });
    } else {
      unmount();
    }
    expect(signal.aborted).toBe(true);
    await act(async () => rejectFirst(new Error('Late network failure')));

    expect(warn).not.toHaveBeenCalled();
    expect(result.current.failed).toBe(false);
    if (reason !== 'unmount') expect(result.current.loading).toBe(false);
  },
);
