import {
  type KeyboardEvent,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from 'react';

import type { Translator } from '../i18n';
import type { BoxItem } from '../types';
import type { BoxCollectionState } from '../utils/boxCollection';
import {
  type BoxSearchFilter,
  type BoxSearchSnapshot,
  DEFAULT_BOX_SEARCH_FILTER,
  filterBoxes,
  filterBoxSearchResults,
  hasBoxSearchSuggestionsQuery,
  isExactBoxMatch,
} from '../utils/boxLookup';
import BoxSearchFilterControl from './BoxSearchFilterControl';
import BoxSearchStatus from './BoxSearchStatus';
import ModalPortal from './ModalPortal';
import PolypbaseIcon from './PolypbaseIcon';
import SearchField from './SearchField';
import SuggestionList from './SuggestionList';
import TabletQrScanner from './TabletQrScanner';
import styles from './QrSearchModal.module.css';

const PHONE_RESULT_LIMIT = 5;

export default function QrSearchModal({
  boxes,
  boxCollectionStatus,
  onRequestBoxCollection,
  onRetryBoxCollection,
  onResolveBoxCode,
  defaultSearchFilter = DEFAULT_BOX_SEARCH_FILTER,
  initialSearch,
  t,
  onClose,
  onSelectBox,
  onSelectSearchResult = onSelectBox,
}: {
  boxes: BoxItem[];
  boxCollectionStatus: BoxCollectionState['status'];
  onRequestBoxCollection: () => void;
  onRetryBoxCollection: () => void;
  onResolveBoxCode: (code: string) => Promise<number | null>;
  defaultSearchFilter?: BoxSearchFilter;
  initialSearch?: BoxSearchSnapshot;
  t: Translator;
  onClose: () => void;
  onSelectBox: (boxId: number) => void;
  onSelectSearchResult?: (boxId: number, search: BoxSearchSnapshot) => void;
}) {
  const dialogRef = useRef<HTMLElement | null>(null);
  const returnFocusRef = useRef<HTMLElement | null>(null);
  const focusGenerationRef = useRef(0);
  const [query, setQuery] = useState(initialSearch?.query ?? '');
  const [highlightedIndex, setHighlightedIndex] = useState(0);
  const [manualStatusFilter, setManualStatusFilter] =
    useState<BoxSearchFilter | null>(initialSearch?.filter ?? null);
  const statusFilter = manualStatusFilter ?? defaultSearchFilter;
  const isBoxCollectionReady = boxCollectionStatus === 'ready';
  const hasQuery = query.trim() !== '';
  const hasSuggestionQuery = hasBoxSearchSuggestionsQuery(query);
  const paginationKey = `${query}\0${statusFilter}`;
  const [pagination, setPagination] = useState({
    key: paginationKey,
    pages: 1,
  });
  const visiblePages = pagination.key === paginationKey ? pagination.pages : 1;
  const filteredResults = useMemo(
    () =>
      hasQuery && isBoxCollectionReady
        ? filterBoxSearchResults(filterBoxes(boxes, query), statusFilter)
        : [],
    [boxes, hasQuery, isBoxCollectionReady, query, statusFilter],
  );
  const results = hasSuggestionQuery
    ? filteredResults.slice(0, visiblePages * PHONE_RESULT_LIMIT)
    : [];
  const handleLoadMore =
    hasSuggestionQuery && filteredResults.length > results.length
      ? () => {
          setHighlightedIndex(results.length);
          setPagination({ key: paginationKey, pages: visiblePages + 1 });
        }
      : undefined;

  // Scanning needs no list; typing a search does.
  useEffect(() => {
    if (hasQuery) onRequestBoxCollection();
  }, [hasQuery, onRequestBoxCollection]);

  useLayoutEffect(() => {
    if (focusGenerationRef.current === 0) {
      returnFocusRef.current =
        document.activeElement instanceof HTMLElement
          ? document.activeElement
          : null;
    }
    const generation = ++focusGenerationRef.current;
    dialogRef.current
      ?.querySelector<HTMLButtonElement>('.modal-close-button')
      ?.focus();
    return () => {
      // StrictMode replays setup before this runs; do not restore or recapture its opener.
      queueMicrotask(() => {
        if (
          focusGenerationRef.current !== generation ||
          document.activeElement !== document.body
        )
          return;
        if (returnFocusRef.current?.isConnected)
          returnFocusRef.current?.focus({ preventScroll: true });
      });
    };
  }, []);

  useEffect(() => {
    function handleKeyDown(event: globalThis.KeyboardEvent) {
      if (event.key === 'Escape') {
        event.preventDefault();
        onClose();
        return;
      }
      if (event.key !== 'Tab') return;

      const dialog = dialogRef.current;
      if (!dialog) return;
      const focusable = Array.from(
        dialog.querySelectorAll<HTMLElement>(
          ':is(button, input, [tabindex]):not(:disabled):not([tabindex="-1"])',
        ),
      );
      if (!focusable.length) return;

      const first = focusable[0];
      const last = focusable[focusable.length - 1];
      const active = document.activeElement;
      if (event.shiftKey && (active === first || !dialog.contains(active))) {
        event.preventDefault();
        last.focus();
      } else if (
        !event.shiftKey &&
        (active === last || !dialog.contains(active))
      ) {
        event.preventDefault();
        first.focus();
      }
    }

    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [onClose]);

  function selectSearchResult(boxId: number) {
    onSelectSearchResult(boxId, { query, filter: statusFilter });
  }

  function selectHighlightedResult() {
    if (results.length > 0) {
      const selected = results[highlightedIndex] ?? results[0];
      if (selected) selectSearchResult(selected.id);
      return;
    }
    if (!hasQuery || !isBoxCollectionReady) return;
    const exactMatch = filteredResults.find((box) =>
      isExactBoxMatch(box, query),
    );
    if (exactMatch) selectSearchResult(exactMatch.id);
  }

  function handleSearchKeyDown(event: KeyboardEvent<HTMLInputElement>) {
    if (!results.length) return;
    if (event.key === 'ArrowDown') {
      event.preventDefault();
      setHighlightedIndex((current) => (current + 1) % results.length);
    } else if (event.key === 'ArrowUp') {
      event.preventDefault();
      setHighlightedIndex(
        (current) => (current - 1 + results.length) % results.length,
      );
    }
  }

  return (
    <ModalPortal>
      {/* biome-ignore lint/a11y/noStaticElementInteractions: The backdrop is an optional pointer shortcut; the close button and Escape provide keyboard dismissal. */}
      <div
        className={`modal-backdrop qr-search-backdrop ${styles.root}`}
        role="presentation"
        onMouseDown={(event) => {
          if (event.target === event.currentTarget) onClose();
        }}
      >
        <section
          ref={dialogRef}
          className="qr-search-modal"
          role="dialog"
          aria-modal="true"
          aria-labelledby="qr-search-title"
        >
          <header className="qr-search-heading">
            <h2 id="qr-search-title">{t('searchOrScan')}</h2>
            <button
              className="modal-close-button"
              type="button"
              aria-label={t('close')}
              onClick={onClose}
            >
              <PolypbaseIcon name="close" size={18} />
            </button>
          </header>

          <div className="qr-search-content">
            <TabletQrScanner
              autoStart={!initialSearch}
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

            <div className="qr-search-manual">
              <div className="box-search-controls">
                <SearchField
                  activeDescendant={
                    results[highlightedIndex]
                      ? `qr-search-result-${results[highlightedIndex].id}`
                      : undefined
                  }
                  controls={
                    results.length > 0 ? 'qr-search-results' : undefined
                  }
                  expanded={results.length > 0}
                  labels={{
                    label: t('searchOrScan'),
                    placeholder: t('searchPlaceholder'),
                  }}
                  value={query}
                  onChange={(value) => {
                    setQuery(value);
                    setHighlightedIndex(0);
                  }}
                  onFocus={onRequestBoxCollection}
                  onKeyDown={handleSearchKeyDown}
                  onSubmit={selectHighlightedResult}
                />
                <BoxSearchFilterControl
                  value={statusFilter}
                  onChange={(value) => {
                    setManualStatusFilter(value);
                    setHighlightedIndex(0);
                  }}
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
                  boxes={results}
                  query={query}
                  listId="qr-search-results"
                  resultIdPrefix="qr-search-result"
                  selectedBoxId={results[highlightedIndex]?.id ?? null}
                  totalCount={filteredResults.length}
                  emptyMessage={t(
                    statusFilter === 'all'
                      ? 'searchNoResults'
                      : 'searchNoFilteredResults',
                  )}
                  heading={t('suggestions')}
                  isPhoneLayout
                  onLoadMore={handleLoadMore}
                  onSelectBox={selectSearchResult}
                  t={t}
                />
              ) : null}
            </div>
          </div>
        </section>
      </div>
    </ModalPortal>
  );
}
