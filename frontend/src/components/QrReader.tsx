import {
  CameraOff,
  CircleAlert,
  CircleCheck,
  Flashlight,
  FlashlightOff,
} from 'lucide-react';
import {
  type RefObject,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from 'react';

import { useBoxSearchResults } from '../hooks/useBoxSearchResults';
import { useDialogFocusTrap } from '../hooks/useDialogFocusTrap';
import { type QrCameraError, useQrCamera } from '../hooks/useQrCamera';
import {
  type QrFoundBox,
  useQrScanResolution,
} from '../hooks/useQrScanResolution';
import type { Translator } from '../i18n';
import type { BoxItem } from '../types';
import type { BoxCollectionState } from '../utils/boxCollection';
import {
  type BoxSearchFilter,
  type BoxSearchSnapshot,
  DEFAULT_BOX_SEARCH_FILTER,
  filterBoxes,
  filterBoxSearchResults,
  getBoxSearchPageSize,
} from '../utils/boxLookup';
import BoxSearchFilterControl from './BoxSearchFilterControl';
import BoxSearchStatus from './BoxSearchStatus';
import ModalPortal from './ModalPortal';
import PolypbaseIcon from './PolypbaseIcon';
import styles from './QrReader.module.css';
import SearchField from './SearchField';
import searchStyles from './SearchField.module.css';
import SuggestionList from './SuggestionList';

type Mode = 'scan' | 'search';

const CAMERA_ERROR_COPY: Record<
  QrCameraError,
  { title: Parameters<Translator>[0]; text: Parameters<Translator>[0] }
> = {
  denied: {
    title: 'qrReaderCameraDeniedTitle',
    text: 'qrReaderCameraDeniedText',
  },
  missing: {
    title: 'qrReaderCameraMissingTitle',
    text: 'qrReaderCameraMissingText',
  },
  busy: { title: 'qrReaderCameraBusyTitle', text: 'qrReaderCameraBusyText' },
  insecure: {
    title: 'qrReaderCameraUnavailableTitle',
    text: 'qrScannerSecureContext',
  },
  unsupported: {
    title: 'qrReaderCameraUnavailableTitle',
    text: 'qrScannerUnsupported',
  },
  failed: {
    title: 'qrReaderCameraUnavailableTitle',
    text: 'qrScannerPermission',
  },
};

const WARNING_COPY = {
  unknown: { title: 'qrReaderUnknownTitle', text: 'qrReaderUnknownText' },
  foreign: { title: 'qrReaderForeignTitle', text: 'qrReaderForeignText' },
  network: { title: 'qrReaderNetworkTitle', text: 'qrReaderNetworkText' },
} as const;

/**
 * The full-screen box reader for tablet and phone: the camera with an aiming
 * frame, and a manual search over the stopped camera. Scanning and search use
 * the same resolution and search logic as Lab Tracking.
 */
export default function QrReader({
  boxes,
  searchableBoxes = boxes,
  recentBoxes,
  boxCollectionStatus,
  onRequestBoxCollection,
  onRetryBoxCollection,
  onResolveBoxCode,
  defaultSearchFilter = DEFAULT_BOX_SEARCH_FILTER,
  initialSearch,
  isPhoneLayout,
  isLeaving = false,
  t,
  onClose,
  onOpenScannedBox,
  onSelectBox,
  onSelectSearchResult,
}: {
  boxes: BoxItem[];
  searchableBoxes?: BoxItem[];
  recentBoxes: BoxItem[];
  boxCollectionStatus: BoxCollectionState['status'];
  onRequestBoxCollection: () => void;
  onRetryBoxCollection: () => void;
  onResolveBoxCode: (code: string) => Promise<number | null>;
  defaultSearchFilter?: BoxSearchFilter;
  initialSearch?: BoxSearchSnapshot;
  isPhoneLayout: boolean;
  /** The box already opened: the reader only shows its result, then leaves. */
  isLeaving?: boolean;
  t: Translator;
  onClose: () => void;
  onOpenScannedBox: (box: QrFoundBox) => void;
  onSelectBox: (boxId: number) => void;
  onSelectSearchResult: (boxId: number, search: BoxSearchSnapshot) => void;
}) {
  const titleId = useId();
  const [mode, setMode] = useState<Mode>(initialSearch ? 'search' : 'scan');
  const previousModeRef = useRef(mode);
  const closeButtonRef = useRef<HTMLButtonElement | null>(null);
  const manualButtonRef = useRef<HTMLButtonElement | null>(null);
  const searchPanelRef = useRef<HTMLDivElement>(null);
  const initialFocusRef = useRef<HTMLElement | null>(null);
  const viewportRef = useRef<HTMLDivElement | null>(null);

  const { feedback, handleDecode, clearFeedback } = useQrScanResolution({
    boxes,
    onResolveBoxCode,
    onFound: onOpenScannedBox,
  });
  const isFound = feedback?.kind === 'found';
  const camera = useQrCamera({
    active: mode === 'scan' && !isFound && !isLeaving,
    onDecode: handleDecode,
  });

  // Declared before the focus trap so its first focus reads this target.
  useLayoutEffect(() => {
    initialFocusRef.current =
      mode === 'search'
        ? (searchPanelRef.current?.querySelector('input') ?? null)
        : closeButtonRef.current;
  });
  const { dialogRef } = useDialogFocusTrap<HTMLElement>({
    isOpen: true,
    onClose,
    initialFocusRef,
  });

  useEffect(() => {
    const previous = previousModeRef.current;
    previousModeRef.current = mode;
    if (previous === mode) return;
    if (mode === 'search') {
      onRequestBoxCollection();
      searchPanelRef.current
        ?.querySelector('input')
        ?.focus({ preventScroll: true });
    } else manualButtonRef.current?.focus({ preventScroll: true });
  }, [mode, onRequestBoxCollection]);

  // Keep the search panel above an on-screen keyboard.
  useEffect(() => {
    const viewport = window.visualViewport;
    const root = viewportRef.current;
    if (!viewport || !root) return;
    function update() {
      root?.style.setProperty(
        '--qr-reader-viewport-block-size',
        `${viewport?.height ?? window.innerHeight}px`,
      );
    }
    update();
    viewport.addEventListener('resize', update);
    return () => viewport.removeEventListener('resize', update);
  }, []);

  function openSearch() {
    clearFeedback();
    setMode('search');
  }

  const cameraError =
    camera.state.status === 'error' ? camera.state.error : null;
  const tone = isFound ? 'found' : feedback ? 'warning' : 'aim';
  const manualLabel = t(
    isPhoneLayout ? 'qrReaderSearchByHand' : 'qrReaderSearchByHandLong',
  );

  return (
    <ModalPortal>
      <div
        ref={viewportRef}
        className={styles.root}
        data-mode={mode}
        data-leaving={isLeaving || undefined}
        {...(isLeaving ? { inert: '' } : {})}
      >
        <section
          ref={dialogRef}
          className={styles.dialog}
          role="dialog"
          aria-modal="true"
          aria-labelledby={titleId}
        >
          <div className={styles.video} aria-hidden="true">
            <video
              ref={camera.videoRef}
              data-camera-state={camera.state.status}
              muted
              playsInline
            />
          </div>

          {mode === 'scan' ? (
            <>
              <h2 id={titleId} className="sr-only">
                {t('qrReaderTitle')}
              </h2>

              {cameraError ? (
                <div className={styles.cameraError}>
                  <CameraOff size={40} strokeWidth={1.6} aria-hidden="true" />
                  <div role="alert">
                    <h3>{t(CAMERA_ERROR_COPY[cameraError].title)}</h3>
                    <p>{t(CAMERA_ERROR_COPY[cameraError].text)}</p>
                  </div>
                  <button
                    className="primary-button"
                    type="button"
                    onClick={camera.retry}
                  >
                    {t('commonTryAgain')}
                  </button>
                  <button
                    ref={manualButtonRef}
                    className="secondary-button"
                    type="button"
                    onClick={openSearch}
                  >
                    {t('qrReaderSearchByHand')}
                  </button>
                </div>
              ) : (
                <>
                  <div
                    className={styles.frame}
                    data-tone={tone}
                    aria-hidden="true"
                  >
                    <span />
                    <span />
                    <span />
                    <span />
                  </div>
                  <p className={styles.instruction}>{t('qrReaderAim')}</p>
                </>
              )}

              <div className={styles.topBar}>
                {camera.torch.available ? (
                  <button
                    className={styles.roundButton}
                    type="button"
                    aria-label={t('qrReaderTorch')}
                    aria-pressed={camera.torch.on}
                    title={t('qrReaderTorch')}
                    onClick={camera.toggleTorch}
                  >
                    {camera.torch.on ? (
                      <FlashlightOff size={20} aria-hidden="true" />
                    ) : (
                      <Flashlight size={20} aria-hidden="true" />
                    )}
                  </button>
                ) : (
                  <span />
                )}
                <button
                  ref={closeButtonRef}
                  className={styles.roundButton}
                  type="button"
                  aria-label={t('close')}
                  title={t('close')}
                  onClick={onClose}
                >
                  <PolypbaseIcon name="close" size={20} />
                </button>
              </div>

              {cameraError ? null : (
                <div className={styles.bottom}>
                  <div
                    className={feedback ? styles.card : 'sr-only'}
                    data-tone={tone}
                  >
                    <div role="status">
                      {feedback?.kind === 'found' ? (
                        <>
                          <p className={styles.cardTitle}>
                            <CircleCheck size={18} aria-hidden="true" />
                            {t('qrReaderFound')}
                          </p>
                          {feedback.box.code ? (
                            <p className={styles.foundCode}>
                              {feedback.box.code}
                            </p>
                          ) : null}
                          {feedback.box.species ? (
                            <p className={styles.foundSpecies}>
                              {feedback.box.species}
                            </p>
                          ) : null}
                          <p>{t('qrReaderOpening')}</p>
                        </>
                      ) : feedback ? (
                        <>
                          <p className={styles.cardTitle}>
                            <CircleAlert size={18} aria-hidden="true" />
                            {t(WARNING_COPY[feedback.kind].title)}
                          </p>
                          <p>{t(WARNING_COPY[feedback.kind].text)}</p>
                        </>
                      ) : camera.state.status === 'starting' ? (
                        t('qrScannerLoading')
                      ) : null}
                    </div>
                    {feedback && feedback.kind !== 'found' ? (
                      <button
                        ref={manualButtonRef}
                        className="secondary-button"
                        type="button"
                        onClick={openSearch}
                      >
                        {t('qrReaderSearchByHand')}
                      </button>
                    ) : null}
                  </div>
                  {feedback ? null : (
                    <button
                      ref={manualButtonRef}
                      className={styles.manualButton}
                      type="button"
                      onClick={openSearch}
                    >
                      <PolypbaseIcon name="search" size={18} />
                      {manualLabel}
                    </button>
                  )}
                </div>
              )}
            </>
          ) : (
            <QrReaderSearch
              panelRef={searchPanelRef}
              titleId={titleId}
              boxes={searchableBoxes}
              recentBoxes={recentBoxes}
              boxCollectionStatus={boxCollectionStatus}
              onRequestBoxCollection={onRequestBoxCollection}
              onRetryBoxCollection={onRetryBoxCollection}
              defaultSearchFilter={defaultSearchFilter}
              initialSearch={initialSearch}
              isPhoneLayout={isPhoneLayout}
              t={t}
              onClose={onClose}
              onScan={() => setMode('scan')}
              onSelectBox={onSelectBox}
              onSelectSearchResult={onSelectSearchResult}
            />
          )}
        </section>
      </div>
    </ModalPortal>
  );
}

function QrReaderSearch({
  panelRef,
  titleId,
  boxes,
  recentBoxes,
  boxCollectionStatus,
  onRequestBoxCollection,
  onRetryBoxCollection,
  defaultSearchFilter,
  initialSearch,
  isPhoneLayout,
  t,
  onClose,
  onScan,
  onSelectBox,
  onSelectSearchResult,
}: {
  panelRef: RefObject<HTMLDivElement>;
  titleId: string;
  boxes: BoxItem[];
  recentBoxes: BoxItem[];
  boxCollectionStatus: BoxCollectionState['status'];
  onRequestBoxCollection: () => void;
  onRetryBoxCollection: () => void;
  defaultSearchFilter: BoxSearchFilter;
  initialSearch?: BoxSearchSnapshot;
  isPhoneLayout: boolean;
  t: Translator;
  onClose: () => void;
  onScan: () => void;
  onSelectBox: (boxId: number) => void;
  onSelectSearchResult: (boxId: number, search: BoxSearchSnapshot) => void;
}) {
  const [query, setQuery] = useState(initialSearch?.query ?? '');
  const [manualFilter, setManualFilter] = useState<BoxSearchFilter | null>(
    initialSearch?.filter ?? null,
  );
  const statusFilter = manualFilter ?? defaultSearchFilter;
  const hasQuery = Boolean(query.trim());
  // The same matching, ranking, former codes and filter as Lab Tracking.
  const matches = useMemo(
    () =>
      hasQuery
        ? filterBoxSearchResults(filterBoxes(boxes, query), statusFilter)
        : [],
    [boxes, hasQuery, query, statusFilter],
  );
  function selectSearchResult(boxId: number) {
    onSelectSearchResult(boxId, { query, filter: statusFilter });
  }
  const results = useBoxSearchResults({
    search: { query, filter: statusFilter },
    matches,
    status: boxCollectionStatus,
    pageSize: getBoxSearchPageSize(isPhoneLayout),
    resultIdPrefix: 'qr-reader-result',
    onSelect: selectSearchResult,
  });
  const emptyCopy =
    statusFilter === 'active'
      ? {
          title: t('qrReaderNoActiveTitle'),
          text: t('qrReaderNoActiveText'),
        }
      : statusFilter === 'inactive'
        ? {
            title: t('qrReaderNoInactiveTitle'),
            text: t('qrReaderNoInactiveText'),
          }
        : { title: undefined, text: t('searchNoResults') };

  return (
    <div ref={panelRef} className={styles.panel}>
      <header className={styles.panelHeader}>
        <h2 id={titleId}>{t('qrReaderSearchTitle')}</h2>
        <button
          className={`secondary-button ${styles.scanButton}`}
          type="button"
          onClick={onScan}
        >
          <PolypbaseIcon name="qr-scan" size={18} />
          {t('qrScannerStart')}
        </button>
        <button
          className="modal-close-button"
          type="button"
          aria-label={t('close')}
          title={t('close')}
          onClick={onClose}
        >
          <PolypbaseIcon name="close" size={18} />
        </button>
      </header>

      <div className={`${styles.controls} ${searchStyles.root}`}>
        <div className={styles.field}>
          <SearchField
            activeDescendant={
              results.selectedId == null
                ? undefined
                : `qr-reader-result-${results.selectedId}`
            }
            controls={results.showResults ? 'qr-reader-results' : undefined}
            expanded={results.showResults}
            progressLabel={results.showProgress ? t('loading') : undefined}
            labels={{
              label: t('qrReaderSearchTitle'),
              placeholder: t('adminPrintLabelsSearchPlaceholder'),
            }}
            clearLabel={t('searchClear')}
            variant="control-deck"
            value={query}
            onChange={setQuery}
            onFocus={onRequestBoxCollection}
            onKeyDown={results.onKeyDown}
            onSubmit={results.submit}
          />
        </div>
        {hasQuery ? (
          <BoxSearchFilterControl
            value={statusFilter}
            onChange={setManualFilter}
            t={t}
          />
        ) : null}
      </div>

      <div className={styles.results}>
        {!hasQuery ? (
          recentBoxes.length ? (
            <SuggestionList
              boxes={recentBoxes}
              listId="qr-reader-recent"
              resultIdPrefix="qr-reader-recent"
              selectedBoxId={null}
              totalCount={recentBoxes.length}
              heading={t('qrReaderRecent')}
              showCount={false}
              isPhoneLayout={isPhoneLayout}
              onSelectBox={onSelectBox}
              t={t}
            />
          ) : (
            <p className={styles.noRecent}>{t('noRecentScans')}</p>
          )
        ) : results.showError ? (
          <BoxSearchStatus
            status={boxCollectionStatus}
            onRetry={onRetryBoxCollection}
            t={t}
          />
        ) : results.showResults ? (
          <SuggestionList
            boxes={results.visible}
            query={query}
            listId="qr-reader-results"
            resultIdPrefix="qr-reader-result"
            selectedBoxId={results.selectedId}
            totalCount={matches.length}
            heading={t('searchResults')}
            emptyTitle={emptyCopy.title}
            emptyMessage={emptyCopy.text}
            emptyAction={
              statusFilter === 'all'
                ? undefined
                : {
                    label: t('qrReaderSearchAll'),
                    onClick: () => {
                      setManualFilter('all');
                      // The button leaves with the empty state.
                      panelRef.current
                        ?.querySelector('input')
                        ?.focus({ preventScroll: true });
                    },
                  }
            }
            isPhoneLayout={isPhoneLayout}
            onLoadMore={results.loadMore}
            onSelectBox={selectSearchResult}
            t={t}
          />
        ) : null}
      </div>
    </div>
  );
}

export type { QrFoundBox };
