import { useMemo, useState } from 'react';

import type { Language, Translator } from '../i18n';
import { useFamilyCharts } from '../hooks/useFamilyCharts';
import { useIsPhoneLayout } from '../hooks/useIsPhoneLayout';
import type { LineageGraph } from '../types';
import { FAMILY_FIRST_CARDS, orderFamily } from '../utils/familyTimeline';
import { fillTemplate } from '../utils/template';
import FamilyCards from './FamilyCards';
import FamilyCurves from './FamilyCurves';
import SegmentedControl from './SegmentedControl';
import overviewStyles from './OverviewView.module.css';
import styles from './FamilyTimeline.module.css';

type FamilyView = 'cards' | 'curves';

/** The box sheet "Parenté" tab: one chart per family box, or overlaid curves. */
export default function FamilyTimeline({
  graph,
  language,
  t,
  onSelectBox,
  onOpenZone,
}: {
  graph: LineageGraph;
  language: Language;
  t: Translator;
  onSelectBox: (boxId: number, globalCode: string) => void;
  onOpenZone?: (zoneId: number) => void;
}) {
  const isPhone = useIsPhoneLayout();
  const entries = useMemo(() => orderFamily(graph), [graph]);
  const [view, setView] = useState<FamilyView>('cards');
  const [showAll, setShowAll] = useState(false);
  const shown = showAll ? entries : entries.slice(0, FAMILY_FIRST_CARDS);
  const charts = useFamilyCharts(
    graph.root_box_id,
    graph.edges.length ? shown.map((entry) => entry.node.id) : [],
  );

  if (!graph.edges.length) {
    return (
      <div className={styles.empty}>
        <strong>{t('familyNoFamily')}</strong>
        <p>{t('familyNoFamilyHint')}</p>
      </div>
    );
  }

  const hidden = entries.length - shown.length;
  return (
    <div
      className={`${styles.root} ${overviewStyles.root}`}
      data-chart-reading-scope
    >
      {graph.truncated ? (
        <p className={styles.notice} role="status">
          {fillTemplate(t('familyTruncated'), {
            count: String(graph.max_nodes),
          })}
        </p>
      ) : null}
      <div className={styles.toolbar}>
        <SegmentedControl
          inline
          label={t('familyViewLabel')}
          value={view}
          onChange={setView}
          options={[
            {
              value: 'cards',
              label: t(isPhone ? 'familyViewCardsShort' : 'familyViewCards'),
            },
            {
              value: 'curves',
              label: t(isPhone ? 'familyViewCurvesShort' : 'familyViewCurves'),
            },
          ]}
        />
      </div>
      {view === 'cards' ? (
        <FamilyCards
          entries={entries}
          shown={shown}
          charts={charts}
          isPhone={isPhone}
          language={language}
          t={t}
          onRevealAll={() => setShowAll(true)}
          onSelectBox={onSelectBox}
          onOpenZone={onOpenZone}
        />
      ) : (
        <FamilyCurves
          entries={shown}
          charts={charts}
          isPhone={isPhone}
          language={language}
          t={t}
          onOpenZone={onOpenZone}
        />
      )}
      {hidden > 0 ? (
        <button
          type="button"
          className="overview-show-more"
          onClick={() => setShowAll(true)}
        >
          {hidden === 1
            ? t('familyShowRestOne')
            : fillTemplate(t('familyShowRest'), { count: String(hidden) })}
        </button>
      ) : null}
    </div>
  );
}
