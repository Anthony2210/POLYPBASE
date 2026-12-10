import { useEffect, useId, useLayoutEffect, useRef, useState } from 'react';

import { apiGet } from '../api/client';
import type { Translator } from '../i18n';
import type { PersonalAction, PersonalActionsResponse } from '../types';
import {
  formatAuditDateTime,
  formatAuditDayLabel,
  formatAuditTime,
  getAuditBoxSummaryParts,
  getAuditBusinessSummary,
  getDnaAuditSummary,
} from '../utils/auditPresentation';
import { followEntityLink } from '../utils/entityLink';
import { PROFILE_ACTIONS_PATH } from '../utils/personalActions';
import { AuditPlannedWeekdayChange } from './AuditTimeline';
import styles from './PilotageActions.module.css';
import SkeletonRows from './SkeletonRows';

// The feed's maximum page keeps tall dashboards filled without a second read.
const PAGE_LIMIT = 100;
const MIN_DESKTOP_ROWS = 3;
const TABLET_ROWS = 5;

type PilotageActionsProps = {
  activeOrganizationId: number | null;
  isTablet: boolean;
  onOpenBox: (boxId: number) => void;
  onOpenProfileActions: () => void;
  t: Translator;
};

type ActionsRead =
  | { kind: 'loading' }
  | { kind: 'error' }
  | { kind: 'ready'; results: PersonalAction[] };

function ActionSummary({
  entry,
  onOpenBox,
  t,
}: {
  entry: PersonalAction;
} & Pick<PilotageActionsProps, 'onOpenBox' | 't'>) {
  const box = entry.box_reference;
  if (!box) return getAuditBusinessSummary(entry, t);

  const code = box.global_code;
  const boxLink = (
    <a
      className={`${styles.boxCode} entity-link`}
      href={`/boxes/${encodeURIComponent(code)}`}
      onClick={(event) => followEntityLink(event, () => onOpenBox(box.id))}
    >
      {code}
    </a>
  );
  const dnaSummary = getDnaAuditSummary(entry, t);
  const parts = !dnaSummary && getAuditBoxSummaryParts(entry, t);
  if (parts)
    return (
      <>
        {parts[0]}
        {boxLink}
        {parts[1]}
      </>
    );

  // Some shared sentences (notably transplants) already name the box.
  const summary = dnaSummary ?? getAuditBusinessSummary(entry, t);
  const codeIndex = summary.lastIndexOf(code);
  return codeIndex < 0 ? (
    <>
      {summary} {boxLink}
    </>
  ) : (
    <>
      {summary.slice(0, codeIndex)}
      {boxLink}
      {summary.slice(codeIndex + code.length)}
    </>
  );
}

function ActionRows({
  entries,
  isTablet,
  onOpenBox,
  t,
}: { entries: PersonalAction[] } & Pick<
  PilotageActionsProps,
  'isTablet' | 'onOpenBox' | 't'
>) {
  const slot = useRef<HTMLDivElement>(null);
  const list = useRef<HTMLOListElement>(null);
  const [fit, setFit] = useState({ count: MIN_DESKTOP_ROWS, minHeight: 0 });

  useLayoutEffect(() => {
    const area = slot.current;
    const rows = list.current;
    if (isTablet || !area || !rows) return;

    const requiredRows = Math.min(MIN_DESKTOP_ROWS, entries.length);
    function measure(area: HTMLElement, rows: HTMLOListElement) {
      const available = area.getBoundingClientRect();
      const bottoms = Array.from(
        rows.children,
        (row) => row.getBoundingClientRect().bottom,
      );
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
  }, [entries, isTablet]);

  return (
    <div
      className={styles.slot}
      ref={slot}
      style={isTablet ? undefined : { minBlockSize: fit.minHeight }}
    >
      {/* biome-ignore lint/a11y/noRedundantRoles: Safari drops list semantics with list-style: none. */}
      <ol className={styles.list} ref={list} role="list">
        {(isTablet ? entries.slice(0, TABLET_ROWS) : entries).map(
          (entry, index) => (
            <li
              className={
                !isTablet && index >= fit.count ? styles.hidden : undefined
              }
              key={entry.id}
            >
              <time
                className={styles.time}
                dateTime={entry.created_at}
                title={formatAuditDateTime(entry.created_at)}
              >
                <span className="sr-only">
                  {formatAuditDayLabel(entry.created_at)}{' '}
                </span>
                {formatAuditTime(entry.created_at)}
              </time>
              <span className={styles.summary}>
                <ActionSummary entry={entry} onOpenBox={onOpenBox} t={t} />
                <AuditPlannedWeekdayChange entry={entry} inline t={t} />
              </span>
            </li>
          ),
        )}
      </ol>
    </div>
  );
}

function ScopedActions({
  activeOrganizationId,
  isTablet,
  onOpenBox,
  t,
}: Omit<PilotageActionsProps, 'onOpenProfileActions'>) {
  const [read, setRead] = useState<ActionsRead>(() =>
    activeOrganizationId == null
      ? { kind: 'ready', results: [] }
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
        const { results } = await apiGet<PersonalActionsResponse>(
          `/api/profile/actions/?limit=${PAGE_LIMIT}&offset=0`,
          { cache: 'no-store', signal },
        );
        if (!signal.aborted) setRead({ kind: 'ready', results });
      } catch {
        if (!signal.aborted) setRead({ kind: 'error' });
      }
    });
    return () => controller.abort();
  }, [activeOrganizationId, attempt]);

  if (read.kind === 'loading') {
    return (
      <div role="status">
        <span className="sr-only">{t('loading')}</span>
        <SkeletonRows count={MIN_DESKTOP_ROWS} />
      </div>
    );
  }
  if (read.kind === 'error') {
    return (
      <div>
        <p className="inline-error" role="alert">
          {t('pilotageActionsError')}
        </p>
        <button
          type="button"
          className="secondary-button"
          onClick={() => {
            setRead({ kind: 'loading' });
            setAttempt((value) => value + 1);
          }}
        >
          {t('commonRetry')}
        </button>
      </div>
    );
  }
  return read.results.length ? (
    <ActionRows
      entries={read.results}
      isTablet={isTablet}
      onOpenBox={onOpenBox}
      t={t}
    />
  ) : (
    <p className="muted compact-text">{t('profileActionsEmpty')}</p>
  );
}

export default function PilotageActions({
  activeOrganizationId,
  isTablet,
  onOpenBox,
  onOpenProfileActions,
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
        <a
          className="entity-link"
          href={PROFILE_ACTIONS_PATH}
          onClick={(event) => followEntityLink(event, onOpenProfileActions)}
        >
          {t('pilotageActionsSeeAll')}
        </a>
      </header>
      <ScopedActions
        key={activeOrganizationId ?? 'none'}
        activeOrganizationId={activeOrganizationId}
        isTablet={isTablet}
        onOpenBox={onOpenBox}
        t={t}
      />
    </section>
  );
}
