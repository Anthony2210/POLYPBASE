import { useMemo, useState } from 'react';

import { getBoxStatusPresentation } from '../boxStatus';
import { useIsPhoneLayout } from '../hooks/useIsPhoneLayout';
import { getLanguageLocale, type Language, type Translator } from '../i18n';
import type { LineageGraph, LineageGraphNode } from '../types';
import { formatDisplayCalendarDate } from '../utils/dateFormat';
import { createOneDecimalFormatter } from '../utils/environmentFormat';
import {
  buildFamily,
  FAMILY_VISIBLE_ROWS,
  type Family,
  type FamilyRow,
  limitFamily,
  localIsoDate,
} from '../utils/familyTimeline';
import { fillTemplate } from '../utils/template';
import FamilyCurves from './FamilyCurves';
import FamilyFrieze from './FamilyFrieze';
import FamilyList from './FamilyList';
import SegmentedControl from './SegmentedControl';
import styles from './FamilyTimeline.module.css';

type View = 'timeline' | 'curves';

export type FamilyFormat = {
  date: (value: string | null | undefined) => string | null;
  setpoint: (node: LineageGraphNode) => string | null;
  polyps: (row: FamilyRow) => string | null;
};

export default function FamilyTimeline({
  graph,
  language,
  t,
  onSelectBox,
}: {
  graph: LineageGraph;
  language: Language;
  t: Translator;
  onSelectBox: (boxId: number, globalCode: string) => void;
}) {
  const isPhone = useIsPhoneLayout();
  const [view, setView] = useState<View>('timeline');
  const [selectedId, setSelectedId] = useState(graph.root_box_id);
  const [showAll, setShowAll] = useState(false);
  const fullFamily = useMemo(() => buildFamily(graph, localIsoDate()), [graph]);
  const family = showAll
    ? fullFamily
    : limitFamily(fullFamily, FAMILY_VISIBLE_ROWS);
  const hiddenCount = fullFamily.rows.length - family.rows.length;
  const format = useMemo(() => createFormat(language), [language]);
  const truncated = graph.truncated ? (
    <p className={styles.notice} role="status">
      {fillTemplate(t('familyTruncated'), { count: String(graph.max_nodes) })}
    </p>
  ) : null;

  if (isPhone)
    return (
      <div className={styles.root}>
        {truncated}
        <FamilyList
          family={fullFamily}
          format={format}
          language={language}
          t={t}
          onOpenBox={onSelectBox}
        />
      </div>
    );

  if (!graph.edges.length)
    return (
      <div className={`${styles.root} ${styles.empty}`}>
        <p className={styles.emptyText}>{t('familyMotherUnknown')}</p>
        <p className={styles.emptyText}>{t('familyNoTransplant')}</p>
      </div>
    );

  const selected =
    family.rows.find((row) => row.node.id === selectedId) ??
    family.rows.find((row) => row.node.id === family.rootId);

  return (
    <div className={styles.root}>
      {truncated}
      <div className={styles.toolbar}>
        <SegmentedControl
          compact
          label={t('familyViewLabel')}
          options={[
            { value: 'timeline', label: t('familyViewTimeline') },
            { value: 'curves', label: t('familyViewCurves') },
          ]}
          value={view}
          onChange={setView}
        />
        <FamilyLegend t={t} family={family} view={view} />
      </div>
      {view === 'timeline' ? (
        <FamilyFrieze
          family={family}
          format={format}
          language={language}
          selectedId={selected?.node.id ?? null}
          t={t}
          onSelect={setSelectedId}
        />
      ) : (
        <FamilyCurves
          family={family}
          selectedId={selected?.node.id ?? null}
          t={t}
          onSelect={setSelectedId}
        />
      )}
      {hiddenCount > 0 ? (
        <button
          type="button"
          className={`secondary-button ${styles.showRest}`}
          onClick={() => setShowAll(true)}
        >
          {fillTemplate(t('familyShowRest'), { count: String(hiddenCount) })}
        </button>
      ) : null}
      <FamilySummary
        family={family}
        format={format}
        language={language}
        row={selected ?? null}
        t={t}
        onOpenBox={onSelectBox}
      />
      <FamilyDataTable
        family={family}
        format={format}
        language={language}
        t={t}
      />
    </div>
  );
}

function createFormat(language: Language): FamilyFormat {
  const decimal = createOneDecimalFormatter(getLanguageLocale(language));
  return {
    date: formatDisplayCalendarDate,
    setpoint: (node) => {
      const value =
        node.setpoint_temperature_c == null
          ? Number.NaN
          : Number(node.setpoint_temperature_c);
      // INVARIANT: 0 °C is a setpoint; only an unknown value shows nothing.
      return Number.isFinite(value) ? `${decimal.format(value)} °C` : null;
    },
    polyps: (row) =>
      row.lastRecord
        ? `${row.lastRecord.polyp_count}${row.lastRecord.polyp_count_estimated === true ? '*' : ''}`
        : null,
  };
}

function FamilyLegend({
  family,
  t,
  view,
}: {
  family: Family;
  t: Translator;
  view: View;
}) {
  if (view !== 'timeline') return null;
  const hasRecovered = family.links.some((link) => link.isRecovered);
  const hasRecorded = family.links.some((link) => !link.isRecovered);
  const hasEstimate = family.rows.some(
    (row) => row.lastRecord?.polyp_count_estimated === true,
  );
  return (
    <ul className={styles.legend}>
      <li className={styles.legendItem}>
        <span className={styles.legendDot} aria-hidden="true" />
        {t('ephyraeFull')}
      </li>
      {hasRecorded ? (
        <li className={styles.legendItem}>
          <span className={styles.legendLine} aria-hidden="true" />
          {t('subcultureEvent')}
        </li>
      ) : null}
      {hasRecovered ? (
        <li className={styles.legendItem}>
          <span
            className={`${styles.legendLine} ${styles.isRecovered}`}
            aria-hidden="true"
          />
          {t('familyRecoveredLink')}
        </li>
      ) : null}
      {hasEstimate ? (
        <li className={styles.legendItem}>* {t('measurementEstimation')}</li>
      ) : null}
    </ul>
  );
}

function FamilySummary({
  family,
  format,
  language,
  row,
  t,
  onOpenBox,
}: {
  family: Family;
  format: FamilyFormat;
  language: Language;
  row: FamilyRow | null;
  t: Translator;
  onOpenBox: (boxId: number, globalCode: string) => void;
}) {
  // The panel keeps its size whatever is selected, so nothing moves on click.
  if (!row) return <section className={styles.summary} />;
  const { node } = row;
  const status = getBoxStatusPresentation(node.status, language);
  const codes = (ids: number[]) =>
    ids
      .map((id) => family.rows.find((item) => item.node.id === id)?.node)
      .filter((item): item is LineageGraphNode => item != null)
      .map((item) => item.global_code)
      .join(', ');
  const setpoint = format.setpoint(node);
  const location = [node.setpoint_thermal_zone_name, setpoint]
    .filter(Boolean)
    .join(', ');
  const latest = row.lastRecord;
  return (
    <section className={styles.summary} aria-live="polite">
      <div className={styles.summaryHeading}>
        <h3 className={styles.summaryTitle}>{node.global_code}</h3>
        <span className={`box-life-status is-${status.tone}`}>
          {status.label}
        </span>
        {node.id === family.rootId ? (
          <span className={styles.currentTag}>{t('familyCurrentBox')}</span>
        ) : (
          <button
            type="button"
            className="secondary-button compact-button"
            onClick={() => onOpenBox(node.id, node.global_code)}
          >
            {t('createBoxOpenCreated')}
          </button>
        )}
      </div>
      <dl className={styles.summaryFacts}>
        <SummaryFact label={t('commonSpecies')} value={node.species_name} />
        <SummaryFact label={t('targetTemperature')} value={location} />
        <SummaryFact
          label={t('firstMeasurementOn')}
          value={
            format.date(node.first_record_on) ?? t('boxInventoryNoMeasurement')
          }
        />
        <SummaryFact
          label={t('commonLatestRecord')}
          value={
            latest
              ? `${format.date(latest.measured_on) ?? ''}, ${format.polyps(row)} ${t('polyps').toLocaleLowerCase(getLanguageLocale(language))}, ${latest.ephyrae_count}${latest.ephyrae_count_estimated === true ? '*' : ''} ${t('ephyraeFull').toLocaleLowerCase(getLanguageLocale(language))}`
              : t('boxInventoryNoMeasurement')
          }
        />
        <SummaryFact
          label={t('familyMother')}
          value={codes(row.parentIds) || t('familyMotherUnknown')}
        />
        <SummaryFact
          label={t('familyDaughters')}
          value={codes(row.childIds) || t('familyNoTransplant')}
        />
      </dl>
    </section>
  );
}

function SummaryFact({ label, value }: { label: string; value: string }) {
  return (
    <div>
      <dt className={styles.factLabel}>{label}</dt>
      <dd className={styles.factValue}>{value || '—'}</dd>
    </div>
  );
}

/** Text equivalent of both views for assistive technology. */
function FamilyDataTable({
  family,
  format,
  language,
  t,
}: {
  family: Family;
  format: FamilyFormat;
  language: Language;
  t: Translator;
}) {
  const codeById = new Map(
    family.rows.map((row) => [row.node.id, row.node.global_code]),
  );
  return (
    <table className="sr-only">
      <caption>{t('familyDataCaption')}</caption>
      <thead>
        <tr>
          <th scope="col">{t('commonBox')}</th>
          <th scope="col">{t('commonStatus')}</th>
          <th scope="col">{t('firstMeasurementOn')}</th>
          <th scope="col">{t('commonLatestRecord')}</th>
          <th scope="col">{t('polyps')}</th>
          <th scope="col">{t('boxDetailsHistoryLabel')}</th>
          <th scope="col">{t('targetTemperature')}</th>
          <th scope="col">{t('familyMother')}</th>
          <th scope="col">{t('familyGivenPolyps')}</th>
          <th scope="col">{t('ephyraeFull')}</th>
        </tr>
      </thead>
      <tbody>
        {family.rows.map((row) => {
          const incoming = family.links.filter(
            (link) => link.childId === row.node.id,
          );
          return (
            <tr key={row.node.id}>
              <th scope="row">
                {row.node.global_code}
                {row.node.id === family.rootId
                  ? `, ${t('familyCurrentBox')}`
                  : ''}
              </th>
              <td>
                {getBoxStatusPresentation(row.node.status, language).label}
              </td>
              <td>{format.date(row.node.first_record_on)}</td>
              <td>{format.date(row.node.last_record_on)}</td>
              <td>{format.polyps(row)}</td>
              <td>
                {row.recordSegments
                  .map((segment) =>
                    segment
                      .map(
                        (record) =>
                          `${format.date(record.measured_on) ?? ''}: ${record.polyp_count}${record.polyp_count_estimated === true ? '*' : ''}`,
                      )
                      .join(' → '),
                  )
                  .join(' | ')}
              </td>
              <td>{format.setpoint(row.node)}</td>
              <td>
                {incoming
                  .map((link) =>
                    [
                      codeById.get(link.parentId),
                      format.date(link.eventDate),
                      link.isRecovered ? t('familyRecoveredLink') : null,
                    ]
                      .filter(Boolean)
                      .join(', '),
                  )
                  .join('; ')}
              </td>
              <td>
                {incoming
                  .map((link) => link.allocatedPolyps)
                  .filter((count): count is number => count != null)
                  .join('; ')}
              </td>
              <td>
                {row.ephyraePeaks
                  .map((peak) =>
                    fillTemplate(t('familyEphyraePeak'), {
                      count: String(peak.ephyrae_count),
                      date: format.date(peak.measured_on) ?? '',
                    }),
                  )
                  .join('; ')}
              </td>
            </tr>
          );
        })}
      </tbody>
    </table>
  );
}
