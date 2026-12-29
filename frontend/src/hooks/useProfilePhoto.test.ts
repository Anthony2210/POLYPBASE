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
    .mockResolvedValueOnce(Response.json({ url: first }))
    .mockResolvedValueOnce(Response.json({ url: replacement }))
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

  const jpeg = new Blob(['jpeg'], { type: 'image/jpeg' });
  await act(() => result.current.changePhoto(jpeg));
  expect(result.current.url).toBe(replacement);
  expect(fetch).toHaveBeenNthCalledWith(
    2,
    path,
    expect.objectContaining({ method: 'PUT', body: jpeg }),
  );
  await act(() => result.current.changePhoto(null));
  expect(result.current.url).toBeNull();
  expect(fetch).toHaveBeenNthCalledWith(
    3,
    path,
    expect.objectContaining({ method: 'DELETE' }),
  );
  expect(fetch).toHaveBeenCalledTimes(3);
});

it('never publishes a stale mutation after the signed-in account changes', async () => {
  let complete!: (response: Response) => void;
  const fetch = vi
    .fn<typeof globalThis.fetch>()
    .mockResolvedValueOnce(Response.json({ url: first }))
    .mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          complete = resolve;
        }),
    )
    .mockResolvedValueOnce(Response.json({ url: null }));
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
    complete(Response.json({ url: replacement }));
    await pendingWrite;
  });
  expect(result.current.url).toBeNull();
});
