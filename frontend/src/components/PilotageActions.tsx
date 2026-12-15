import {
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from 'react';

import { apiGet } from '../api/client';
import { getLanguageLocale, type Translator } from '../i18n';
import {
  formatJournalCompactTime,
  formatJournalDateTime,
  formatJournalDayHeading,
  formatJournalPlainSentence,
  getBrowserTimeZone,
  getJournalEntryKey,
  type JournalEntry,
  type JournalResponse,
} from '../utils/auditJournal';
import { JournalSentence } from './AuditJournalView';
import styles from './PilotageActions.module.css';
import { EmptyState } from './states/EmptyState';
import { InlineError } from './states/InlineError';
import { LoadingState } from './states/LoadingBlock';

// Fetch enough rows so tall dashboards (both desktop and tablet) stay filled.
const PAGE_LIMIT = 50;
const MIN_ROWS = 3;

type PilotageActionsProps = {
  activeOrganizationId: number | null;
  isTablet: boolean;
  onOpenBoxByCode: (code: string) => void;
  onOpenPersonalJournal: () => void;
  t: Translator;
};

type ActionsRead =
  | { kind: 'loading' }
  | { kind: 'error' }
  | { kind: 'ready'; results: JournalEntry[]; timeZone: string };

function ActionRows({
  entries,
  locale,
  onOpenBoxByCode,
  t,
  timeZone,
}: {
  entries: JournalEntry[];
  locale: string;
  timeZone: string;
} & Pick<PilotageActionsProps, 'onOpenBoxByCode' | 't'>) {
  const slot = useRef<HTMLDivElement>(null);
  const list = useRef<HTMLOListElement>(null);
  const [fit, setFit] = useState({ count: MIN_ROWS, minHeight: 0 });

  useLayoutEffect(() => {
    const area = slot.current;
    const rows = list.current;
    if (!area || !rows || !entries.length) return;

    const requiredRows = Math.min(MIN_ROWS, entries.length);
    function measure(areaEl: HTMLElement, rowsEl: HTMLOListElement) {
      const available = areaEl.getBoundingClientRect();
      const bottoms = Array.from(
        rowsEl.children,
        (row) => row.getBoundingClientRect().bottom,
      );
      if (!bottoms.length) return;
      // Only the minimum can affect grid height. Additional rows use the space
      // supplied by the neighboring card, including after text wraps or zooms.
      const minHeight = Math.ceil(bottoms[requiredRows - 1] - available.top);
      const cutoff = available.top + Math.max(available.height, minHeight);
      const firstHidden = bottoms.findIndex((bottom) => bottom > cutoff);
      const count = firstHidden < 0 ? bottoms.length : firstHidden;
      setFit((current) =>
        current.count === count && current.minHeight === minHeight
          ? current
          : { count, minHeight },
      );
    }
    const updateFit = () => measure(area, rows);
    updateFit();
    if (typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(updateFit);
    observer.observe(area);
    for (const row of rows.children) observer.observe(row);
    return () => observer.disconnect();
  }, [entries]);

  return (
    <div
      className={styles.slot}
      ref={slot}
      style={{ minBlockSize: fit.minHeight }}
    >
      {/* biome-ignore lint/a11y/noRedundantRoles: Safari drops list semantics with list-style: none. */}
      <ol className={styles.list} ref={list} role="list">
        {entries.map((entry, index) => (
          <li
            className={index >= fit.count ? styles.hidden : undefined}
            key={getJournalEntryKey(entry, index)}
          >
            <time
              className={styles.time}
              dateTime={entry.created_at}
              title={formatJournalDateTime(entry.created_at, timeZone, locale)}
            >
              <span className="sr-only">
                {formatJournalDayHeading(
                  entry.created_at,
                  timeZone,
                  locale,
                  t,
                )}{' '}
              </span>
              {formatJournalCompactTime(entry.created_at, timeZone, locale)}
            </time>
            <span
              className={styles.summary}
              title={formatJournalPlainSentence(entry, t)}
            >
              <JournalSentence
                entry={entry}
                onOpenBoxByCode={onOpenBoxByCode}
                t={t}
                compact
              />
            </span>
          </li>
        ))}
      </ol>
    </div>
  );
}

function ScopedActions({
  activeOrganizationId,
  onOpenBoxByCode,
  t,
}: Omit<PilotageActionsProps, 'isTablet' | 'onOpenPersonalJournal'>) {
  const displayTimeZone = useMemo(() => getBrowserTimeZone(), []);
  const locale = getLanguageLocale(t.language);
  const [read, setRead] = useState<ActionsRead>(() =>
    activeOrganizationId == null
      ? { kind: 'ready', results: [], timeZone: displayTimeZone }
      : { kind: 'loading' },
  );
  const [attempt, setAttempt] = useState(0);

  // biome-ignore lint/correctness/useExhaustiveDependencies: A retry uses the same URL.
  useEffect(() => {
    if (activeOrganizationId == null) return;
    const controller = new AbortController();
    const { signal } = controller;

    // Let a discarded StrictMode mount clean up before issuing a request.
    void Promise.resolve().then(async () => {
      if (signal.aborted) return;
      try {
        const params = new URLSearchParams({
          period: 'all',
          limit: String(PAGE_LIMIT),
          timezone: displayTimeZone,
        });
        const response = await apiGet<JournalResponse>(
          `/api/profile/journal/?${params.toString()}`,
          { cache: 'no-store', signal },
        );
        if (!signal.aborted) {
          setRead({
            kind: 'ready',
            results: response.results,
            timeZone: response.timezone || displayTimeZone,
          });
        }
      } catch {
        if (!signal.aborted) setRead({ kind: 'error' });
      }
    });
    return () => controller.abort();
  }, [activeOrganizationId, attempt, displayTimeZone]);

  if (read.kind === 'loading') {
    return <LoadingState label={t('loading')} shape="row" count={MIN_ROWS} />;
  }
  if (read.kind === 'error') {
    return (
      <InlineError
        compact
        title={t('pilotageActionsHeading')}
        message={t('pilotageActionsError')}
        retryLabel={t('commonRetry')}
        onRetry={() => {
          setRead({ kind: 'loading' });
          setAttempt((value) => value + 1);
        }}
      />
    );
  }
  return read.results.length ? (
    <ActionRows
      entries={read.results}
      locale={locale}
      onOpenBoxByCode={onOpenBoxByCode}
      t={t}
      timeZone={read.timeZone}
    />
  ) : (
    <EmptyState compact title={t('profileActionsEmpty')} />
  );
}

export default function PilotageActions({
  activeOrganizationId,
  isTablet,
  onOpenBoxByCode,
  onOpenPersonalJournal,
  t,
}: PilotageActionsProps) {
  const headingId = useId();
  return (
    <section
      aria-labelledby={headingId}
      className={styles.card}
      data-layout={isTablet ? 'tablet' : 'desktop'}
    >
      <header className={`${styles.header} section-title`}>
        <h2 id={headingId}>{t('pilotageActionsHeading')}</h2>
        <button
          type="button"
          className={`entity-link ${styles.journalButton}`}
          onClick={() => onOpenPersonalJournal()}
        >
          {t('pilotageActionsSeeAll')}
        </button>
      </header>
      <ScopedActions
        key={activeOrganizationId ?? 'none'}
        activeOrganizationId={activeOrganizationId}
        onOpenBoxByCode={onOpenBoxByCode}
        t={t}
      />
    </section>
  );
}
