import { Notebook } from 'lucide-react';
import { useEffect, useMemo, useState } from 'react';

import { apiGet } from '../api/client';
import { useIsTabletLayout } from '../hooks/useIsTabletLayout';
import { getLanguageLocale, type Translator } from '../i18n';
import styles from './PilotageToday.module.css';
import ProfileActionsSection from './ProfileActionsSection';
import ReadDialog from './ReadDialog';
import SkeletonRows from './SkeletonRows';
import TodayLocationCard, {
  type TodayBox,
  type TodayLocation,
} from './TodayLocationCard';

const TODAY_PATH = '/api/overview/active-boxes/?today_only=1';
const statusOrder = { missed: 0, due_today: 1, recorded: 2 };
type TodayRead =
  | { kind: 'loading' }
  | { kind: 'error' }
  | { kind: 'ready'; results: TodayBox[] };

function groupByLocation(boxes: TodayBox[], locale: string) {
  const groups = new Map<number | null, TodayLocation>();
  for (const box of boxes) {
    const id = box.thermal_zone?.id ?? null;
    const location = groups.get(id) ?? { zone: box.thermal_zone, boxes: [] };
    location.boxes.push(box);
    groups.set(id, location);
  }
  for (const { boxes: rows } of groups.values()) {
    rows.sort(
      (a, b) =>
        statusOrder[a.status] - statusOrder[b.status] ||
        (a.local_code || a.global_code).localeCompare(
          b.local_code || b.global_code,
          locale,
        ),
    );
  }
  // Match Overview: names in interface locale, with the unlocated group last.
  return [...groups.values()].sort(
    (a, b) =>
      Number(!a.zone) - Number(!b.zone) ||
      (a.zone?.name ?? '').localeCompare(b.zone?.name ?? '', locale),
  );
}

function todaySentence(boxes: TodayBox[], t: Translator) {
  if (!boxes.length) return t('pilotageTodayEmpty');
  const count = boxes.filter((box) => box.status !== 'recorded').length;
  if (!count) return t('pilotageTodayDone');
  if (count === 1) return t('pilotageTodayOne');
  return t('pilotageTodayMany').replace('{count}', String(count));
}

export default function PilotageToday({
  activeOrganizationId,
  isPhoneLayout,
  onOpenBox,
  onOpenZone,
  t,
}: {
  activeOrganizationId: number;
  isPhoneLayout: boolean;
  onOpenBox: (id: number) => void;
  onOpenZone: (id: number) => void;
  t: Translator;
}) {
  const isTablet = useIsTabletLayout();
  const [read, setRead] = useState<TodayRead>({ kind: 'loading' });
  const [attempt, setAttempt] = useState(0);
  const [journalOpen, setJournalOpen] = useState(false);
  const locale = getLanguageLocale(t.language);
  const groups = useMemo(
    () => (read.kind === 'ready' ? groupByLocation(read.results, locale) : []),
    [read, locale],
  );

  // Home remounts on return from any recording route. Don't reuse a response
  // started before a write, and don't publish into another institution.
  // biome-ignore lint/correctness/useExhaustiveDependencies: Retry uses the same URL.
  useEffect(() => {
    let current = true;
    void Promise.resolve().then(async () => {
      if (!current) return;
      try {
        const { results } = await apiGet<{ results: TodayBox[] }>(TODAY_PATH, {
          cache: 'no-store',
        });
        if (current) setRead({ kind: 'ready', results });
      } catch {
        if (current) setRead({ kind: 'error' });
      }
    });
    return () => {
      current = false;
    };
  }, [attempt]);

  const journalButton = (
    <button
      className={`secondary-button ${styles.journal}`}
      type="button"
      aria-haspopup="dialog"
      onClick={() => setJournalOpen(true)}
    >
      <Notebook aria-hidden="true" size="1em" />
      {t('pilotageJournal')}
    </button>
  );
  const feedProps = {
    activeOrganizationId,
    embedded: true,
    language: t.language,
    onOpenBox,
    t,
  };

  return (
    <div
      className={styles.today}
      data-layout={isPhoneLayout ? 'phone' : isTablet ? 'tablet' : 'desktop'}
    >
      {read.kind === 'loading' ? (
        <div role="status" className={styles.summary}>
          <span className="sr-only">{t('loading')}</span>
          <span
            className={`loader-block ${styles.summarySkeleton}`}
            aria-hidden="true"
          />
        </div>
      ) : read.kind === 'error' ? (
        <div className={styles.summary}>
          <p role="alert" className="inline-error">
            {t('pilotageTodayError')}
          </p>
          <button
            type="button"
            className="entity-link"
            onClick={() => {
              setRead({ kind: 'loading' });
              setAttempt((value) => value + 1);
            }}
          >
            {t('commonRetry')}
          </button>
        </div>
      ) : (
        <p className={styles.summary} role="status">
          {todaySentence(read.results, t)}
        </p>
      )}
      {isPhoneLayout ? journalButton : null}
      {read.kind === 'loading' || groups.length > 0 ? (
        <section className={styles.locations}>
          <h2>{t('pilotageLocationsTitle')}</h2>
          <div className={styles.grid}>
            {read.kind === 'loading'
              ? (isPhoneLayout ? ['first'] : ['first', 'second', 'third']).map(
                  (slot) => (
                    <div
                      className={styles.cardSkeleton}
                      key={slot}
                      aria-hidden="true"
                    >
                      <SkeletonRows count={4} />
                    </div>
                  ),
                )
              : groups.map((location) => (
                  <TodayLocationCard
                    key={location.zone?.id ?? 'unlocated'}
                    location={location}
                    onOpenBox={onOpenBox}
                    onOpenZone={onOpenZone}
                    t={t}
                  />
                ))}
          </div>
        </section>
      ) : null}
      {!isPhoneLayout ? (
        <aside className={styles.actions}>
          <div className={styles.actionsHeader}>
            <h2>{t('pilotageActionsTitle')}</h2>
            {journalButton}
          </div>
          <ProfileActionsSection {...feedProps} preview />
        </aside>
      ) : null}
      {journalOpen ? (
        <ReadDialog
          title={t('pilotageJournal')}
          fullScreen
          onClose={() => setJournalOpen(false)}
          t={t}
        >
          <ProfileActionsSection
            {...feedProps}
            onOpenBox={(id) => {
              setJournalOpen(false);
              onOpenBox(id);
            }}
          />
        </ReadDialog>
      ) : null}
    </div>
  );
}
