import {
  useCallback,
  useDeferredValue,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react';

import {
  CheckCircle2,
  ChevronLeft,
  ChevronRight,
  CircleOff,
  FilterX,
  ListChecks,
  Search,
  X,
} from 'lucide-react';

import { apiGet } from '../api/client';
import { getBoxInventoryCounters } from '../api/boxInventory';
import { getBoxStatusPresentation } from '../boxStatus';
import type { Language, Translator } from '../i18n';
import type {
  BoxActivatePayload,
  BoxDeactivatePayload,
  BoxInitialLocationPayload,
  BoxInventoryBatchQualifyPayload,
  BoxInventoryBatchResult,
  BoxInventoryItem,
  BoxInventoryResponse,
  BoxInventorySelectionItem,
  BoxQualifyPayload,
  ThermalZone,
  UserProfile,
} from '../types';
import { formatDisplayDate } from '../utils/dateFormat';
import { followEntityLink } from '../utils/entityLink';
import { getErrorMessage } from '../utils/errors';
import {
  buildBoxInventoryQuery,
  getDeactivationSuggestionAge,
  getLocalDateInputValue,
  isZeroZeroMeasurement,
  type InventoryMeasurementFilter,
} from '../utils/boxInventory';
import { boxSpeciesPageHref } from '../utils/speciesLinks';
import BoxLifecycleModal, {
  type BoxLifecycleAction,
  type BoxLifecycleSubmission,
} from './BoxLifecycleModal';
import BoxInventoryBatchModal, {
  type BoxInventoryBatchAction,
} from './BoxInventoryBatchModal';
import BoxInventoryRowMenu from './BoxInventoryRowMenu';
import BoxInventorySuggestion from './BoxInventorySuggestion';
import styles from './BoxInventoryAdminSection.module.css';
import BoxTrackingPreview from './BoxTrackingPreview';
import PolypbaseIcon from './PolypbaseIcon';
import SegmentedControl from './SegmentedControl';
import {
  EmptyState,
  InlineError,
  ListRefreshIndicator,
  LoadingState,
  StaleDataBanner,
} from './states';

const INVENTORY_PAGE_SIZE = 24;

type InventoryView = 'all' | 'todo';
type InventoryRowMode = 'all' | 'pending' | 'unlocated';

type InventoryRequestState = {
  key: string;
  response: BoxInventoryResponse | null;
  error: string | null;
};

type InventoryLifecycleState = {
  source: InventoryRowMode;
  requestKey: string;
  action: BoxLifecycleAction;
  box: BoxInventoryItem;
  initialTargetStatus?: 'active' | 'inactive';
};

type InventoryBatchState = {
  requestKey: string;
  action: BoxInventoryBatchAction;
  boxes: BoxInventorySelectionItem[];
};

type BoxInventoryPageResponse = Omit<
  BoxInventoryResponse,
  'summary' | 'filter_options'
> & {
  summary?: BoxInventoryResponse['summary'];
  filter_options: Omit<
    BoxInventoryResponse['filter_options'],
    'creation_years'
  > & {
    creation_years?: number[];
  };
};

type CachedFilterMeta = {
  key: string;
  summary: BoxInventoryResponse['summary'];
  creationYears: number[];
};

type SummaryVersion = {
  organizationId: number | null;
  refreshVersion: number;
};

async function resolveResponseSummary(
  pageResponse: BoxInventoryPageResponse,
): Promise<BoxInventoryResponse['summary']> {
  const inlineSummary = pageResponse.summary;
  const counters =
    inlineSummary?.pending_review_count != null &&
    inlineSummary?.active_without_location_count != null
      ? inlineSummary
      : await getBoxInventoryCounters(pageResponse);
  return {
    pending_review_count: counters.pending_review_count,
    active_without_location_count: counters.active_without_location_count,
    pending_without_location_count:
      inlineSummary?.pending_without_location_count ?? 0,
  };
}

export default function BoxInventoryAdminSection({
  language,
  onAssignLocation,
  onBatchQualify,
  onDeactivate,
  onOpenBox,
  onOpenZone,
  onQualify,
  onReactivate,
  t,
  zones,
  profile,
  onOpenMemberSpecies,
}: {
  language: Language;
  profile: UserProfile | null;
  onOpenMemberSpecies: (speciesId: number) => void;
  onAssignLocation: (
    boxId: number,
    payload: BoxInitialLocationPayload,
  ) => Promise<void>;
  onBatchQualify: (
    payload: BoxInventoryBatchQualifyPayload,
  ) => Promise<BoxInventoryBatchResult>;
  onDeactivate: (boxId: number, payload: BoxDeactivatePayload) => Promise<void>;
  onOpenBox: (boxId: number, code: string) => void;
  onOpenZone: (zoneId: number) => void;
  onQualify: (boxId: number, payload: BoxQualifyPayload) => Promise<void>;
  onReactivate: (boxId: number, payload: BoxActivatePayload) => Promise<void>;
  t: Translator;
  zones: ThermalZone[];
}) {
  const [activeView, setActiveView] = useState<InventoryView>('all');
  const [summary, setSummary] = useState<
    BoxInventoryResponse['summary'] | null
  >(null);
  const [viewAnnouncement, setViewAnnouncement] = useState<string | null>(null);

  // "Toutes les boîtes" state
  const [requestState, setRequestState] =
    useState<InventoryRequestState | null>(null);
  const [lastSuccessful, setLastSuccessful] = useState<{
    response: BoxInventoryResponse;
    loadedAt: Date;
  } | null>(null);
  const [statusFilter, setStatusFilter] = useState('');
  const [locationFilter, setLocationFilter] = useState('');
  const [creationYearFilter, setCreationYearFilter] = useState('');
  const [creationYears, setCreationYears] = useState<number[]>([]);
  const [search, setSearch] = useState('');
  const deferredSearch = useDeferredValue(search.trim());
  const [offset, setOffset] = useState(0);

  // "À traiter" state: status to review (pending_review) + active without location
  const [pendingRequestState, setPendingRequestState] =
    useState<InventoryRequestState | null>(null);
  const [pendingLastSuccessful, setPendingLastSuccessful] = useState<{
    response: BoxInventoryResponse;
    loadedAt: Date;
  } | null>(null);
  const [pendingOffset, setPendingOffset] = useState(0);
  const [pendingRetryCount, setPendingRetryCount] = useState(0);

  const [unlocatedRequestState, setUnlocatedRequestState] =
    useState<InventoryRequestState | null>(null);
  const [unlocatedLastSuccessful, setUnlocatedLastSuccessful] = useState<{
    response: BoxInventoryResponse;
    loadedAt: Date;
  } | null>(null);
  const [unlocatedOffset, setUnlocatedOffset] = useState(0);
  const [unlocatedRetryCount, setUnlocatedRetryCount] = useState(0);

  // Status review aid & batch selection (owned by "À traiter")
  const [measurementFilter, setMeasurementFilter] =
    useState<InventoryMeasurementFilter>('');
  const [ageMonths, setAgeMonths] = useState('6');
  const [initialReferenceDate] = useState(getLocalDateInputValue);
  const [referenceDate, setReferenceDate] = useState(initialReferenceDate);
  const [isQualificationAidOpen, setIsQualificationAidOpen] = useState(false);
  const [isSelectionMode, setIsSelectionMode] = useState(false);
  const [selectedBoxes, setSelectedBoxes] = useState<
    Map<number, BoxInventorySelectionItem>
  >(() => new Map());

  // Shared mutation & refresh state
  const [refreshVersion, setRefreshVersion] = useState(0);
  const [message, setMessage] = useState<string | null>(null);
  const [lifecycleState, setLifecycleState] =
    useState<InventoryLifecycleState | null>(null);
  const [lifecycleError, setLifecycleError] = useState<string | null>(null);
  const [isSaving, setIsSaving] = useState(false);
  const [batchState, setBatchState] = useState<InventoryBatchState | null>(
    null,
  );
  const [batchResult, setBatchResult] =
    useState<BoxInventoryBatchResult | null>(null);
  const [batchError, setBatchError] = useState<string | null>(null);
  const [isBatchSaving, setIsBatchSaving] = useState(false);

  const sectionRef = useRef<HTMLElement | null>(null);
  const inventoryHeadingRef = useRef<HTMLHeadingElement | null>(null);
  const searchInputRef = useRef<HTMLInputElement | null>(null);
  const pendingHeadingRef = useRef<HTMLHeadingElement | null>(null);
  const unlocatedHeadingRef = useRef<HTMLHeadingElement | null>(null);
  const filterMetaRef = useRef<CachedFilterMeta | null>(null);
  const summaryVersionRef = useRef<SummaryVersion | null>(null);
  const resolvedPendingRetryRef = useRef(0);
  const resolvedUnlocatedRetryRef = useRef(0);
  const activeViewRef = useRef<InventoryView>(activeView);
  activeViewRef.current = activeView;
  const summaryRef = useRef<BoxInventoryResponse['summary'] | null>(summary);
  summaryRef.current = summary;
  const [pendingFocusTarget, setPendingFocusTarget] = useState<
    'all' | 'pending' | 'unlocated' | null
  >(null);
  const tRef = useRef(t);
  tRef.current = t;

  const activeOrganizationId = profile?.active_organization?.id ?? null;
  const activeZones = useMemo(
    () =>
      zones
        .filter((zone) => zone.is_active)
        .sort((first, second) =>
          first.name.localeCompare(second.name, 'fr', {
            numeric: true,
            sensitivity: 'base',
          }),
        ),
    [zones],
  );

  // Institution-wide counters determine whether "À traiter" is visible.
  // A loading or failed request never overwrites the last confirmed summary.
  const pendingCount = summary?.pending_review_count ?? 0;
  const unlocatedCount = summary?.active_without_location_count ?? 0;
  const actionCount = summary ? pendingCount + unlocatedCount : null;
  const showTodoView =
    activeView === 'todo' || (actionCount !== null && actionCount > 0);
  const isCandidateView = measurementFilter === 'older_than';

  const applySummary = useCallback(
    (nextSummary: BoxInventoryResponse['summary'], version: number) => {
      const previousSummary = summaryRef.current;
      summaryRef.current = nextSummary;
      summaryVersionRef.current = {
        organizationId: activeOrganizationId,
        refreshVersion: version,
      };
      setSummary(nextSummary);

      if (activeViewRef.current !== 'todo') return;

      const nextTotal =
        nextSummary.pending_review_count +
        nextSummary.active_without_location_count;
      if (nextTotal === 0) {
        activeViewRef.current = 'all';
        setActiveView('all');
        setIsSelectionMode(false);
        setSelectedBoxes(new Map());
        setMeasurementFilter('');
        setPendingOffset(0);
        setUnlocatedOffset(0);
        setMessage(null);
        setViewAnnouncement(tRef.current('boxInventoryTodoCompletedNotice'));
        setPendingFocusTarget('all');
        return;
      }

      if (
        previousSummary &&
        previousSummary.pending_review_count > 0 &&
        nextSummary.pending_review_count === 0 &&
        nextSummary.active_without_location_count > 0
      ) {
        setIsSelectionMode(false);
        setSelectedBoxes(new Map());
        setMeasurementFilter('');
        setPendingOffset(0);
        setPendingFocusTarget('unlocated');
      } else if (
        previousSummary &&
        previousSummary.active_without_location_count > 0 &&
        nextSummary.active_without_location_count === 0 &&
        nextSummary.pending_review_count > 0
      ) {
        setUnlocatedOffset(0);
        setPendingFocusTarget('pending');
      }
    },
    [activeOrganizationId],
  );

  useEffect(() => {
    if (!pendingFocusTarget || lifecycleState !== null || batchState !== null) {
      return;
    }
    const active = document.activeElement;
    const canMoveFocus =
      active === null ||
      active === document.body ||
      !active.isConnected ||
      Boolean(sectionRef.current?.contains(active));
    if (canMoveFocus) {
      if (pendingFocusTarget === 'all') {
        (searchInputRef.current ?? inventoryHeadingRef.current)?.focus({
          preventScroll: true,
        });
      } else if (pendingFocusTarget === 'pending') {
        (pendingHeadingRef.current ?? inventoryHeadingRef.current)?.focus({
          preventScroll: true,
        });
      } else {
        (unlocatedHeadingRef.current ?? inventoryHeadingRef.current)?.focus({
          preventScroll: true,
        });
      }
    }
    setPendingFocusTarget(null);
  }, [batchState, lifecycleState, pendingFocusTarget]);

  // "Toutes les boîtes" query
  const allFilters = {
    ageMonths: '6',
    creationYear: creationYearFilter,
    location: locationFilter,
    measurementFilter: '' as InventoryMeasurementFilter,
    referenceDate: initialReferenceDate,
    search: deferredSearch,
    status: statusFilter,
  };
  const filterQuery = buildBoxInventoryQuery(allFilters);
  const query = buildBoxInventoryQuery(allFilters, {
    limit: INVENTORY_PAGE_SIZE,
    offset,
  });
  // SECURITY: Scope cached per-filter metadata to the active organization so
  // pagination can never reuse another institution's counters or year options.
  const filterMetaKey = JSON.stringify([
    activeOrganizationId,
    filterQuery,
    refreshVersion,
  ]);
  const allRequestKey = JSON.stringify(['all', query, refreshVersion]);
  // Deferred search must not make the previous scope actionable in the urgent render.
  const isCurrentAllRequest =
    requestState?.key === allRequestKey && search.trim() === deferredSearch;
  const response = isCurrentAllRequest ? requestState.response : null;
  const loadError = isCurrentAllRequest ? requestState.error : null;
  const isLoading = !response && !loadError;
  const displayedResponse = response ?? lastSuccessful?.response ?? null;
  const isRefreshingList = isLoading && displayedResponse !== null;
  const canActOnAll = response !== null;

  // "À traiter" Group 1 (status=pending_review) query
  const pendingQuery = buildBoxInventoryQuery(
    {
      ageMonths,
      creationYear: '',
      location: '',
      measurementFilter,
      referenceDate,
      search: '',
      status: 'pending_review',
    },
    { limit: INVENTORY_PAGE_SIZE, offset: pendingOffset },
  );
  const pendingRequestKey = JSON.stringify([
    'pending',
    pendingQuery,
    refreshVersion,
    pendingRetryCount,
  ]);
  const isCurrentPendingRequest =
    pendingRequestState?.key === pendingRequestKey;
  const pendingResponse = isCurrentPendingRequest
    ? pendingRequestState.response
    : null;
  const pendingLoadError = isCurrentPendingRequest
    ? pendingRequestState.error
    : null;
  const isPendingLoading = !pendingResponse && !pendingLoadError;
  const pendingDisplayedResponse =
    pendingResponse ?? pendingLastSuccessful?.response ?? null;
  const isRefreshingPending =
    isPendingLoading && pendingDisplayedResponse !== null;
  const canActOnPending = pendingResponse !== null;

  // "À traiter" Group 2 (status=active&location=none) query
  const unlocatedQuery = buildBoxInventoryQuery(
    {
      ageMonths: '6',
      creationYear: '',
      location: 'none',
      measurementFilter: '',
      referenceDate: '',
      search: '',
      status: 'active',
    },
    { limit: INVENTORY_PAGE_SIZE, offset: unlocatedOffset },
  );
  const unlocatedRequestKey = JSON.stringify([
    'unlocated',
    unlocatedQuery,
    refreshVersion,
    unlocatedRetryCount,
  ]);
  const isCurrentUnlocatedRequest =
    unlocatedRequestState?.key === unlocatedRequestKey;
  const unlocatedResponse = isCurrentUnlocatedRequest
    ? unlocatedRequestState.response
    : null;
  const unlocatedLoadError = isCurrentUnlocatedRequest
    ? unlocatedRequestState.error
    : null;
  const isUnlocatedLoading = !unlocatedResponse && !unlocatedLoadError;
  const unlocatedDisplayedResponse =
    unlocatedResponse ?? unlocatedLastSuccessful?.response ?? null;
  const isRefreshingUnlocated =
    isUnlocatedLoading && unlocatedDisplayedResponse !== null;
  const canActOnUnlocated = unlocatedResponse !== null;

  // Fetch "Toutes les boîtes" when active
  useEffect(() => {
    if (activeView !== 'all') return;
    let isCurrent = true;
    // PERF: Reuse summary and creation years across pages of the same filter
    // state so pagination skips repeated institution-wide aggregates.
    const cachedMeta =
      filterMetaRef.current?.key === filterMetaKey
        ? filterMetaRef.current
        : null;
    const requestUrl = cachedMeta
      ? `/api/admin/box-inventory/?${query}&include_meta=0`
      : `/api/admin/box-inventory/?${query}`;
    void apiGet<BoxInventoryPageResponse>(requestUrl)
      .then(async (nextResponse) => {
        if (!isCurrent) return;
        if (
          offset > 0 &&
          nextResponse.results.length === 0 &&
          nextResponse.count > 0
        ) {
          const lastOffset =
            Math.floor((nextResponse.count - 1) / INVENTORY_PAGE_SIZE) *
            INVENTORY_PAGE_SIZE;
          setOffset(lastOffset);
          return;
        }
        let nextSummary: BoxInventoryResponse['summary'];
        let nextCreationYears: number[];
        if (cachedMeta) {
          nextSummary = nextResponse.summary ?? cachedMeta.summary;
          nextCreationYears =
            nextResponse.filter_options.creation_years ??
            cachedMeta.creationYears;
        } else {
          nextSummary = await resolveResponseSummary(nextResponse);
          if (!isCurrent) return;
          nextCreationYears = nextResponse.filter_options.creation_years ?? [];
          filterMetaRef.current = {
            key: filterMetaKey,
            summary: nextSummary,
            creationYears: nextCreationYears,
          };
          setCreationYears(nextCreationYears);
          applySummary(nextSummary, refreshVersion);
        }
        const enrichedResponse: BoxInventoryResponse = {
          ...nextResponse,
          summary: nextSummary,
          filter_options: {
            ...nextResponse.filter_options,
            creation_years: nextCreationYears,
          },
        };
        setLastSuccessful({
          response: enrichedResponse,
          loadedAt: new Date(),
        });
        setRequestState({
          key: allRequestKey,
          response: enrichedResponse,
          error: null,
        });
      })
      .catch((requestError) => {
        if (isCurrent) {
          setRequestState({
            key: allRequestKey,
            response: null,
            error: getErrorMessage(requestError),
          });
        }
      });

    return () => {
      isCurrent = false;
    };
  }, [
    activeView,
    allRequestKey,
    applySummary,
    filterMetaKey,
    offset,
    query,
    refreshVersion,
  ]);

  // Fetch "À traiter" Group 1 (status to review) when active and needed
  const shouldFetchPending = activeView === 'todo' && pendingCount > 0;
  useEffect(() => {
    if (!shouldFetchPending) return;
    let isCurrent = true;
    const isRetry = pendingRetryCount !== resolvedPendingRetryRef.current;
    const hasFreshSummary =
      !isRetry &&
      summaryVersionRef.current?.organizationId === activeOrganizationId &&
      summaryVersionRef.current?.refreshVersion === refreshVersion;
    const requestUrl = hasFreshSummary
      ? `/api/admin/box-inventory/?${pendingQuery}&include_meta=0`
      : `/api/admin/box-inventory/?${pendingQuery}`;
    void apiGet<BoxInventoryPageResponse>(requestUrl)
      .then(async (nextResponse) => {
        if (!isCurrent) return;
        resolvedPendingRetryRef.current = pendingRetryCount;
        if (
          pendingOffset > 0 &&
          nextResponse.results.length === 0 &&
          nextResponse.count > 0
        ) {
          const lastOffset =
            Math.floor((nextResponse.count - 1) / INVENTORY_PAGE_SIZE) *
            INVENTORY_PAGE_SIZE;
          setPendingOffset(lastOffset);
          return;
        }
        let nextSummary = summaryRef.current;
        if (!hasFreshSummary || nextResponse.summary) {
          nextSummary = await resolveResponseSummary(nextResponse);
          if (!isCurrent) return;
          applySummary(nextSummary, refreshVersion);
        }
        const enrichedResponse: BoxInventoryResponse = {
          ...nextResponse,
          summary: nextSummary ?? {
            pending_review_count: nextResponse.count,
            active_without_location_count: 0,
            pending_without_location_count: 0,
          },
          filter_options: {
            ...nextResponse.filter_options,
            creation_years:
              nextResponse.filter_options.creation_years ?? creationYears,
          },
        };
        setPendingLastSuccessful({
          response: enrichedResponse,
          loadedAt: new Date(),
        });
        setPendingRequestState({
          key: pendingRequestKey,
          response: enrichedResponse,
          error: null,
        });
      })
      .catch((requestError) => {
        if (isCurrent) {
          setPendingRequestState({
            key: pendingRequestKey,
            response: null,
            error: getErrorMessage(requestError),
          });
        }
      });

    return () => {
      isCurrent = false;
    };
  }, [
    activeOrganizationId,
    applySummary,
    creationYears,
    pendingOffset,
    pendingQuery,
    pendingRequestKey,
    pendingRetryCount,
    refreshVersion,
    shouldFetchPending,
  ]);

  // Fetch "À traiter" Group 2 (active without location) when active and needed
  const shouldFetchUnlocated = activeView === 'todo' && unlocatedCount > 0;
  useEffect(() => {
    if (!shouldFetchUnlocated) return;
    let isCurrent = true;
    const isRetry = unlocatedRetryCount !== resolvedUnlocatedRetryRef.current;
    const hasFreshSummary =
      !isRetry &&
      summaryVersionRef.current?.organizationId === activeOrganizationId &&
      summaryVersionRef.current?.refreshVersion === refreshVersion;
    const requestUrl = hasFreshSummary
      ? `/api/admin/box-inventory/?${unlocatedQuery}&include_meta=0`
      : `/api/admin/box-inventory/?${unlocatedQuery}`;
    void apiGet<BoxInventoryPageResponse>(requestUrl)
      .then(async (nextResponse) => {
        if (!isCurrent) return;
        resolvedUnlocatedRetryRef.current = unlocatedRetryCount;
        if (
          unlocatedOffset > 0 &&
          nextResponse.results.length === 0 &&
          nextResponse.count > 0
        ) {
          const lastOffset =
            Math.floor((nextResponse.count - 1) / INVENTORY_PAGE_SIZE) *
            INVENTORY_PAGE_SIZE;
          setUnlocatedOffset(lastOffset);
          return;
        }
        let nextSummary = summaryRef.current;
        if (!hasFreshSummary || nextResponse.summary) {
          nextSummary = await resolveResponseSummary(nextResponse);
          if (!isCurrent) return;
          applySummary(nextSummary, refreshVersion);
        }
        const enrichedResponse: BoxInventoryResponse = {
          ...nextResponse,
          summary: nextSummary ?? {
            pending_review_count: 0,
            active_without_location_count: nextResponse.count,
            pending_without_location_count: 0,
          },
          filter_options: {
            ...nextResponse.filter_options,
            creation_years:
              nextResponse.filter_options.creation_years ?? creationYears,
          },
        };
        setUnlocatedLastSuccessful({
          response: enrichedResponse,
          loadedAt: new Date(),
        });
        setUnlocatedRequestState({
          key: unlocatedRequestKey,
          response: enrichedResponse,
          error: null,
        });
      })
      .catch((requestError) => {
        if (isCurrent) {
          setUnlocatedRequestState({
            key: unlocatedRequestKey,
            response: null,
            error: getErrorMessage(requestError),
          });
        }
      });

    return () => {
      isCurrent = false;
    };
  }, [
    activeOrganizationId,
    applySummary,
    creationYears,
    refreshVersion,
    shouldFetchUnlocated,
    unlocatedOffset,
    unlocatedQuery,
    unlocatedRequestKey,
    unlocatedRetryCount,
  ]);

  function clearSelectionAfterFilterChange() {
    setLifecycleState(null);
    setBatchState(null);
    setBatchResult(null);
    if (selectedBoxes.size > 0) {
      setSelectedBoxes(new Map());
      setMessage(t('boxInventorySelectionClearedByFilters'));
    } else {
      setMessage(null);
    }
  }

  function handleViewChange(nextView: InventoryView) {
    if (nextView === activeView) return;
    setLifecycleState(null);
    setBatchState(null);
    setBatchResult(null);
    setMessage(null);
    setViewAnnouncement(null);
    if (nextView === 'all') {
      setIsSelectionMode(false);
      setSelectedBoxes(new Map());
    }
    setActiveView(nextView);
  }

  function updateStatusFilter(value: string) {
    setLifecycleState(null);
    setMessage(null);
    setStatusFilter(value);
    setOffset(0);
  }

  function updateLocationFilter(value: string) {
    setLifecycleState(null);
    setMessage(null);
    setLocationFilter(value);
    setOffset(0);
  }

  function updateCreationYearFilter(value: string) {
    setLifecycleState(null);
    setMessage(null);
    setCreationYearFilter(value);
    setOffset(0);
  }

  function resetAllFilters() {
    setLifecycleState(null);
    setMessage(null);
    setStatusFilter('');
    setLocationFilter('');
    setSearch('');
    setCreationYearFilter('');
    setOffset(0);
  }

  function updateMeasurementFilter(value: InventoryMeasurementFilter) {
    clearSelectionAfterFilterChange();
    setMeasurementFilter(value);
    setPendingOffset(0);
  }

  function resetQualificationAidFilters() {
    clearSelectionAfterFilterChange();
    setMeasurementFilter('');
    setAgeMonths('6');
    setReferenceDate(initialReferenceDate);
    setPendingOffset(0);
  }

  function isLifecycleSourceCurrent(state: InventoryLifecycleState): boolean {
    if (state.source === 'all') {
      return state.requestKey === allRequestKey && canActOnAll;
    }
    if (state.source === 'pending') {
      return state.requestKey === pendingRequestKey && canActOnPending;
    }
    return state.requestKey === unlocatedRequestKey && canActOnUnlocated;
  }

  function openLifecycleAction(
    action: BoxLifecycleAction,
    box: BoxInventoryItem,
    initialTargetStatus?: 'active' | 'inactive',
    source: InventoryRowMode = 'all',
    sourceRequestKey: string = allRequestKey,
  ) {
    const canAct =
      source === 'all'
        ? canActOnAll
        : source === 'pending'
          ? canActOnPending
          : canActOnUnlocated;
    if (!canAct) return;
    setLifecycleError(null);
    setMessage(null);
    setLifecycleState({
      source,
      requestKey: sourceRequestKey,
      action,
      box,
      initialTargetStatus,
    });
  }

  function toggleBoxSelection(box: BoxInventoryItem, checked: boolean) {
    if (!canActOnPending || box.status !== 'pending_review') return;
    setSelectedBoxes((current) => {
      const next = new Map(current);
      if (checked) next.set(box.id, toSelectionItem(box));
      else next.delete(box.id);
      return next;
    });
    setMessage(null);
  }

  function openBatchAction(action: BoxInventoryBatchAction) {
    if (!canActOnPending) return;
    const boxes = Array.from(selectedBoxes.values());
    if (!boxes.length) return;
    setBatchError(null);
    setBatchResult(null);
    setBatchState({ requestKey: pendingRequestKey, action, boxes });
  }

  async function handleBatchConfirm() {
    if (
      !canActOnPending ||
      !batchState ||
      batchState.requestKey !== pendingRequestKey ||
      isBatchSaving ||
      batchResult
    )
      return;
    setIsBatchSaving(true);
    setBatchError(null);

    try {
      const result = await onBatchQualify({
        box_ids: batchState.boxes.map((box) => box.id),
        target_status: batchState.action,
        ...(batchState.action === 'inactive'
          ? { reason_missing_from_history: true }
          : {}),
      });
      setBatchResult(result);
      setSelectedBoxes(new Map());
      setIsSelectionMode(false);
      setRefreshVersion((current) => current + 1);
    } catch (requestError) {
      setBatchError(getErrorMessage(requestError));
    } finally {
      setIsBatchSaving(false);
    }
  }

  async function handleLifecycleSubmit(submission: BoxLifecycleSubmission) {
    if (
      !lifecycleState ||
      !isLifecycleSourceCurrent(lifecycleState) ||
      isSaving
    )
      return;
    setIsSaving(true);
    setLifecycleError(null);

    try {
      if (submission.action === 'qualify') {
        await onQualify(lifecycleState.box.id, submission.payload);
      } else if (submission.action === 'deactivate') {
        await onDeactivate(lifecycleState.box.id, submission.payload);
      } else if (submission.action === 'reactivate') {
        await onReactivate(lifecycleState.box.id, submission.payload);
      } else {
        await onAssignLocation(lifecycleState.box.id, submission.payload);
      }
      setSelectedBoxes((current) => {
        if (!current.has(lifecycleState.box.id)) return current;
        const next = new Map(current);
        next.delete(lifecycleState.box.id);
        return next;
      });
      setLifecycleState(null);
      setRefreshVersion((current) => current + 1);
    } catch (requestError) {
      setLifecycleError(getErrorMessage(requestError));
    } finally {
      setIsSaving(false);
    }
  }

  function renderInventoryRows(
    boxes: BoxInventoryItem[],
    {
      rowMode,
      isSelectionMode,
      canActOnInventory,
      activeMeasurementFilter,
      sourceRequestKey,
    }: {
      rowMode: InventoryRowMode;
      isSelectionMode: boolean;
      canActOnInventory: boolean;
      activeMeasurementFilter: InventoryMeasurementFilter;
      sourceRequestKey: string;
    },
  ) {
    return boxes.map((box) => {
      const status = getBoxStatusPresentation(box.status, language);
      const isActiveWithoutLocation =
        box.status === 'active' && box.thermal_zone == null;
      const currentZone =
        box.status === 'inactive' || box.status === 'transferred'
          ? null
          : box.thermal_zone;
      const measurement = box.latest_measurement;
      const isSelected = isSelectionMode && selectedBoxes.has(box.id);
      const measurementAge =
        rowMode === 'pending'
          ? getDeactivationSuggestionAge(
              box.status,
              measurement,
              activeMeasurementFilter,
              referenceDate,
              Number(ageMonths),
            )
          : null;
      const speciesHref = boxSpeciesPageHref(box.species.id, profile);
      const reviewSignal =
        measurementAge == null
          ? null
          : {
              ageMonths: measurementAge,
              zeroZero: isZeroZeroMeasurement(measurement),
            };
      return (
        <article
          className={[
            'box-inventory-row',
            `is-${status.tone}`,
            isSelected ? 'is-selected' : '',
          ]
            .filter(Boolean)
            .join(' ')}
          key={box.id}
          aria-label={`${box.global_code}, ${status.label}`}
        >
          {box.status !== 'active' ? (
            <span className="box-inventory-row-status">
              {box.status === 'pending_review'
                ? t('boxInventoryReviewMarker')
                : status.label}
            </span>
          ) : null}
          {isSelectionMode ? (
            <div
              className="box-inventory-cell box-inventory-selection-cell"
              data-label={t('boxInventoryBatchSelectionColumn')}
            >
              {box.status === 'pending_review' ? (
                <label className="box-inventory-row-selection">
                  <input
                    type="checkbox"
                    disabled={!canActOnInventory}
                    checked={isSelected}
                    aria-label={`${t('boxInventoryBatchSelectBox')} ${box.global_code}`}
                    onChange={(event) =>
                      toggleBoxSelection(box, event.target.checked)
                    }
                  />
                </label>
              ) : null}
            </div>
          ) : null}
          <div
            className="box-inventory-cell box-inventory-identity"
            data-label={t('commonBox')}
          >
            <BoxTrackingPreview
              boxId={box.id}
              code={box.global_code}
              inventoryLink
              speciesName={box.species.scientific_name}
              language={language}
              onOpenBox={onOpenBox}
              t={t}
            />
            {speciesHref ? (
              <a
                className="box-inventory-species box-species-name entity-link"
                href={speciesHref}
                onClick={(event) =>
                  followEntityLink(event, () =>
                    onOpenMemberSpecies(box.species.id),
                  )
                }
              >
                {box.species.scientific_name}
              </a>
            ) : (
              <span className="box-inventory-species">
                {box.species.scientific_name}
              </span>
            )}
          </div>
          {rowMode !== 'unlocated' ? (
            <div
              className="box-inventory-cell box-inventory-location"
              data-label={t('zoneLabel')}
            >
              {currentZone ? (
                <a
                  className="entity-link"
                  href={`/zones/${currentZone.id}`}
                  onClick={(event) => {
                    if (
                      event.button !== 0 ||
                      event.ctrlKey ||
                      event.metaKey ||
                      event.shiftKey ||
                      event.altKey
                    )
                      return;
                    event.preventDefault();
                    onOpenZone(currentZone.id);
                  }}
                >
                  {currentZone.name}
                </a>
              ) : isActiveWithoutLocation ? (
                <button
                  className="box-inventory-assign"
                  type="button"
                  disabled={!canActOnInventory}
                  onClick={() =>
                    openLifecycleAction(
                      'assign',
                      box,
                      undefined,
                      rowMode,
                      sourceRequestKey,
                    )
                  }
                >
                  {t('commonAssignLocation')}
                </button>
              ) : box.status === 'inactive' || box.status === 'transferred' ? (
                box.last_location ? (
                  <span className="box-inventory-last-location">
                    <small>{t('commonLastKnownLocation')}</small>
                    <strong>{box.last_location.thermal_zone.name}</strong>
                  </span>
                ) : (
                  <span className="is-muted">
                    {t('boxInventoryNoHistoricalLocation')}
                  </span>
                )
              ) : (
                <span className="is-muted">{t('noZone')}</span>
              )}
            </div>
          ) : null}
          <div
            className="box-inventory-cell box-inventory-dates"
            data-label={t('boxInventoryDates')}
          >
            <span>
              <small>{t('createdOn')}</small>
              <strong>{formatDisplayDate(box.inventory_created_on)}</strong>
            </span>
            <span>
              <small>{t('commonLatestRecord')}</small>
              <strong>
                {measurement
                  ? formatDisplayDate(measurement.measured_on)
                  : t('boxInventoryNoData')}
              </strong>
            </span>
          </div>
          <div
            className="box-inventory-cell box-inventory-counts"
            data-label={t('commonLatestRecord')}
          >
            {measurement ? (
              <>
                <span>
                  <strong>{measurement.polyp_count}</strong>
                  <small>{t('polyps')}</small>
                </span>
                <span>
                  <strong>{measurement.ephyrae_count}</strong>
                  <small>{t('ephyraeFull')}</small>
                </span>
              </>
            ) : (
              <span className="box-inventory-no-measurement">
                {t('boxInventoryNoMeasurement')}
              </span>
            )}
          </div>
          <div
            className={[
              'box-inventory-cell',
              'box-inventory-actions',
              rowMode !== 'all' ? 'is-direct-action' : '',
            ]
              .filter(Boolean)
              .join(' ')}
            data-label={t('boxInventoryActions')}
          >
            {rowMode === 'pending' ? (
              <button
                className="box-inventory-direct-action"
                type="button"
                disabled={!canActOnInventory}
                onClick={() =>
                  openLifecycleAction(
                    'qualify',
                    box,
                    undefined,
                    'pending',
                    sourceRequestKey,
                  )
                }
              >
                {t('boxLifecycleQualifyTitle')}
              </button>
            ) : rowMode === 'unlocated' ? (
              <button
                className="box-inventory-assign"
                type="button"
                disabled={!canActOnInventory}
                onClick={() =>
                  openLifecycleAction(
                    'assign',
                    box,
                    undefined,
                    'unlocated',
                    sourceRequestKey,
                  )
                }
              >
                {t('commonAssignLocation')}
              </button>
            ) : (
              <BoxInventoryRowMenu
                box={box}
                disabled={!canActOnInventory}
                onAction={(action) =>
                  openLifecycleAction(
                    action,
                    box,
                    undefined,
                    'all',
                    sourceRequestKey,
                  )
                }
                t={t}
              />
            )}
          </div>
          {reviewSignal ? (
            <BoxInventorySuggestion
              ageMonths={reviewSignal.ageMonths}
              onSetInactive={() =>
                openLifecycleAction(
                  'qualify',
                  box,
                  'inactive',
                  'pending',
                  sourceRequestKey,
                )
              }
              thresholdMonths={Number(ageMonths)}
              t={t}
              zeroZero={reviewSignal.zeroZero}
            />
          ) : null}
        </article>
      );
    });
  }

  function renderPagination(
    pageResponse: BoxInventoryResponse,
    currentOffset: number,
    loading: boolean,
    onChangeOffset: (nextOffset: number) => void,
  ) {
    const count = pageResponse.count;
    const start = count ? currentOffset + 1 : 0;
    const end = Math.min(currentOffset + pageResponse.results.length, count);
    const pageNumber = Math.floor(currentOffset / INVENTORY_PAGE_SIZE) + 1;
    const pageCount = Math.max(1, Math.ceil(count / INVENTORY_PAGE_SIZE));
    return (
      <nav
        className="box-inventory-pagination"
        aria-label={t('adminPaginationLabel')}
      >
        <span>
          {start}-{end} {t('boxInventoryOf')} {count}
        </span>
        <div>
          <button
            type="button"
            aria-label={t('adminPreviousPage')}
            title={t('adminPreviousPage')}
            disabled={!pageResponse.previous || loading}
            onClick={() =>
              onChangeOffset(Math.max(0, currentOffset - INVENTORY_PAGE_SIZE))
            }
          >
            <ChevronLeft aria-hidden="true" size={18} />
          </button>
          <strong>
            {t('adminPage')} {pageNumber} / {pageCount}
          </strong>
          <button
            type="button"
            aria-label={t('adminNextPage')}
            title={t('adminNextPage')}
            disabled={!pageResponse.next || loading}
            onClick={() => onChangeOffset(currentOffset + INVENTORY_PAGE_SIZE)}
          >
            <ChevronRight aria-hidden="true" size={18} />
          </button>
        </div>
      </nav>
    );
  }

  const totalCount = displayedResponse?.count ?? 0;
  const hasFilters = Boolean(
    statusFilter || locationFilter || search || creationYearFilter,
  );
  const pendingTotalCount = pendingDisplayedResponse?.count ?? 0;
  const unlocatedTotalCount = unlocatedDisplayedResponse?.count ?? 0;

  return (
    <section
      ref={sectionRef}
      className={`admin-section box-inventory-section ${styles.root}`}
      id="admin-inventory"
      aria-labelledby="admin-inventory-title"
    >
      <h2
        ref={inventoryHeadingRef}
        tabIndex={-1}
        className="sr-only"
        id="admin-inventory-title"
      >
        {t('commonBoxInventory')}
      </h2>
      <p className="sr-only" role="status">
        {viewAnnouncement ?? ''}
      </p>

      {showTodoView ? (
        <div className="box-inventory-view-switch">
          <SegmentedControl<InventoryView>
            label={t('boxInventoryViewSwitchLabel')}
            value={activeView}
            options={[
              { value: 'all', label: t('boxInventoryViewAll') },
              {
                value: 'todo',
                label: t('boxInventoryViewTodo').replace(
                  '{count}',
                  String(actionCount ?? 0),
                ),
              },
            ]}
            onChange={handleViewChange}
          />
        </div>
      ) : null}

      {activeView === 'all' ? (
        <>
          <div className="box-inventory-filters inventory-filters-with-count">
            <label className="box-inventory-search">
              <span>{t('commonSearch')}</span>
              <span className="box-inventory-search-control">
                <Search aria-hidden="true" size={17} />
                <input
                  ref={searchInputRef}
                  type="search"
                  value={search}
                  placeholder={t('boxInventorySearchPlaceholder')}
                  onChange={(event) => {
                    setLifecycleState(null);
                    setMessage(null);
                    setSearch(event.target.value);
                    setOffset(0);
                  }}
                />
              </span>
            </label>

            <label className="box-inventory-status-filter">
              <span>{t('commonStatus')}</span>
              <select
                value={statusFilter}
                onChange={(event) => updateStatusFilter(event.target.value)}
              >
                <option value="">{t('commonAllBoxStatuses')}</option>
                <option value="pending_review">
                  {t('boxInventoryStatusPending')}
                </option>
                <option value="active">{t('commonActiveBoxFilter')}</option>
                <option value="inactive">{t('commonInactiveBoxFilter')}</option>
              </select>
            </label>

            <label className="box-inventory-location-filter">
              <span>{t('zoneLabel')}</span>
              <select
                value={locationFilter}
                onChange={(event) => updateLocationFilter(event.target.value)}
              >
                <option value="">{t('boxInventoryLocationAll')}</option>
                <option value="none">{t('noZone')}</option>
                {activeZones.map((zone) => (
                  <option key={zone.id} value={zone.id}>
                    {zone.name}
                  </option>
                ))}
              </select>
            </label>

            <label className="box-inventory-year-filter">
              <span>{t('boxInventoryCreationYear')}</span>
              <select
                value={creationYearFilter}
                onChange={(event) =>
                  updateCreationYearFilter(event.target.value)
                }
              >
                <option value="">{t('commonAllYears')}</option>
                {creationYears.map((year) => (
                  <option key={year} value={year}>
                    {year}
                  </option>
                ))}
              </select>
            </label>

            <div className="box-inventory-reset-slot">
              {hasFilters ? (
                <button
                  type="button"
                  aria-label={t('overviewResetFilters')}
                  title={t('overviewResetFilters')}
                  onClick={resetAllFilters}
                >
                  <FilterX size={17} aria-hidden="true" />
                </button>
              ) : null}
            </div>

            {response ? (
              <strong className="admin-section-count inventory-filter-count">
                {totalCount} {t('commonBoxCountPlural')}
              </strong>
            ) : null}
          </div>

          {message ? (
            <p className="inline-success box-inventory-feedback">{message}</p>
          ) : null}
          {loadError && displayedResponse && lastSuccessful ? (
            <StaleDataBanner
              className="box-inventory-feedback"
              updatedAt={lastSuccessful.loadedAt}
              onRetry={() => setRefreshVersion((current) => current + 1)}
              focusAfterRetryRef={inventoryHeadingRef}
              t={t}
            />
          ) : loadError ? (
            <InlineError
              className="box-inventory-feedback"
              title={t('boxInventoryLoadErrorTitle')}
              message={loadError}
              retryLabel={t('commonRetry')}
              onRetry={() => setRefreshVersion((current) => current + 1)}
              focusAfterRetryRef={inventoryHeadingRef}
            />
          ) : null}

          <ListRefreshIndicator
            isRefreshing={isRefreshingList}
            label={t('loading')}
            className="box-inventory-list"
          >
            <div className="box-inventory-table-head" aria-hidden="true">
              <span>{t('commonBox')}</span>
              <span>{t('zoneLabel')}</span>
              <span>{t('boxInventoryDates')}</span>
              <span>{t('commonLatestRecord')}</span>
              <span />
            </div>

            {isLoading && !displayedResponse ? (
              <div className="box-inventory-loading">
                <LoadingState
                  isLoading
                  label={t('loading')}
                  shape="row"
                  count={8}
                />
              </div>
            ) : displayedResponse?.results.length ? (
              renderInventoryRows(displayedResponse.results, {
                rowMode: 'all',
                isSelectionMode: false,
                canActOnInventory: canActOnAll,
                activeMeasurementFilter: '',
                sourceRequestKey: allRequestKey,
              })
            ) : response ? (
              hasFilters ? (
                <EmptyState
                  className="box-inventory-empty"
                  variant="filtered"
                  title={t('boxInventoryEmptyTitle')}
                  description={t('boxInventoryEmptyText')}
                  action={{
                    label: t('commonClearFilters'),
                    onClick: resetAllFilters,
                  }}
                />
              ) : (
                <EmptyState
                  className="box-inventory-empty"
                  variant="empty"
                  title={t('boxInventoryNoBoxesTitle')}
                  description={t('boxInventoryNoBoxesText')}
                />
              )
            ) : null}
          </ListRefreshIndicator>

          {displayedResponse && totalCount > 0
            ? renderPagination(displayedResponse, offset, isLoading, setOffset)
            : null}
        </>
      ) : (
        <div className="box-inventory-todo">
          {pendingCount > 0 ? (
            <section
              className="box-inventory-todo-group"
              aria-labelledby="admin-inventory-todo-pending-title"
            >
              <header className="box-inventory-todo-group-header">
                <h3
                  ref={pendingHeadingRef}
                  tabIndex={-1}
                  id="admin-inventory-todo-pending-title"
                >
                  {t('boxInventoryStatusPending')}
                </h3>
                <span className="box-inventory-todo-group-count">
                  {pendingCount}
                </span>
              </header>

              <section
                className="box-inventory-qualification-aid"
                aria-label={t('boxInventoryQualificationAid')}
              >
                <button
                  type="button"
                  className="box-inventory-qualification-toggle"
                  aria-controls="box-inventory-qualification-controls"
                  aria-expanded={isQualificationAidOpen}
                  onClick={() => setIsQualificationAidOpen((isOpen) => !isOpen)}
                >
                  <strong>{t('boxInventoryQualificationAid')}</strong>
                  <PolypbaseIcon
                    name={
                      isQualificationAidOpen ? 'chevron-up' : 'chevron-down'
                    }
                    size={16}
                    strokeWidth={1.8}
                  />
                </button>
                {isQualificationAidOpen ? (
                  <div
                    className="box-inventory-qualification-controls"
                    id="box-inventory-qualification-controls"
                  >
                    <label className="box-inventory-suggestion-switch">
                      <input
                        type="checkbox"
                        role="switch"
                        aria-checked={isCandidateView}
                        checked={isCandidateView}
                        onChange={(event) =>
                          updateMeasurementFilter(
                            event.target.checked ? 'older_than' : '',
                          )
                        }
                      />
                      <span
                        className="box-inventory-switch-track"
                        aria-hidden="true"
                      />
                      <span>{t('boxInventoryAgeSuggestions')}</span>
                    </label>
                    <label
                      className={!isCandidateView ? 'is-disabled' : undefined}
                    >
                      <span>{t('boxInventoryAgeThreshold')}</span>
                      <span className="box-inventory-month-control">
                        <input
                          type="number"
                          min="1"
                          max="1200"
                          disabled={!isCandidateView}
                          value={ageMonths}
                          onChange={(event) => {
                            if (!event.target.value) return;
                            clearSelectionAfterFilterChange();
                            setAgeMonths(
                              String(
                                Math.min(
                                  1200,
                                  Math.max(1, Number(event.target.value)),
                                ),
                              ),
                            );
                            setPendingOffset(0);
                          }}
                        />
                        <small>{t('boxInventoryMonths')}</small>
                      </span>
                    </label>
                    <label
                      className={!isCandidateView ? 'is-disabled' : undefined}
                    >
                      <span>{t('boxInventoryReferenceDate')}</span>
                      <input
                        type="date"
                        disabled={!isCandidateView}
                        value={referenceDate}
                        onChange={(event) => {
                          if (!event.target.value) return;
                          clearSelectionAfterFilterChange();
                          setReferenceDate(event.target.value);
                          setPendingOffset(0);
                        }}
                      />
                    </label>
                    <button
                      type="button"
                      className="box-inventory-aid-mode is-no-measurement"
                      aria-pressed={measurementFilter === 'none'}
                      onClick={() =>
                        updateMeasurementFilter(
                          measurementFilter === 'none' ? '' : 'none',
                        )
                      }
                    >
                      {t('boxInventoryNoMeasurementFilter')}
                    </button>
                  </div>
                ) : null}
              </section>

              {message ? (
                <p className="inline-success box-inventory-feedback">
                  {message}
                </p>
              ) : null}
              {pendingLoadError &&
              pendingDisplayedResponse &&
              pendingLastSuccessful ? (
                <StaleDataBanner
                  className="box-inventory-feedback"
                  updatedAt={pendingLastSuccessful.loadedAt}
                  onRetry={() => setPendingRetryCount((current) => current + 1)}
                  focusAfterRetryRef={pendingHeadingRef}
                  t={t}
                />
              ) : pendingLoadError ? (
                <InlineError
                  className="box-inventory-feedback"
                  title={t('boxInventoryLoadErrorTitle')}
                  message={pendingLoadError}
                  retryLabel={t('commonRetry')}
                  onRetry={() => setPendingRetryCount((current) => current + 1)}
                  focusAfterRetryRef={pendingHeadingRef}
                />
              ) : null}

              {(pendingDisplayedResponse?.results.length ?? 0) > 0 ||
              selectedBoxes.size > 0 ||
              isSelectionMode ? (
                /* biome-ignore lint/a11y/useSemanticElements: Action toolbar groups batch controls, not form fields. */
                <div
                  className="box-inventory-selection-controls"
                  role="group"
                  aria-label={t('boxInventoryBatchSelectionTitle')}
                >
                  <button
                    type="button"
                    className="box-inventory-selection-mode"
                    aria-pressed={isSelectionMode}
                    onClick={() => {
                      setIsSelectionMode((current) => {
                        if (current) setSelectedBoxes(new Map());
                        return !current;
                      });
                      setMessage(null);
                    }}
                  >
                    <ListChecks size={17} aria-hidden="true" />
                    {t(
                      isSelectionMode
                        ? 'boxInventoryExitSelectionMode'
                        : 'boxInventoryEnterSelectionMode',
                    )}
                  </button>
                  {isSelectionMode ? (
                    <>
                      <span
                        className="box-inventory-selection-count"
                        role="status"
                      >
                        <strong>{selectedBoxes.size}</strong>
                        {t(
                          selectedBoxes.size === 1
                            ? 'boxInventoryBatchSelectedOne'
                            : 'boxInventoryBatchSelected',
                        )}
                      </span>
                      {selectedBoxes.size > 0 ? (
                        <>
                          <div className="box-inventory-batch-actions">
                            <button
                              type="button"
                              className="is-active-action"
                              disabled={!canActOnPending}
                              onClick={() => openBatchAction('active')}
                            >
                              <CheckCircle2 aria-hidden="true" size={17} />
                              {t('boxInventoryBatchMakeActive')}
                            </button>
                            <button
                              type="button"
                              className="is-inactive-action"
                              disabled={!canActOnPending}
                              onClick={() => openBatchAction('inactive')}
                            >
                              <CircleOff aria-hidden="true" size={17} />
                              {t('boxInventoryBatchMakeInactive')}
                            </button>
                          </div>
                          <button
                            type="button"
                            className="box-inventory-clear-selection"
                            aria-label={t('boxInventoryBatchClearSelection')}
                            title={t('boxInventoryBatchClearSelection')}
                            onClick={() => setSelectedBoxes(new Map())}
                          >
                            <X aria-hidden="true" size={17} />
                          </button>
                        </>
                      ) : null}
                    </>
                  ) : null}
                </div>
              ) : null}

              <ListRefreshIndicator
                isRefreshing={isRefreshingPending}
                label={t('loading')}
                className={`box-inventory-list is-todo-pending${isSelectionMode ? ' has-selection-column' : ''}`}
              >
                <div className="box-inventory-table-head" aria-hidden="true">
                  {isSelectionMode ? <span /> : null}
                  <span>{t('commonBox')}</span>
                  <span>{t('zoneLabel')}</span>
                  <span>{t('boxInventoryDates')}</span>
                  <span>{t('commonLatestRecord')}</span>
                  <span>{t('boxInventoryActions')}</span>
                </div>

                {isPendingLoading && !pendingDisplayedResponse ? (
                  <div className="box-inventory-loading">
                    <LoadingState
                      isLoading
                      label={t('loading')}
                      shape="row"
                      count={4}
                    />
                  </div>
                ) : pendingDisplayedResponse?.results.length ? (
                  renderInventoryRows(pendingDisplayedResponse.results, {
                    rowMode: 'pending',
                    isSelectionMode,
                    canActOnInventory: canActOnPending,
                    activeMeasurementFilter: measurementFilter,
                    sourceRequestKey: pendingRequestKey,
                  })
                ) : pendingResponse && measurementFilter ? (
                  <EmptyState
                    className="box-inventory-empty"
                    variant="filtered"
                    title={t('boxInventoryEmptyTitle')}
                    description={t('boxInventoryQualificationAidEmptyText')}
                    action={{
                      label: t('commonClearFilters'),
                      onClick: resetQualificationAidFilters,
                    }}
                  />
                ) : null}
              </ListRefreshIndicator>

              {pendingDisplayedResponse &&
              pendingTotalCount > INVENTORY_PAGE_SIZE
                ? renderPagination(
                    pendingDisplayedResponse,
                    pendingOffset,
                    isPendingLoading,
                    setPendingOffset,
                  )
                : null}
            </section>
          ) : null}

          {unlocatedCount > 0 ? (
            <section
              className="box-inventory-todo-group"
              aria-labelledby="admin-inventory-todo-unlocated-title"
            >
              <header className="box-inventory-todo-group-header">
                <h3
                  ref={unlocatedHeadingRef}
                  tabIndex={-1}
                  id="admin-inventory-todo-unlocated-title"
                >
                  {t('boxInventoryActiveWithoutLocation')}
                </h3>
                <span className="box-inventory-todo-group-count is-unlocated">
                  {unlocatedCount}
                </span>
              </header>

              {unlocatedLoadError &&
              unlocatedDisplayedResponse &&
              unlocatedLastSuccessful ? (
                <StaleDataBanner
                  className="box-inventory-feedback"
                  updatedAt={unlocatedLastSuccessful.loadedAt}
                  onRetry={() =>
                    setUnlocatedRetryCount((current) => current + 1)
                  }
                  focusAfterRetryRef={unlocatedHeadingRef}
                  t={t}
                />
              ) : unlocatedLoadError ? (
                <InlineError
                  className="box-inventory-feedback"
                  title={t('boxInventoryLoadErrorTitle')}
                  message={unlocatedLoadError}
                  retryLabel={t('commonRetry')}
                  onRetry={() =>
                    setUnlocatedRetryCount((current) => current + 1)
                  }
                  focusAfterRetryRef={unlocatedHeadingRef}
                />
              ) : null}

              <ListRefreshIndicator
                isRefreshing={isRefreshingUnlocated}
                label={t('loading')}
                className="box-inventory-list is-todo-unlocated"
              >
                <div className="box-inventory-table-head" aria-hidden="true">
                  <span>{t('commonBox')}</span>
                  <span>{t('boxInventoryDates')}</span>
                  <span>{t('commonLatestRecord')}</span>
                  <span>{t('boxInventoryActions')}</span>
                </div>

                {isUnlocatedLoading && !unlocatedDisplayedResponse ? (
                  <div className="box-inventory-loading">
                    <LoadingState
                      isLoading
                      label={t('loading')}
                      shape="row"
                      count={4}
                    />
                  </div>
                ) : unlocatedDisplayedResponse?.results.length ? (
                  renderInventoryRows(unlocatedDisplayedResponse.results, {
                    rowMode: 'unlocated',
                    isSelectionMode: false,
                    canActOnInventory: canActOnUnlocated,
                    activeMeasurementFilter: '',
                    sourceRequestKey: unlocatedRequestKey,
                  })
                ) : null}
              </ListRefreshIndicator>

              {unlocatedDisplayedResponse &&
              unlocatedTotalCount > INVENTORY_PAGE_SIZE
                ? renderPagination(
                    unlocatedDisplayedResponse,
                    unlocatedOffset,
                    isUnlocatedLoading,
                    setUnlocatedOffset,
                  )
                : null}
            </section>
          ) : null}
        </div>
      )}

      {lifecycleState && isLifecycleSourceCurrent(lifecycleState) ? (
        <BoxLifecycleModal
          action={lifecycleState.action}
          box={lifecycleState.box}
          error={lifecycleError}
          initialTargetStatus={lifecycleState.initialTargetStatus}
          isSaving={isSaving}
          onClose={() => {
            if (!isSaving) setLifecycleState(null);
          }}
          onSubmit={handleLifecycleSubmit}
          t={t}
          zones={activeZones}
        />
      ) : null}

      {batchState &&
      (batchResult ||
        (batchState.requestKey === pendingRequestKey && canActOnPending)) ? (
        <BoxInventoryBatchModal
          action={batchState.action}
          error={batchError}
          isSaving={isBatchSaving}
          onClose={() => {
            if (!isBatchSaving) {
              setBatchState(null);
              setBatchResult(null);
              setBatchError(null);
            }
          }}
          onConfirm={handleBatchConfirm}
          result={batchResult}
          selectedBoxes={batchState.boxes}
          t={t}
        />
      ) : null}
    </section>
  );
}

function toSelectionItem(box: BoxInventoryItem): BoxInventorySelectionItem {
  return {
    id: box.id,
    global_code: box.global_code,
    status: 'pending_review',
    has_location: box.thermal_zone !== null,
    species_name: box.species.scientific_name,
  };
}
