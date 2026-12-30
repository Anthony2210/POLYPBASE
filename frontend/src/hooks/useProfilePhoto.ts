import { useCallback, useEffect, useRef, useState } from 'react';

import { apiDelete, apiGet, apiPatch, apiPutBlob } from '../api/client';

const PATH = '/api/profile/photo/';
const requestOptions = {
  skipOrganizationContext: true,
  cache: 'no-store',
} as const;

type PhotoResponse = { url: string | null; visible_to_colleagues: boolean };
type PhotoState =
  | { status: 'loading' | 'error'; url: null; visibleToColleagues: false }
  | { status: 'ready'; url: string | null; visibleToColleagues: boolean };
const loading: PhotoState = {
  status: 'loading',
  url: null,
  visibleToColleagues: false,
};

type AccountRequest = { userId: number; controller: AbortController };

/** Account-wide state shared by the profile and navigation, not by institutions. */
export function useProfilePhoto(userId: number | null) {
  const [result, setResult] = useState<{
    request: AccountRequest;
    photo: PhotoState;
  } | null>(null);
  const current = useRef<AccountRequest | null>(null);

  const loadPhoto = useCallback(() => {
    current.current?.controller.abort();
    if (userId === null) return;
    setResult(null);
    const request = { userId, controller: new AbortController() };
    current.current = request;
    const { signal } = request.controller;
    void apiGet<PhotoResponse>(PATH, { ...requestOptions, signal }).then(
      ({ url, visible_to_colleagues }) => {
        if (!signal.aborted) {
          setResult({
            request,
            photo: {
              status: 'ready',
              url,
              visibleToColleagues: Boolean(url && visible_to_colleagues),
            },
          });
        }
      },
      () => {
        if (!signal.aborted) {
          setResult({
            request,
            photo: { status: 'error', url: null, visibleToColleagues: false },
          });
        }
      },
    );
  }, [userId]);

  useEffect(() => {
    loadPhoto();
    return () => {
      current.current?.controller.abort();
      current.current = null;
    };
  }, [loadPhoto]);

  const photo =
    result &&
    result.request.userId === userId &&
    !result.request.controller.signal.aborted
      ? result.photo
      : loading;

  async function changePhoto(jpeg: Blob | null) {
    const request = current.current;
    if (!request || request.userId !== userId) return;
    const { signal } = request.controller;
    const options = { ...requestOptions, signal };
    let url: string | null = null;
    let visibleToColleagues = false;
    if (jpeg) {
      const response = await apiPutBlob<PhotoResponse>(PATH, jpeg, options);
      url = response.url;
      visibleToColleagues = Boolean(url && response.visible_to_colleagues);
    } else {
      await apiDelete<void>(PATH, options);
    }
    if (!signal.aborted) {
      setResult({
        request,
        photo: { status: 'ready', url, visibleToColleagues },
      });
    }
  }

  async function changeVisibility(visibleToColleagues: boolean) {
    const request = current.current;
    if (!request || request.userId !== userId) return;
    const { signal } = request.controller;
    const options = { ...requestOptions, signal };
    const response = await apiPatch<PhotoResponse>(
      PATH,
      { visible_to_colleagues: visibleToColleagues },
      options,
    );
    if (!signal.aborted) {
      setResult({
        request,
        photo: {
          status: 'ready',
          url: response.url,
          visibleToColleagues: Boolean(
            response.url && response.visible_to_colleagues,
          ),
        },
      });
    }
  }

  return {
    ...photo,
    changePhoto,
    changeVisibility,
    retryPhoto: loadPhoto,
  };
}

export type ProfilePhotoResource = ReturnType<typeof useProfilePhoto>;
