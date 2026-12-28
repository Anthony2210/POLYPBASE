import { type KeyboardEvent, useMemo, useState } from 'react';

import type { Translator } from '../i18n';
import type {
  BoxCreationIntent,
  BoxCreationResolution,
  BoxDetail,
  BoxItem,
  ExportOptions,
  ThermalZone,
  UserProfile,
} from '../types';
import type { BoxCollectionState } from '../utils/boxCollection';
import {
  type BoxSearchFilter,
  type BoxSearchSnapshot,
  DEFAULT_BOX_SEARCH_FILTER,
  filterBoxSearchResults,
  hasBoxSearchSuggestionsQuery,
  isExactBoxMatch,
} from '../utils/boxLookup';
import { userCanCreateBoxes } from '../utils/profilePermissions';
// Keep the legacy pages-layer base rules ahead of BoxSearch.css overrides.
import resultStyles from './BoxSearchResults.module.css';
import searchStyles from './SearchField.module.css';
import './LookupList.module.css';
import BoxSearchFilterControl from './BoxSearchFilterControl';
import BoxSearchStatus from './BoxSearchStatus';
import CreateBoxPanel from './CreateBoxPanel';
import PageLoader from './PageLoader';
import PersonalJournalModal from './PersonalJournalModal';
import PilotageToday from './PilotageToday';
import planningStyles from './PilotageToday.module.css';
import styles from './PilotageView.module.css';
import RecentAccessList from './RecentAccessList';
import SearchField from './SearchField';
import SuggestionList from './SuggestionList';
import TabletQrScanner from './TabletQrScanner';

const PILOTAGE_RESULT_LIMIT = 15;
const PHONE_RESULT_LIMIT = 5;

export default function PilotageView({
  activeOrganizationId,
  boxes,
  boxCollectionStatus,
  onRequestBoxCollection,
  onRetryBoxCollection,
  onResolveBoxCode,
  exportOptions,
  isLoading,
  isCreateBoxOpen,
  isPhoneLayout,
  isOptionsLoading,
  defaultSearchFilter = DEFAULT_BOX_SEARCH_FILTER,
  restoredSearchFilter,
  profile,
  recentBoxes,
  pendingRecentBoxCount = 0,
  search,
  searchResults,
  onCreateBox,
  onResolveBoxCreation,
  isOperationCurrent,
  onCreateBoxOpenChange,
  onRequestOptions,
  t,
  onSearch,
  onSelectBox,
  onSelectSearchResult = onSelectBox,
  onOpenBoxByCode,
  onOpenZone,
  onOpenOverview,
  zones,
}: {
  activeOrganizationId: number | null;
  boxes: BoxItem[];
  boxCollectionStatus: BoxCollectionState['status'];
  onRequestBoxCollection?: () => void;
  onRetryBoxCollection: () => void;
  onResolveBoxCode: (code: string) => Promise<number | null>;
  exportOptions: ExportOptions | null;
  isLoading: boolean;
  isCreateBoxOpen: boolean;
  isPhoneLayout: boolean;
  isOptionsLoading: boolean;
  defaultSearchFilter?: BoxSearchFilter;
  restoredSearchFilter?: BoxSearchFilter;
  profile: UserProfile | null;
  recentBoxes: BoxItem[];
  pendingRecentBoxCount?: number;
  search: string;
  searchResults: BoxItem[];
  onCreateBox: (payload: BoxCreationIntent) => Promise<BoxDetail>;
  onResolveBoxCreation: (requestId: string) => Promise<BoxCreationResolution>;
  isOperationCurrent: () => boolean;
  onCreateBoxOpenChange: (isOpen: boolean) => void;
  onRequestOptions: () => void;
  t: Translator;
  onSearch: (value: string) => void;
  onSelectBox: (id: number) => void;
  onSelectSearchResult?: (id: number, search: BoxSearchSnapshot) => void;
  onOpenBoxByCode: (code: string) => void;
  onOpenZone: (id: number) => void;
  onOpenOverview: () => void;
  zones: ThermalZone[];
}) {
  const hasSearch = Boolean(search.trim());
  const hasSuggestionQuery = hasBoxSearchSuggestionsQuery(search);
  const isBoxCollectionReady = boxCollectionStatus === 'ready';
  const [manualStatusFilter, setManualStatusFilter] =
    useState<BoxSearchFilter | null>(restoredSearchFilter ?? null);
  const statusFilter = manualStatusFilter ?? defaultSearchFilter;
  // A partial collection cannot answer typed search or validate its status filter.
  const filteredResults = useMemo(
    () =>
      hasSearch && isBoxCollectionReady
        ? filterBoxSearchResults(searchResults, statusFilter)
        : [],
    [hasSearch, isBoxCollectionReady, searchResults, statusFilter],
  );
  const [pagination, setPagination] = useState({
    key: `${search}\0${statusFilter}`,
    pages: 1,
  });
  const paginationKey = `${search}\0${statusFilter}`;
  const visiblePages = pagination.key === paginationKey ? pagination.pages : 1;
  const resultLimit =
    visiblePages * (isPhoneLayout ? PHONE_RESULT_LIMIT : PILOTAGE_RESULT_LIMIT);
  const visibleSuggestions = hasSuggestionQuery
    ? filteredResults.slice(0, resultLimit)
    : [];
  const handleLoadMore =
    hasSuggestionQuery && filteredResults.length > visibleSuggestions.length
      ? () => {
          setHighlightedSuggestionIndex(visibleSuggestions.length);
          setPagination({ key: paginationKey, pages: visiblePages + 1 });
        }
      : undefined;
  const [tabletLookupMode, setTabletLookupMode] = useState<'qr' | 'search'>(
    restoredSearchFilter ? 'search' : 'qr',
  );
  const [highlightedSuggestionIndex, setHighlightedSuggestionIndex] =
    useState(0);
  const [isPersonalJournalOpen, setIsPersonalJournalOpen] = useState(false);
  const canCreateBox = userCanCreateBoxes(profile);
  const activeOrganizationName =
    activeOrganizationId == null
      ? null
      : profile?.active_organization?.id === activeOrganizationId
        ? profile.active_organization.name
        : (profile?.organizations?.find(
            (organization) => organization.id === activeOrganizationId,
          )?.name ?? null);
  const emptyMessage = t(
    statusFilter === 'all' ? 'searchNoResults' : 'searchNoFilteredResults',
  );

  function selectSearchResult(id: number) {
    onSelectSearchResult(id, { query: search, filter: statusFilter });
  }

  function selectFirstSuggestion() {
    if (visibleSuggestions.length > 0) {
      const selectedSuggestion =
        visibleSuggestions[highlightedSuggestionIndex] ?? visibleSuggestions[0];
      if (selectedSuggestion) selectSearchResult(selectedSuggestion.id);
      return;
    }
    if (!hasSearch || !isBoxCollectionReady) return;
    const exactMatch = filteredResults.find((box) =>
      isExactBoxMatch(box, search),
    );
    if (exactMatch) selectSearchResult(exactMatch.id);
  }

  function handleStatusChange(value: BoxSearchFilter) {
    setManualStatusFilter(value);
    setHighlightedSuggestionIndex(0);
  }

  function handleSearchChange(value: string) {
    setHighlightedSuggestionIndex(0);
    onSearch(value);
  }

  function highlightSuggestion(index: number) {
    setHighlightedSuggestionIndex(index);
    const prefix = isPhoneLayout ? 'box-suggestion' : 'box-search-result';
    document
      .getElementById(`${prefix}-${visibleSuggestions[index].id}`)
      ?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
  }

  function handleSearchKeyDown(event: KeyboardEvent<HTMLInputElement>) {
    if (event.key === 'Escape') {
      event.preventDefault();
      handleSearchChange('');
      return;
    }
    if (!visibleSuggestions.length) return;

    if (event.key === 'ArrowDown') {
      event.preventDefault();
      highlightSuggestion(
        (highlightedSuggestionIndex + 1) % visibleSuggestions.length,
      );
    } else if (event.key === 'ArrowUp') {
      event.preventDefault();
      highlightSuggestion(
        (highlightedSuggestionIndex - 1 + visibleSuggestions.length) %
          visibleSuggestions.length,
      );
    }
  }

  const resultIdPrefix = isPhoneLayout ? 'box-suggestion' : 'box-search-result';
  const resultListId = isPhoneLayout ? 'box-suggestions' : 'box-search-results';
  const searchFieldProps = {
    activeDescendant: visibleSuggestions[highlightedSuggestionIndex]
      ? `${resultIdPrefix}-${visibleSuggestions[highlightedSuggestionIndex].id}`
      : undefined,
    controls: isPhoneLayout || hasSuggestionQuery ? resultListId : undefined,
    expanded: hasSuggestionQuery,
    labels: {
      label: t('searchOrScan'),
      placeholder: t('searchPlaceholder'),
    },
    value: search,
    onChange: handleSearchChange,
    onFocus: onRequestBoxCollection,
    onKeyDown: handleSearchKeyDown,
    onSubmit: selectFirstSuggestion,
  };

  if (isLoading) {
    return <PageLoader variant="pilotage" label={t('pilotageTitle')} />;
  }

  return (
    <section className={`pilotage-flow ${styles.root}`}>
      <div className="lookup-panel">
        {!isPhoneLayout ? (
          <div className={`pilotage-search-surface ${resultStyles.root}`}>
            <div className="box-search-controls">
              <SearchField
                {...searchFieldProps}
                labels={{
                  label: t('searchOrScan'),
                  placeholder: t('pilotageSearchPlaceholder'),
                }}
                clearLabel={t('searchClear')}
                variant="control-deck"
              />
              <BoxSearchFilterControl
                value={statusFilter}
                onChange={handleStatusChange}
                t={t}
              />
            </div>
            {hasSuggestionQuery && !isBoxCollectionReady ? (
              <BoxSearchStatus
                status={boxCollectionStatus}
                onRetry={onRetryBoxCollection}
                t={t}
              />
            ) : hasSuggestionQuery ? (
              <SuggestionList
                boxes={visibleSuggestions}
                query={search}
                listId={resultListId}
                resultIdPrefix={resultIdPrefix}
                selectedBoxId={
                  visibleSuggestions[highlightedSuggestionIndex]?.id ?? null
                }
                totalCount={filteredResults.length}
                emptyMessage={emptyMessage}
                heading={t('searchResults')}
                isPhoneLayout={false}
                onClear={() => handleSearchChange('')}
                onLoadMore={handleLoadMore}
                onSelectBox={selectSearchResult}
                t={t}
              />
            ) : null}
          </div>
        ) : (
          <>
            <section
              className={`phone-lookup-panel is-${tabletLookupMode}-mode`}
            >
              <div
                className="tablet-lookup-tabs"
                role="tablist"
                aria-label={t('searchOrScan')}
              >
                <button
                  className={tabletLookupMode === 'qr' ? 'is-active' : ''}
                  type="button"
                  role="tab"
                  aria-selected={tabletLookupMode === 'qr'}
                  onClick={() => setTabletLookupMode('qr')}
                >
                  {t('qrCode')}
                </button>
                <button
                  className={tabletLookupMode === 'search' ? 'is-active' : ''}
                  type="button"
                  role="tab"
                  aria-selected={tabletLookupMode === 'search'}
                  onClick={() => setTabletLookupMode('search')}
                >
                  {t('searchTab')}
                </button>
              </div>

              {tabletLookupMode === 'qr' ? (
                <TabletQrScanner
                  boxes={boxes}
                  labels={{
                    found: t('qrScannerFound'),
                    loading: t('qrScannerLoading'),
                    permission: t('qrScannerPermission'),
                    secureContext: t('qrScannerSecureContext'),
                    start: t('qrScannerStart'),
                    stop: t('qrScannerStop'),
                    unsupported: t('qrScannerUnsupported'),
                  }}
                  onResolveBoxCode={onResolveBoxCode}
                  onSelectBox={onSelectBox}
                />
              ) : (
                <div
                  className={`tablet-manual-search box-search-controls ${searchStyles.root}`}
                >
                  <SearchField {...searchFieldProps} />
                  <BoxSearchFilterControl
                    value={statusFilter}
                    onChange={handleStatusChange}
                    t={t}
                  />
                </div>
              )}
            </section>

            <div className={`mobile-suggestion-slot ${resultStyles.root}`}>
              {tabletLookupMode === 'search' &&
              hasSuggestionQuery &&
              !isBoxCollectionReady ? (
                <BoxSearchStatus
                  status={boxCollectionStatus}
                  onRetry={onRetryBoxCollection}
                  t={t}
                />
              ) : tabletLookupMode === 'search' && hasSuggestionQuery ? (
                <SuggestionList
                  boxes={visibleSuggestions}
                  query={search}
                  listId={resultListId}
                  resultIdPrefix={resultIdPrefix}
                  selectedBoxId={
                    visibleSuggestions[highlightedSuggestionIndex]?.id ?? null
                  }
                  totalCount={filteredResults.length}
                  emptyMessage={emptyMessage}
                  heading={t('suggestions')}
                  isPhoneLayout
                  onClear={() => handleSearchChange('')}
                  onLoadMore={handleLoadMore}
                  onSelectBox={selectSearchResult}
                  t={t}
                />
              ) : null}
            </div>
          </>
        )}

        <div className={isPhoneLayout ? undefined : planningStyles.dashboard}>
          {!hasSuggestionQuery || isPhoneLayout ? (
            <RecentAccessList
              boxes={recentBoxes}
              isPhoneLayout={isPhoneLayout}
              onSelectBox={onSelectBox}
              pendingCount={pendingRecentBoxCount}
              t={t}
            />
          ) : null}

          {isPhoneLayout && activeOrganizationId != null ? (
            <div className="phone-journal-action">
              <button
                type="button"
                className="secondary-button"
                onClick={() => setIsPersonalJournalOpen(true)}
              >
                {t('auditJournalTitle')}
              </button>
            </div>
          ) : null}

          {!isPhoneLayout && activeOrganizationId != null ? (
            <PilotageToday
              key={activeOrganizationId}
              activeOrganizationId={activeOrganizationId}
              onOpenBox={onSelectBox}
              onOpenBoxByCode={onOpenBoxByCode}
              onOpenZone={onOpenZone}
              onOpenPersonalJournal={() => setIsPersonalJournalOpen(true)}
              onOpenOverview={onOpenOverview}
              zones={zones}
              t={t}
            />
          ) : null}
        </div>

        <PersonalJournalModal
          activeOrganizationId={activeOrganizationId}
          organizationName={activeOrganizationName}
          isOpen={isPersonalJournalOpen}
          onClose={() => setIsPersonalJournalOpen(false)}
          onOpenBoxByCode={onOpenBoxByCode}
          t={t}
        />

        {canCreateBox ? (
          <CreateBoxPanel
            key={`${profile?.id ?? 'none'}:${activeOrganizationId ?? 'none'}`}
            exportOptions={exportOptions}
            isOpen={isPhoneLayout ? undefined : isCreateBoxOpen}
            isOptionsLoading={isOptionsLoading}
            presentation={isPhoneLayout ? 'inline' : 'modal'}
            profile={profile}
            t={t}
            onCreateBox={onCreateBox}
            onResolveBoxCreation={onResolveBoxCreation}
            isOperationCurrent={isOperationCurrent}
            onOpenChange={isPhoneLayout ? undefined : onCreateBoxOpenChange}
            onRequestOptions={onRequestOptions}
            onSelectBox={onSelectBox}
          />
        ) : null}
      </div>
    </section>
  );
}
