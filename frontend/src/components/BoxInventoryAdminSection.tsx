import { useDeferredValue, useEffect, useMemo, useRef, useState } from 'react';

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
  getActiveInventoryMeasurementFilter,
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
import sectionStyles from './AdminSection.module.css';
import {
  EmptyState,
  InlineError,
  ListRefreshIndicator,
  LoadingState,
  StaleDataBanner,
} from './states';

const INVENTORY_PAGE_SIZE = 24;
// Keep the inventory shortcuts available for a future reactivation.
const SHOW_INVENTORY_SUMMARY = false;

type InventoryRequestState = {
  key: string;
  response: BoxInventoryResponse | null;
  error: string | null;
};

type InventoryLifecycleState = {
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
  const [requestState, setRequestState] =
    useState<InventoryRequestState | null>(null);
  const [lastSuccessful, setLastSuccessful] = useState<{
    response: BoxInventoryResponse;
    loadedAt: Date;
  } | null>(null);
  const inventoryHeadingRef = useRef<HTMLHeadingElement | null>(null);
  const filterMetaRef = useRef<CachedFilterMeta | null>(null);
  const [statusFilter, setStatusFilter] = useState('');
  const [locationFilter, setLocationFilter] = useState('');
  const [creationYearFilter, setCreationYearFilter] = useState('');
  const [creationYears, setCreationYears] = useState<number[]>([]);
  const [measurementFilter, setMeasurementFilter] =
    useState<InventoryMeasurementFilter>('');
  const [ageMonths, setAgeMonths] = useState('6');
  const [initialReferenceDate] = useState(getLocalDateInputValue);
  const [referenceDate, setReferenceDate] = useState(initialReferenceDate);
  const [isQualificationAidOpen, setIsQualificationAidOpen] = useState(false);
  const [search, setSearch] = useState('');
  const deferredSearch = useDeferredValue(search.trim());
  const [offset, setOffset] = useState(0);
  const [refreshVersion, setRefreshVersion] = useState(0);
  const [message, setMessage] = useState<string | null>(null);
  const [lifecycleState, setLifecycleState] =
    useState<InventoryLifecycleState | null>(null);
  const [lifecycleError, setLifecycleError] = useState<string | null>(null);
  const [isSaving, setIsSaving] = useState(false);
  const [isSelectionMode, setIsSelectionMode] = useState(false);
  const [selectedBoxes, setSelectedBoxes] = useState<
    Map<number, BoxInventorySelectionItem>
  >(() => new Map());
  const [batchState, setBatchState] = useState<InventoryBatchState | null>(
    null,
  );
  const [batchResult, setBatchResult] =
    useState<BoxInventoryBatchResult | null>(null);
  const [batchError, setBatchError] = useState<string | null>(null);
  const [isBatchSaving, setIsBatchSaving] = useState(false);
  const isQualificationWorkflow = statusFilter === 'pending_review';
  const activeMeasurementFilter = getActiveInventoryMeasurementFilter(
    statusFilter,
    measurementFilter,
  );
  const isCandidateView = activeMeasurementFilter === 'older_than';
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
  const filters = {
    ageMonths,
    creationYear: creationYearFilter,
    location: locationFilter,
    measurementFilter: activeMeasurementFilter,
    referenceDate,
    search: deferredSearch,
    status: statusFilter,
  };
  const filterQuery = buildBoxInventoryQuery(filters);
  const query = buildBoxInventoryQuery(filters, {
    limit: INVENTORY_PAGE_SIZE,
    offset,
  });
  const activeOrganizationId = profile?.active_organization?.id ?? null;
  // SECURITY: Scope cached per-filter metadata to the active organization so
  // pagination can never reuse another institution's counters or year options.
  const filterMetaKey = JSON.stringify([
    activeOrganizationId,
    filterQuery,
    refreshVersion,
  ]);
  const requestKey = JSON.stringify([query, refreshVersion]);
  // Deferred search must not make the previous scope actionable in the urgent render.
  const isCurrentRequest =
    requestState?.key === requestKey && search.trim() === deferredSearch;
  const response = isCurrentRequest ? requestState.response : null;
  const loadError = isCurrentRequest ? requestState.error : null;
  const isLoading = !response && !loadError;
  const displayedResponse = response ?? lastSuccessful?.response ?? null;
  const isRefreshingList = isLoading && displayedResponse !== null;
  const canActOnInventory = response !== null;
  const pendingBoxesOnPage = useMemo(
    () =>
      response?.results.filter((box) => box.status === 'pending_review') ?? [],
    [response],
  );
  useEffect(() => {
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
        let summary: BoxInventoryResponse['summary'];
        let nextCreationYears: number[];
        if (cachedMeta) {
          summary = nextResponse.summary ?? cachedMeta.summary;
          nextCreationYears =
            nextResponse.filter_options.creation_years ??
            cachedMeta.creationYears;
        } else {
          const inlineSummary = nextResponse.summary;
          const counters =
            inlineSummary?.pending_review_count != null &&
            inlineSummary?.active_without_location_count != null
              ? inlineSummary
              : await getBoxInventoryCounters(nextResponse);
          if (!isCurrent) return;
          summary = {
            pending_review_count: counters.pending_review_count,
            active_without_location_count:
              counters.active_without_location_count,
            pending_without_location_count:
              inlineSummary?.pending_without_location_count ?? 0,
          };
          nextCreationYears = nextResponse.filter_options.creation_years ?? [];
          filterMetaRef.current = {
            key: filterMetaKey,
            summary,
            creationYears: nextCreationYears,
          };
          setCreationYears(nextCreationYears);
        }
        const enrichedResponse: BoxInventoryResponse = {
          ...nextResponse,
          summary,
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
          key: requestKey,
          response: enrichedResponse,
          error: null,
        });
      })
      .catch((requestError) => {
        if (isCurrent) {
          setRequestState({
            key: requestKey,
            response: null,
            error: getErrorMessage(requestError),
          });
        }
      });

    return () => {
      isCurrent = false;
    };
  }, [filterMetaKey, offset, query, requestKey]);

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

  function updateStatusFilter(value: string) {
    clearSelectionAfterFilterChange();
    setStatusFilter(value);
    setOffset(0);
  }

  function updateLocationFilter(value: string) {
    clearSelectionAfterFilterChange();
    setLocationFilter(value);
    setOffset(0);
  }

  function updateCreationYearFilter(value: string) {
    clearSelectionAfterFilterChange();
    setCreationYearFilter(value);
    setOffset(0);
  }

  function updateMeasurementFilter(value: InventoryMeasurementFilter) {
    clearSelectionAfterFilterChange();
    setMeasurementFilter(value);
    setOffset(0);
  }

  function applySummaryFilter(status: string, location: string) {
    clearSelectionAfterFilterChange();
    setStatusFilter(status);
    setLocationFilter(location);
    setSearch('');
    setCreationYearFilter('');
    setMeasurementFilter('');
    setAgeMonths('6');
    setReferenceDate(initialReferenceDate);
    setOffset(0);
  }

  function openLifecycleAction(
    action: BoxLifecycleAction,
    box: BoxInventoryItem,
    initialTargetStatus?: 'active' | 'inactive',
  ) {
    if (!canActOnInventory) return;
    setLifecycleError(null);
    setMessage(null);
    setLifecycleState({ requestKey, action, box, initialTargetStatus });
  }

  function toggleBoxSelection(box: BoxInventoryItem, checked: boolean) {
    if (!canActOnInventory || box.status !== 'pending_review') return;
    setSelectedBoxes((current) => {
      const next = new Map(current);
      if (checked) next.set(box.id, toSelectionItem(box));
      else next.delete(box.id);
      return next;
    });
    setMessage(null);
  }

  function openBatchAction(action: BoxInventoryBatchAction) {
    if (!canActOnInventory) return;
    const boxes = Array.from(selectedBoxes.values());
    if (!boxes.length) return;
    setBatchError(null);
    setBatchResult(null);
    setBatchState({ requestKey, action, boxes });
  }

  async function handleBatchConfirm() {
    if (
      !canActOnInventory ||
      !batchState ||
      batchState.requestKey !== requestKey ||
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
      !canActOnInventory ||
      !lifecycleState ||
      lifecycleState.requestKey !== requestKey ||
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

  const totalCount = displayedResponse?.count ?? 0;
  const startResult = totalCount ? offset + 1 : 0;
  const endResult = Math.min(
    offset + (displayedResponse?.results.length ?? 0),
    totalCount,
  );
  const currentPage = Math.floor(offset / INVENTORY_PAGE_SIZE) + 1;
  const totalPages = Math.max(1, Math.ceil(totalCount / INVENTORY_PAGE_SIZE));
  const hasFilters = Boolean(
    statusFilter ||
      locationFilter ||
      search ||
      creationYearFilter ||
      activeMeasurementFilter,
  );
  const summaryCards = [
    {
      key: 'pending_review_count',
      label: 'boxInventoryStatusPending',
      status: 'pending_review',
      location: '',
      tone: 'is-soon',
    },
    {
      key: 'active_without_location_count',
      label: 'boxInventoryActiveWithoutLocation',
      status: 'active',
      location: 'none',
      tone: 'is-unlocated',
    },
  ] as const;

  return (
    <section
      className={`admin-section box-inventory-section ${styles.root} ${sectionStyles.root}`}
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
      {SHOW_INVENTORY_SUMMARY ? (
        <div
          className="box-inventory-summary"
          role="group"
          aria-label={t('boxInventorySummary')}
          aria-busy={isLoading}
        >
          {summaryCards.map((card) => {
            const isActive =
              statusFilter === card.status &&
              locationFilter === card.location &&
              !search.trim();
            return (
              <button
                key={card.key}
                type="button"
                className={`${card.tone}${isActive ? ' is-active' : ''}`}
                aria-pressed={isActive}
                onClick={() => applySummaryFilter(card.status, card.location)}
              >
                <span>{t(card.label)}</span>
                <strong>
                  {response?.summary?.[card.key] ??
                    (isLoading ? (
                      <span
                        className="loader-block box-inventory-count-loading"
                        aria-label={t('loading')}
                      />
                    ) : null)}
                </strong>
              </button>
            );
          })}
          <button type="button" disabled className="is-unavailable">
            <span>{t('boxInventorySuspectedInactive')}</span>
            <small>{t('adminWorkInProgress')}</small>
          </button>
        </div>
      ) : null}

      <div className="box-inventory-filters inventory-filters-with-count">
        <label className="box-inventory-search">
          <span>{t('commonSearch')}</span>
          <span className="box-inventory-search-control">
            <Search aria-hidden="true" size={17} />
            <input
              type="search"
              value={search}
              placeholder={t('boxInventorySearchPlaceholder')}
              onChange={(event) => {
                clearSelectionAfterFilterChange();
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
            onChange={(event) => updateCreationYearFilter(event.target.value)}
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
              onClick={() => applySummaryFilter('', '')}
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

      {isQualificationWorkflow ? (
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
              name={isQualificationAidOpen ? 'chevron-up' : 'chevron-down'}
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
              <label className={!isCandidateView ? 'is-disabled' : undefined}>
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
                      setOffset(0);
                    }}
                  />
                  <small>{t('boxInventoryMonths')}</small>
                </span>
              </label>
              <label className={!isCandidateView ? 'is-disabled' : undefined}>
                <span>{t('boxInventoryReferenceDate')}</span>
                <input
                  type="date"
                  disabled={!isCandidateView}
                  value={referenceDate}
                  onChange={(event) => {
                    if (!event.target.value) return;
                    clearSelectionAfterFilterChange();
                    setReferenceDate(event.target.value);
                    setOffset(0);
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
      ) : null}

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
      {pendingBoxesOnPage.length > 0 ||
      selectedBoxes.size > 0 ||
      isSelectionMode ? (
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
              <span className="box-inventory-selection-count" role="status">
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
                      disabled={!canActOnInventory}
                      onClick={() => openBatchAction('active')}
                    >
                      <CheckCircle2 aria-hidden="true" size={17} />
                      {t('boxInventoryBatchMakeActive')}
                    </button>
                    <button
                      type="button"
                      className="is-inactive-action"
                      disabled={!canActOnInventory}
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
        isRefreshing={isRefreshingList}
        label={t('loading')}
        className={`box-inventory-list${isSelectionMode ? ' has-selection-column' : ''}`}
      >
        <div className="box-inventory-table-head" aria-hidden="true">
          {isSelectionMode ? <span /> : null}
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
          displayedResponse.results.map((box) => {
            const status = getBoxStatusPresentation(box.status, language);
            const isActiveWithoutLocation =
              box.status === 'active' && box.thermal_zone == null;
            const currentZone =
              box.status === 'inactive' || box.status === 'transferred'
                ? null
                : box.thermal_zone;
            const measurement = box.latest_measurement;
            const isSelected = selectedBoxes.has(box.id);
            const measurementAge = getDeactivationSuggestionAge(
              box.status,
              measurement,
              activeMeasurementFilter,
              referenceDate,
              Number(ageMonths),
            );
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
                      onClick={() => openLifecycleAction('assign', box)}
                    >
                      {t('commonAssignLocation')}
                    </button>
                  ) : box.status === 'inactive' ||
                    box.status === 'transferred' ? (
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
                <div
                  className="box-inventory-cell box-inventory-dates"
                  data-label={t('boxInventoryDates')}
                >
                  <span>
                    <small>{t('createdOn')}</small>
                    <strong>
                      {formatDisplayDate(box.inventory_created_on)}
                    </strong>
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
                  className="box-inventory-cell box-inventory-actions"
                  data-label={t('boxInventoryActions')}
                >
                  <BoxInventoryRowMenu
                    box={box}
                    disabled={!canActOnInventory}
                    onAction={(action) => openLifecycleAction(action, box)}
                    t={t}
                  />
                </div>
                {reviewSignal ? (
                  <BoxInventorySuggestion
                    ageMonths={reviewSignal.ageMonths}
                    onSetInactive={() =>
                      openLifecycleAction('qualify', box, 'inactive')
                    }
                    thresholdMonths={Number(ageMonths)}
                    t={t}
                    zeroZero={reviewSignal.zeroZero}
                  />
                ) : null}
              </article>
            );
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
                onClick: () => applySummaryFilter('', ''),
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

      {displayedResponse && totalCount > 0 ? (
        <nav
          className="box-inventory-pagination"
          aria-label={t('adminPaginationLabel')}
        >
          <span>
            {startResult}-{endResult} {t('boxInventoryOf')} {totalCount}
          </span>
          <div>
            <button
              type="button"
              aria-label={t('adminPreviousPage')}
              title={t('adminPreviousPage')}
              disabled={!displayedResponse.previous || isLoading}
              onClick={() =>
                setOffset(Math.max(0, offset - INVENTORY_PAGE_SIZE))
              }
            >
              <ChevronLeft aria-hidden="true" size={18} />
            </button>
            <strong>
              {t('adminPage')} {currentPage} / {totalPages}
            </strong>
            <button
              type="button"
              aria-label={t('adminNextPage')}
              title={t('adminNextPage')}
              disabled={!displayedResponse.next || isLoading}
              onClick={() => setOffset(offset + INVENTORY_PAGE_SIZE)}
            >
              <ChevronRight aria-hidden="true" size={18} />
            </button>
          </div>
        </nav>
      ) : null}

      {lifecycleState &&
      lifecycleState.requestKey === requestKey &&
      canActOnInventory ? (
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
        (batchState.requestKey === requestKey && canActOnInventory)) ? (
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
