import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';

import { useBoxSearchResults } from '../hooks/useBoxSearchResults';
import type { Translator } from '../i18n';
import type { BoxItem } from '../types';
import type { BoxCollectionState } from '../utils/boxCollection';
import {
  type BoxSearchFilter,
  type BoxSearchSnapshot,
  DEFAULT_BOX_SEARCH_FILTER,
  filterBoxes,
  filterBoxSearchResults,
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
  searchableBoxes = boxes,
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
  searchableBoxes?: BoxItem[];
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

  const [manualStatusFilter, setManualStatusFilter] =
    useState<BoxSearchFilter | null>(initialSearch?.filter ?? null);
  const statusFilter = manualStatusFilter ?? defaultSearchFilter;
  const filteredResults = useMemo(
    () =>
      query.trim()
        ? filterBoxSearchResults(
            filterBoxes(searchableBoxes, query),
            statusFilter,
          )
        : [],
    [searchableBoxes, query, statusFilter],
  );
  const results = useBoxSearchResults({
    search: { query, filter: statusFilter },
    matches: filteredResults,
    status: boxCollectionStatus,
    pageSize: PHONE_RESULT_LIMIT,
    resultIdPrefix: 'qr-search-result',
    onSelect: selectSearchResult,
  });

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
                    results.selectedId == null
                      ? undefined
                      : `qr-search-result-${results.selectedId}`
                  }
                  controls={
                    results.showResults ? 'qr-search-results' : undefined
                  }
                  expanded={results.showResults}
                  progressLabel={
                    results.showProgress ? t('loading') : undefined
                  }
                  labels={{
                    label: t('searchOrScan'),
                    placeholder: t('searchPlaceholder'),
                  }}
                  value={query}
                  onChange={setQuery}
                  onFocus={onRequestBoxCollection}
                  onKeyDown={results.onKeyDown}
                  onSubmit={results.submit}
                />
                <BoxSearchFilterControl
                  value={statusFilter}
                  onChange={setManualStatusFilter}
                  t={t}
                />
              </div>

              {results.showError ? (
                <BoxSearchStatus
                  status={boxCollectionStatus}
                  onRetry={onRetryBoxCollection}
                  t={t}
                />
              ) : results.showResults ? (
                <SuggestionList
                  boxes={results.visible}
                  query={query}
                  listId="qr-search-results"
                  resultIdPrefix="qr-search-result"
                  selectedBoxId={results.selectedId}
                  totalCount={filteredResults.length}
                  emptyMessage={t(
                    statusFilter === 'all'
                      ? 'searchNoResults'
                      : 'searchNoFilteredResults',
                  )}
                  heading={t('suggestions')}
                  isPhoneLayout
                  onLoadMore={results.loadMore}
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
