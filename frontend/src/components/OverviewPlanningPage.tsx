import type { OverviewEditorState } from '../utils/overviewMemory';
import {
  useLayoutEffect,
  useState,
  type MouseEvent,
  type ReactNode,
} from 'react';
import { getLanguageLocale, type Translator } from '../i18n';
import type { OverviewBox } from '../types';
import {
  compareWeeklyRecording,
  groupOverviewEntries,
} from './overviewPlanning';
import OverviewWeekdayBadge, {
  type SaveOverviewWeekday,
} from './OverviewWeekdayBadge';
import BoxTrackingPreview from './BoxTrackingPreview';
import OverviewFilterBar, {
  OverviewSearchField,
  OverviewGroupField,
  OverviewSortField,
  type OverviewSortOrder,
} from './OverviewFilterBar';
import type { OverviewGrouping } from './overviewPlanning';
import type { OverviewPlanningWrites } from '../utils/overviewPlanningWrites';
import styles from './OverviewPlanningEditor.module.css';

export function OverviewBoxLink({
  box,
  onOpen,
}: {
  box: OverviewBox;
  onOpen: (id: number) => void;
}) {
  return (
    <a
      className={`inventory-box-link ${styles.compactLink}`}
      href={`/boxes/${encodeURIComponent(box.global_code)}`}
      onClick={(event) => followOverviewLink(event, () => onOpen(box.id))}
    >
      {box.global_code}
    </a>
  );
}

export function followOverviewLink(
  event: MouseEvent<HTMLAnchorElement>,
  open: () => void,
) {
  if (
    event.button !== 0 ||
    event.ctrlKey ||
    event.metaKey ||
    event.shiftKey ||
    event.altKey
  )
    return;
  event.preventDefault();
  open();
}

type Choice = { id: string; label: string };

function PlanningFilter({
  label,
  all,
  options,
  selected,
  onChange,
}: {
  label: string;
  all: string;
  options: Choice[];
  selected: string;
  onChange: (selection: string) => void;
}) {
  return (
    <label>
      <span>{label}</span>
      <select
        value={selected}
        onChange={(event) => onChange(event.target.value)}
      >
        <option value="">{all}</option>
        {options.map(({ id, label }) => (
          <option key={id} value={id}>
            {label}
          </option>
        ))}
      </select>
    </label>
  );
}

const zoneKey = (box: OverviewBox) => String(box.thermal_zone?.id ?? 'none');

export default function OverviewPlanningPage({
  boxes,
  save,
  planningWrites,
  defaultGrouping = 'weekday',
  memory,
  onOpen,
  speciesLabel,
  t,
}: {
  boxes: readonly OverviewBox[];
  save: SaveOverviewWeekday;
  planningWrites: OverviewPlanningWrites;
  defaultGrouping?: OverviewGrouping;
  memory?: OverviewEditorState;
  onOpen: (id: number) => void;
  speciesLabel: (box: OverviewBox) => ReactNode;
  t: Translator;
}) {
  const [query, setQuery] = useState(memory?.query ?? '');
  const [manualGrouping, setManualGrouping] = useState<OverviewGrouping | null>(
    memory?.grouping ?? null,
  );
  const grouping = manualGrouping ?? defaultGrouping;
  const [sort, setSort] = useState<OverviewSortOrder>(memory?.sort ?? 'oldest');
  const [species, setSpecies] = useState(memory?.species ?? '');
  const [locations, setLocations] = useState(memory?.locations ?? '');
  useLayoutEffect(() => {
    if (memory)
      Object.assign(memory, {
        query,
        grouping: manualGrouping,
        sort,
        species,
        locations,
      });
  }, [locations, manualGrouping, memory, query, sort, species]);
  const locale = getLanguageLocale(t.language);
  const byLabel = (a: Choice, b: Choice) =>
    a.label.localeCompare(b.label, locale);
  const speciesOptions = [...new Set(boxes.map((box) => box.species_name))]
    .map((name) => ({ id: name, label: name }))
    .sort(byLabel);
  const locationOptions = [
    ...new Map(
      boxes.map((box) => [zoneKey(box), box.thermal_zone?.name ?? t('noZone')]),
    ),
  ]
    .map(([id, label]) => ({ id, label }))
    .sort(byLabel);
  const search = query.trim().toLocaleLowerCase(locale);
  const compareCode = new Intl.Collator(locale, { numeric: true }).compare;
  const filtered = boxes
    .filter(
      (box) =>
        (!species || species === box.species_name) &&
        (!locations || locations === zoneKey(box)) &&
        (!search ||
          [
            box.global_code,
            box.species_name,
            box.strain_code,
            box.thermal_zone?.name,
          ]
            .filter(Boolean)
            .join(' ')
            .toLocaleLowerCase(locale)
            .includes(search)),
    )
    .sort((a, b) => {
      const aDate = a.measurements[a.measurements.length - 1]?.date ?? '';
      const bDate = b.measurements[b.measurements.length - 1]?.date ?? '';
      return (
        compareWeeklyRecording(a, b) ||
        (sort === 'oldest'
          ? aDate.localeCompare(bDate)
          : bDate.localeCompare(aDate)) ||
        compareCode(a.global_code, b.global_code)
      );
    });
  const groups = groupOverviewEntries(
    filtered.map((box) => ({ box })),
    grouping,
    t,
  );
  return (
    <>
      <OverviewFilterBar
        includeLocation
        shown={filtered.length}
        total={boxes.length}
        t={t}
        onReset={
          query ||
          species ||
          locations ||
          sort !== 'oldest' ||
          grouping !== defaultGrouping
            ? () => {
                setQuery('');
                setSpecies('');
                setLocations('');
                setManualGrouping(null);
                setSort('oldest');
              }
            : undefined
        }
      >
        <OverviewSearchField query={query} onChange={setQuery} t={t} />
        <PlanningFilter
          label={t('commonSpecies')}
          all={t('overviewFilterAllSpecies')}
          options={speciesOptions}
          selected={species}
          onChange={setSpecies}
        />
        <PlanningFilter
          label={t('zoneLabel')}
          all={t('boxInventoryLocationAll')}
          options={locationOptions}
          selected={locations}
          onChange={setLocations}
        />
        <OverviewGroupField
          grouping={grouping}
          onChange={setManualGrouping}
          t={t}
        />
        <OverviewSortField sort={sort} onChange={setSort} t={t} />
      </OverviewFilterBar>
      {groups.map(({ id, heading, entries }) => (
        <section key={id} className={styles.group}>
          <header className={styles.groupHeader}>
            {heading && <h2>{heading}</h2>}
          </header>
          <ul className={styles.rows}>
            {entries.map(({ box }) => (
              <li key={box.id} className={styles.row}>
                <BoxTrackingPreview
                  boxId={box.id}
                  code={box.global_code}
                  inventoryLink
                  speciesName={box.species_name}
                  language={t.language}
                  onOpenBox={onOpen}
                  t={t}
                />
                <span className={styles.species}>{speciesLabel(box)}</span>
                <span>{box.thermal_zone?.name ?? t('noZone')}</span>
                <OverviewWeekdayBadge
                  box={box}
                  save={save}
                  pending={planningWrites[box.id]}
                  t={t}
                />
              </li>
            ))}
          </ul>
        </section>
      ))}
      {!groups.length && (
        <p>{t(boxes.length ? 'overviewEmpty' : 'weeklyNoActiveBoxes')}</p>
      )}
    </>
  );
}
