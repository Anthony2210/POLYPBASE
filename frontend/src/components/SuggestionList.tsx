import { useEffect, useRef, useState } from 'react';

import type { Translator } from '../i18n';
import type { BoxItem } from '../types';
import { getMatchedFormerCode } from '../utils/boxLookup';
import { formatDisplayDate } from '../utils/dateFormat';
import styles from './BoxSearchResults.module.css';
import BoxSearchResultStatus from './BoxSearchResultStatus';
import listStyles from './LookupList.module.css';
import PolypbaseIcon from './PolypbaseIcon';

export default function SuggestionList({
  boxes,
  query = '',
  listId,
  resultIdPrefix,
  selectedBoxId,
  totalCount,
  heading,
  emptyMessage,
  emptyTitle,
  emptyAction,
  showCount = true,
  isPhoneLayout,
  onClear,
  onLoadMore,
  onSelectBox,
  t,
}: {
  boxes: BoxItem[];
  query?: string;
  listId: string;
  resultIdPrefix: string;
  selectedBoxId: number | null;
  totalCount: number;
  heading: string;
  emptyMessage?: string;
  emptyTitle?: string;
  /** Replaces the clear action in the empty state. */
  emptyAction?: { label: string; onClick: () => void };
  showCount?: boolean;
  isPhoneLayout: boolean;
  onClear?: () => void;
  onLoadMore?: () => void;
  onSelectBox: (id: number) => void;
  t: Translator;
}) {
  const hasMore = boxes.length < totalCount && Boolean(onLoadMore);
  const pendingFocusIndexRef = useRef<number | null>(null);
  const [pressed, setPressed] = useState<{
    pointerId: number;
    query: string;
    boxes: BoxItem[];
  } | null>(null);
  const rows = pressed?.query === query ? pressed.boxes : boxes;

  useEffect(() => {
    if (!pressed) return;
    let releaseFrame: number | undefined;
    function release(event: PointerEvent) {
      if (event.pointerId === pressed?.pointerId)
        // Pointerup precedes click; keep its target stable through both events.
        releaseFrame = requestAnimationFrame(() => setPressed(null));
    }
    function releaseOnBlur() {
      setPressed(null);
    }
    window.addEventListener('pointerup', release);
    window.addEventListener('pointercancel', release);
    window.addEventListener('blur', releaseOnBlur);
    return () => {
      window.removeEventListener('pointerup', release);
      window.removeEventListener('pointercancel', release);
      window.removeEventListener('blur', releaseOnBlur);
      if (releaseFrame != null) cancelAnimationFrame(releaseFrame);
    };
  }, [pressed]);

  useEffect(() => {
    const focusIndex = pendingFocusIndexRef.current;
    if (focusIndex == null || boxes.length <= focusIndex) return;
    pendingFocusIndexRef.current = null;
    const target = boxes[focusIndex];
    if (target) {
      document.getElementById(`${resultIdPrefix}-${target.id}`)?.focus();
    }
  }, [boxes, resultIdPrefix]);

  function handleLoadMoreClick() {
    if (!onLoadMore) return;
    pendingFocusIndexRef.current = boxes.length;
    onLoadMore();
  }

  return (
    <section
      className={
        isPhoneLayout
          ? `suggestion-panel is-phone ${styles.root} ${listStyles.root}`
          : `suggestion-panel ${styles.root} ${listStyles.root}`
      }
      aria-label={heading}
    >
      <div className="section-title">
        <h2>{heading}</h2>
        {showCount ? <span aria-live="polite">{totalCount}</span> : null}
      </div>

      {rows.length > 0 ? (
        <>
          <div className="suggestion-list" id={listId} role="listbox">
            {rows.map((box) => {
              const matchedFormerCode = query
                ? getMatchedFormerCode(box, query)
                : null;
              return (
                <button
                  key={box.id}
                  id={`${resultIdPrefix}-${box.id}`}
                  className={
                    selectedBoxId === box.id
                      ? 'suggestion-row is-selected'
                      : 'suggestion-row'
                  }
                  type="button"
                  data-box-status={box.status}
                  role="option"
                  aria-selected={selectedBoxId === box.id}
                  onPointerDown={(event) => {
                    if (event.isPrimary && event.button === 0)
                      setPressed({
                        pointerId: event.pointerId,
                        query,
                        boxes: rows,
                      });
                  }}
                  onClick={() => onSelectBox(box.id)}
                >
                  {isPhoneLayout ? (
                    <>
                      <span className="suggestion-identity">
                        <strong>{box.global_code}</strong>
                        {matchedFormerCode ? (
                          <small className="suggestion-former-code">
                            {t('searchFormerCode').replace(
                              '{code}',
                              matchedFormerCode,
                            )}
                          </small>
                        ) : null}
                        <small>{box.species.scientific_name}</small>
                      </span>
                      <span className="suggestion-location">
                        <strong>{box.thermal_zone?.name ?? t('noZone')}</strong>
                      </span>
                      <span className="suggestion-reading">
                        {box.latest_measurement ? (
                          <>
                            <strong>
                              <span className="suggestion-reading-polyps">
                                {box.latest_measurement.polyp_count}{' '}
                                {t('polyps').toLocaleLowerCase()}
                              </span>
                              {', '}
                              <span className="suggestion-reading-ephyrae">
                                {box.latest_measurement.ephyrae_count}{' '}
                                {t('ephyrae').toLocaleLowerCase()}
                              </span>
                            </strong>
                            <small>
                              {formatDisplayDate(
                                box.latest_measurement.measured_on,
                              )}
                            </small>
                          </>
                        ) : (
                          <small>{t('noMeasurementHistory')}</small>
                        )}
                      </span>
                    </>
                  ) : (
                    <>
                      <span className="suggestion-identity">
                        <strong>{box.global_code}</strong>
                        {matchedFormerCode ? (
                          <small className="suggestion-former-code">
                            {t('searchFormerCode').replace(
                              '{code}',
                              matchedFormerCode,
                            )}
                          </small>
                        ) : null}
                      </span>
                      <span className="suggestion-context">
                        <strong>{box.species.scientific_name}</strong>
                      </span>
                      <span className="suggestion-reading">
                        {box.latest_measurement ? (
                          <>
                            <strong>
                              <span className="suggestion-reading-polyps">
                                {box.latest_measurement.polyp_count}{' '}
                                {t('polyps').toLocaleLowerCase()}
                              </span>
                              {', '}
                              <span className="suggestion-reading-ephyrae">
                                {box.latest_measurement.ephyrae_count}{' '}
                                {t('ephyrae').toLocaleLowerCase()}
                              </span>
                            </strong>
                            <small>
                              {formatDisplayDate(
                                box.latest_measurement.measured_on,
                              )}
                            </small>
                          </>
                        ) : (
                          <small>{t('noMeasurementHistory')}</small>
                        )}
                      </span>
                      <span className="suggestion-location">
                        <strong>{box.thermal_zone?.name ?? t('noZone')}</strong>
                      </span>
                    </>
                  )}
                  <BoxSearchResultStatus status={box.status} t={t} />
                  <span className="suggestion-chevron" aria-hidden="true">
                    <PolypbaseIcon name="chevron-right" size={17} />
                  </span>
                </button>
              );
            })}
          </div>
          {hasMore ? (
            <div className="suggestion-footer">
              <span className="suggestion-footer-count" aria-live="polite">
                {t('searchResultsShownOfTotal')
                  .replace('{shown}', String(boxes.length))
                  .replace('{total}', String(totalCount))}
              </span>
              <button
                type="button"
                className="secondary-button suggestion-load-more"
                onClick={handleLoadMoreClick}
              >
                {t('searchShowMore')}
              </button>
            </div>
          ) : null}
        </>
      ) : (
        <div className="search-empty-state" id={listId} role="status">
          {emptyTitle ? <h3>{emptyTitle}</h3> : null}
          <p>{emptyMessage ?? t('searchNoResults')}</p>
          {emptyAction ? (
            <button type="button" onClick={emptyAction.onClick}>
              {emptyAction.label}
            </button>
          ) : onClear ? (
            <button type="button" onClick={onClear}>
              {t('searchClear')}
            </button>
          ) : null}
        </div>
      )}
    </section>
  );
}
