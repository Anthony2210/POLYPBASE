import { useCallback, useEffect, useRef, useState } from 'react';
import { apiGet, getOrganizationResourceSignal } from '../api/client';

export function useLocationSheetResource<T>(path: string) {
  const pending = useRef<AbortController | null>(null);
  const [state, setState] = useState<{
    data: T | null;
    error: boolean;
    loading: boolean;
  }>({ data: null, error: false, loading: true });

  const refresh = useCallback(() => {
    pending.current?.abort();
    const request = new AbortController();
    pending.current = request;
    const context = getOrganizationResourceSignal();
    const stop = () => request.abort();
    context.addEventListener('abort', stop, { once: true });
    request.signal.addEventListener(
      'abort',
      () => {
        context.removeEventListener('abort', stop);
      },
      { once: true },
    );
    setState((current) => ({ ...current, error: false, loading: true }));
    void apiGet<T>(path, { signal: request.signal, cache: 'no-store' })
      .then(
        (data) => {
          if (!request.signal.aborted)
            setState({ data, error: false, loading: false });
        },
        () => {
          if (!request.signal.aborted)
            setState((current) => ({
              ...current,
              error: true,
              loading: false,
            }));
        },
      )
      .finally(() => context.removeEventListener('abort', stop));
  }, [path]);

  useEffect(() => {
    refresh();
    return () => pending.current?.abort();
  }, [refresh]);

  return { ...state, refresh };
}
