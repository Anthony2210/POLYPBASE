import { useMemo } from 'react';

import type { BoxModificationsState } from '../hooks/useBoxModifications';
import { getLanguageLocale, type Translator } from '../i18n';
import {
  getBrowserTimeZone,
  getJournalEntryKey,
  groupJournalEntriesByDay,
} from '../utils/auditJournal';
import styles from './BoxModificationsPanel.module.css';
import JournalRow from './JournalRow';
import { EmptyState } from './states/EmptyState';
import { InlineError } from './states/InlineError';
import { ListRefreshIndicator } from './states/ListRefreshIndicator';
import { LoadingState } from './states/LoadingBlock';
import { StaleDataBanner } from './states/StaleDataBanner';

export default function BoxModificationsPanel({
  modifications,
  t,
  timeZone: explicitTimeZone,
}: {
  modifications: BoxModificationsState;
  t: Translator;
  timeZone?: string;
}) {
  const displayTimeZone = useMemo(
    () => explicitTimeZone || getBrowserTimeZone(),
    [explicitTimeZone],
  );
  const locale = getLanguageLocale(t.language);
  const dayGroups = useMemo(
    () =>
      groupJournalEntriesByDay(
        modifications.entries,
        displayTimeZone,
        locale,
        t,
      ),
    [displayTimeZone, locale, modifications.entries, t],
  );

  const isInitialLoading =
    modifications.isLoading && !modifications.hasLoadedOnce;
  const isRefreshing = modifications.isLoading && modifications.hasLoadedOnce;
  const dayListClass = `admin-audit-list ${styles.dayList}`;

  if (isInitialLoading) {
    return (
      <div className={styles.panel}>
        <LoadingState label={t('loading')} shape="row" count={4} />
      </div>
    );
  }

  if (modifications.error && !modifications.hasLoadedOnce) {
    return (
      <div className={styles.panel}>
        <InlineError
          title={t('boxModificationsErrorTitle')}
          message={modifications.error}
          onRetry={modifications.retry}
          retryLabel={t('commonRetry')}
          isRetrying={modifications.isLoading}
        />
      </div>
    );
  }

  return (
    <div className={styles.panel}>
      {modifications.error &&
      modifications.hasLoadedOnce &&
      modifications.lastLoadedAt ? (
        <StaleDataBanner
          updatedAt={modifications.lastLoadedAt}
          onRetry={modifications.retry}
          isRetrying={isRefreshing}
          locale={locale}
          t={t}
        />
      ) : null}

      <div className={styles.card}>
        <ListRefreshIndicator
          isRefreshing={isRefreshing}
          label={t('boxModificationsRefreshing')}
        >
          {dayGroups.length > 0 ? (
            <>
              <div className="admin-audit-stream">
                {dayGroups.map((group) => (
                  <section className="admin-audit-day-group" key={group.key}>
                    <h3 className={styles.dayHeading}>
                      <span>{group.label}</span>
                      <span className={styles.dayCount}>
                        {group.count === 1
                          ? t('auditJournalDayCountOne')
                          : t('auditJournalDayCountMany').replace(
                              '{count}',
                              String(group.count),
                            )}
                      </span>
                    </h3>
                    {/* biome-ignore lint/a11y/noRedundantRoles: Safari drops list semantics with list-style: none. */}
                    <ul className={dayListClass} role="list">
                      {group.entries.map((entry, index) => (
                        <JournalRow
                          key={getJournalEntryKey(entry, index)}
                          entry={entry}
                          hideBox
                          locale={locale}
                          showComparisonDetails
                          t={t}
                          timeZone={displayTimeZone}
                          variant="box"
                        />
                      ))}
                    </ul>
                  </section>
                ))}
              </div>

              {modifications.hasMore && modifications.nextCursor ? (
                <div className={styles.pagination}>
                  {modifications.loadMoreError ? (
                    <InlineError
                      compact
                      title={t('boxModificationsErrorTitle')}
                      message={modifications.loadMoreError}
                      onRetry={modifications.loadMore}
                      retryLabel={t('commonRetry')}
                      isRetrying={modifications.isLoadingMore}
                    />
                  ) : null}
                  <button
                    type="button"
                    className="secondary-button"
                    disabled={modifications.isLoadingMore}
                    onClick={modifications.loadMore}
                  >
                    {modifications.isLoadingMore
                      ? t('loading')
                      : t('searchShowMore')}
                  </button>
                </div>
              ) : null}
            </>
          ) : (
            <EmptyState variant="empty" title={t('boxModificationsEmpty')} />
          )}
        </ListRefreshIndicator>
      </div>
    </div>
  );
}
