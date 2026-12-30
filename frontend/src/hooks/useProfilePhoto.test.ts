import { act, renderHook, waitFor } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';

import { type ProfilePhotoResource, useProfilePhoto } from './useProfilePhoto';

const path = '/api/profile/photo/';
const first = `${path}first/`;
const replacement = `${path}replacement/`;

afterEach(() => vi.unstubAllGlobals());

it('reads only for a signed-in account and publishes successful writes without a refetch', async () => {
  const fetch = vi
    .fn<typeof globalThis.fetch>()
    .mockResolvedValueOnce(
      Response.json({ url: first, visible_to_colleagues: false }),
    )
    .mockResolvedValueOnce(
      Response.json({ url: first, visible_to_colleagues: true }),
    )
    .mockResolvedValueOnce(
      Response.json({ url: replacement, visible_to_colleagues: true }),
    )
    .mockResolvedValueOnce(new Response(null, { status: 204 }));
  vi.stubGlobal('fetch', fetch);
  const { result, rerender } = renderHook<
    ProfilePhotoResource,
    { userId: number | null }
  >(({ userId }) => useProfilePhoto(userId), {
    initialProps: { userId: null },
  });
  expect(fetch).not.toHaveBeenCalled();
  rerender({ userId: 1 });
  await waitFor(() => expect(result.current.url).toBe(first));
  expect(result.current.visibleToColleagues).toBe(false);

  await act(() => result.current.changeVisibility(true));
  expect(result.current.url).toBe(first);
  expect(result.current.visibleToColleagues).toBe(true);
  expect(fetch).toHaveBeenNthCalledWith(
    2,
    path,
    expect.objectContaining({
      method: 'PATCH',
      body: JSON.stringify({ visible_to_colleagues: true }),
    }),
  );

  const jpeg = new Blob(['jpeg'], { type: 'image/jpeg' });
  await act(() => result.current.changePhoto(jpeg));
  expect(result.current.url).toBe(replacement);
  expect(result.current.visibleToColleagues).toBe(true);
  expect(fetch).toHaveBeenNthCalledWith(
    3,
    path,
    expect.objectContaining({ method: 'PUT', body: jpeg }),
  );

  await act(() => result.current.changePhoto(null));
  expect(result.current.url).toBeNull();
  expect(result.current.visibleToColleagues).toBe(false);
  expect(fetch).toHaveBeenNthCalledWith(
    4,
    path,
    expect.objectContaining({ method: 'DELETE' }),
  );
  expect(fetch).toHaveBeenCalledTimes(4);
});

it('never publishes a stale mutation after the signed-in account changes', async () => {
  let complete!: (response: Response) => void;
  const fetch = vi
    .fn<typeof globalThis.fetch>()
    .mockResolvedValueOnce(
      Response.json({ url: first, visible_to_colleagues: true }),
    )
    .mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          complete = resolve;
        }),
    )
    .mockResolvedValueOnce(
      Response.json({ url: null, visible_to_colleagues: false }),
    );
  vi.stubGlobal('fetch', fetch);
  const { result, rerender } = renderHook(useProfilePhoto, { initialProps: 1 });
  await waitFor(() => expect(result.current.url).toBe(first));

  const pendingWrite = result.current.changePhoto(
    new Blob([], { type: 'image/jpeg' }),
  );
  rerender(2);
  expect(result.current.url).toBeNull();
  await waitFor(() => expect(result.current.status).toBe('ready'));
  await act(async () => {
    complete(Response.json({ url: replacement, visible_to_colleagues: true }));
    await pendingWrite;
  });
  expect(result.current.url).toBeNull();
  expect(result.current.visibleToColleagues).toBe(false);
});
