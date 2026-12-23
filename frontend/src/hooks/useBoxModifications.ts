import { useCallback, useEffect, useRef, useState } from 'react';

import { apiGet, getOrganizationResourceSignal } from '../api/client';
import type {
  BoxModificationsResponse,
  JournalEntry,
} from '../utils/auditJournal';
import { getErrorMessage } from '../utils/errors';

const BOX_MODIFICATIONS_PAGE_LIMIT = 40;

type ScopedModificationsState = {
  scopeKey: string | null;
  entries: JournalEntry[];
  totalCount: number;
  hasMore: boolean;
  nextCursor: string | null;
  hasLoadedOnce: boolean;
  lastLoadedAt: Date | null;
  isLoading: boolean;
  error: string | null;
  isLoadingMore: boolean;
  loadMoreError: string | null;
};

export type BoxModificationsState = {
  entries: JournalEntry[];
  totalCount: number;
  hasMore: boolean;
  nextCursor: string | null;
  hasLoadedOnce: boolean;
  lastLoadedAt: Date | null;
  isLoading: boolean;
  error: string | null;
  isLoadingMore: boolean;
  loadMoreError: string | null;
  loadMore: () => void;
  retry: () => void;
};

function createEmptyState(
  scopeKey: string | null,
  isLoading: boolean,
): ScopedModificationsState {
  return {
    scopeKey,
    entries: [],
    totalCount: 0,
    hasMore: false,
    nextCursor: null,
    hasLoadedOnce: false,
    lastLoadedAt: null,
    isLoading,
    error: null,
    isLoadingMore: false,
    loadMoreError: null,
  };
}

export function useBoxModifications({
  boxId,
  organizationId,
  enabled,
  refreshToken = 0,
}: {
  boxId: number | null | undefined;
  organizationId: number | null | undefined;
  enabled: boolean;
  refreshToken?: number;
}): BoxModificationsState {
  const organizationSignal = getOrganizationResourceSignal();
  const scopeKey =
    enabled &&
    boxId != null &&
    organizationId != null &&
    !organizationSignal.aborted
      ? `${organizationId}:${boxId}`
      : null;

  const [state, setState] = useState<ScopedModificationsState>(() =>
    createEmptyState(scopeKey, scopeKey != null),
  );
  const [retryToken, setRetryToken] = useState(0);

  const generationRef = useRef(0);
  const scopeKeyRef = useRef<string | null>(scopeKey);
  const loadMoreControllerRef = useRef<AbortController | null>(null);
  const isLoadingMoreRef = useRef(false);

  // biome-ignore lint/correctness/useExhaustiveDependencies: refreshToken and retryToken explicitly reissue the scoped read.
  useEffect(() => {
    loadMoreControllerRef.current?.abort();
    loadMoreControllerRef.current = null;
    isLoadingMoreRef.current = false;

    const scopeChanged = scopeKeyRef.current !== scopeKey;
    scopeKeyRef.current = scopeKey;
    const generation = generationRef.current + 1;
    generationRef.current = generation;

    if (!scopeKey || boxId == null) {
      setState(createEmptyState(null, false));
      return;
    }

    const controller = new AbortController();
    const abortOnOrganizationSwitch = () => {
      controller.abort();
      loadMoreControllerRef.current?.abort();
    };
    organizationSignal.addEventListener('abort', abortOnOrganizationSwitch, {
      once: true,
    });

    setState((current) =>
      scopeChanged || current.scopeKey !== scopeKey
        ? createEmptyState(scopeKey, true)
        : {
            ...current,
            isLoading: true,
            error: null,
            isLoadingMore: false,
            loadMoreError: null,
          },
    );

    const params = new URLSearchParams({
      limit: String(BOX_MODIFICATIONS_PAGE_LIMIT),
    });

    void apiGet<BoxModificationsResponse>(
      `/api/boxes/${boxId}/modifications/?${params.toString()}`,
      { cache: 'no-store', signal: controller.signal },
    )
      .then((response) => {
        if (
          controller.signal.aborted ||
          organizationSignal.aborted ||
          generationRef.current !== generation
        ) {
          return;
        }
        const results = Array.isArray(response.results) ? response.results : [];
        const totalCount =
          typeof response.total_count === 'number'
            ? response.total_count
            : results.length;
        setState({
          scopeKey,
          entries: results,
          totalCount,
          hasMore: Boolean(response.has_more && response.next_cursor),
          nextCursor: response.next_cursor ?? null,
          hasLoadedOnce: true,
          lastLoadedAt: new Date(),
          isLoading: false,
          error: null,
          isLoadingMore: false,
          loadMoreError: null,
        });
      })
      .catch((requestError) => {
        if (
          controller.signal.aborted ||
          organizationSignal.aborted ||
          generationRef.current !== generation
        ) {
          return;
        }
        setState((current) =>
          current.scopeKey === scopeKey
            ? {
                ...current,
                isLoading: false,
                error: getErrorMessage(requestError),
              }
            : current,
        );
      });

    return () => {
      controller.abort();
      organizationSignal.removeEventListener(
        'abort',
        abortOnOrganizationSwitch,
      );
    };
  }, [boxId, organizationSignal, refreshToken, retryToken, scopeKey]);

  // Discard stale scope state immediately on render when switching boxes, institutions, or roles.
  const current =
    state.scopeKey === scopeKey && !organizationSignal.aborted
      ? state
      : createEmptyState(scopeKey, scopeKey != null);

  const loadMore = useCallback(() => {
    if (
      !scopeKey ||
      boxId == null ||
      isLoadingMoreRef.current ||
      !current.hasMore ||
      !current.nextCursor ||
      organizationSignal.aborted
    ) {
      return;
    }
    const cursor = current.nextCursor;
    const generation = generationRef.current;
    const controller = new AbortController();
    loadMoreControllerRef.current?.abort();
    loadMoreControllerRef.current = controller;
    isLoadingMoreRef.current = true;

    const abortOnOrganizationSwitch = () => controller.abort();
    organizationSignal.addEventListener('abort', abortOnOrganizationSwitch, {
      once: true,
    });

    setState((prev) =>
      prev.scopeKey === scopeKey
        ? { ...prev, isLoadingMore: true, loadMoreError: null }
        : prev,
    );

    const params = new URLSearchParams({
      limit: String(BOX_MODIFICATIONS_PAGE_LIMIT),
      cursor,
    });

    void apiGet<BoxModificationsResponse>(
      `/api/boxes/${boxId}/modifications/?${params.toString()}`,
      { cache: 'no-store', signal: controller.signal },
    )
      .then((response) => {
        if (
          controller.signal.aborted ||
          organizationSignal.aborted ||
          generationRef.current !== generation
        ) {
          return;
        }
        const results = Array.isArray(response.results) ? response.results : [];
        const nextCursor =
          response.next_cursor && response.next_cursor !== cursor
            ? response.next_cursor
            : null;
        setState((prev) =>
          prev.scopeKey === scopeKey
            ? {
                ...prev,
                entries: [...prev.entries, ...results],
                totalCount:
                  typeof response.total_count === 'number'
                    ? response.total_count
                    : prev.totalCount,
                hasMore: Boolean(response.has_more && nextCursor),
                nextCursor,
                isLoadingMore: false,
                loadMoreError: null,
              }
            : prev,
        );
      })
      .catch((requestError) => {
        if (
          controller.signal.aborted ||
          organizationSignal.aborted ||
          generationRef.current !== generation
        ) {
          return;
        }
        setState((prev) =>
          prev.scopeKey === scopeKey
            ? {
                ...prev,
                isLoadingMore: false,
                loadMoreError: getErrorMessage(requestError),
              }
            : prev,
        );
      })
      .finally(() => {
        organizationSignal.removeEventListener(
          'abort',
          abortOnOrganizationSwitch,
        );
        if (loadMoreControllerRef.current === controller) {
          loadMoreControllerRef.current = null;
          isLoadingMoreRef.current = false;
        }
      });
  }, [
    boxId,
    current.hasMore,
    current.nextCursor,
    organizationSignal,
    scopeKey,
  ]);

  const retry = useCallback(() => {
    setRetryToken((value) => value + 1);
  }, []);

  return {
    entries: current.entries,
    totalCount: current.totalCount,
    hasMore: current.hasMore,
    nextCursor: current.nextCursor,
    hasLoadedOnce: current.hasLoadedOnce,
    lastLoadedAt: current.lastLoadedAt,
    isLoading: current.isLoading,
    error: current.error,
    isLoadingMore: current.isLoadingMore,
    loadMoreError: current.loadMoreError,
    loadMore,
    retry,
  };
}
