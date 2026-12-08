import { useState, type MouseEvent, type ReactNode } from 'react';
import { getLanguageLocale, type Translator } from '../i18n';
import type { OverviewBox } from '../types';
import { groupOverviewEntries } from './overviewPlanning';
import {
  OverviewPlanningCard,
  OverviewPlanningGroup,
  OverviewPlanningToolbar,
  type SaveOverviewPlanning,
  useOverviewPlanningEditor,
} from './OverviewPlanningEditor';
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
      className="inventory-box-link"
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
  options,
  selected,
  onChange,
  t,
}: {
  label: string;
  options: Choice[];
  selected: string[];
  onChange: (selection: string[]) => void;
  t: Translator;
}) {
  return (
    <div className={styles.filter}>
      <label className={styles.field}>
        {label}
        <select
          value=""
          onChange={(event) => onChange([...selected, event.target.value])}
        >
          <option value="" disabled>
            {t('overviewPlanningAddFilter')}
          </option>
          {options
            .filter(({ id }) => !selected.includes(id))
            .map(({ id, label }) => (
              <option key={id} value={id}>
                {label}
              </option>
            ))}
        </select>
      </label>
      <div className={styles.chips}>
        {options
          .filter(({ id }) => selected.includes(id))
          .map(({ id, label }) => (
            <button
              type="button"
              className={`secondary-button ${styles.chip}`}
              key={id}
              aria-label={t('overviewPlanningRemoveFilter').replace(
                '{filter}',
                label,
              )}
              onClick={() => onChange(selected.filter((value) => value !== id))}
            >
              {label} <span aria-hidden="true">×</span>
            </button>
          ))}
      </div>
    </div>
  );
}

const zoneKey = (box: OverviewBox) => String(box.thermal_zone?.id ?? 'none');

export default function OverviewPlanningPage({
  boxes,
  save,
  awaitingRefresh,
  onOpen,
  speciesLabel,
  t,
}: {
  boxes: readonly OverviewBox[];
  save: SaveOverviewPlanning;
  awaitingRefresh: boolean;
  onOpen: (id: number) => void;
  speciesLabel: (box: OverviewBox) => ReactNode;
  t: Translator;
}) {
  const [species, setSpecies] = useState<string[]>([]);
  const [locations, setLocations] = useState<string[]>([]);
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
  const filtered = boxes
    .filter(
      (box) =>
        (!species.length || species.includes(box.species_name)) &&
        (!locations.length || locations.includes(zoneKey(box))),
    )
    .sort((a, b) =>
      a.global_code.localeCompare(b.global_code, locale, { numeric: true }),
    );
  const editor = useOverviewPlanningEditor(filtered, save, awaitingRefresh, t);
  const groups = groupOverviewEntries(
    filtered.map((box) => ({ box })),
    'weekday',
    t,
  );
  return (
    <>
      <div className={styles.filters}>
        <PlanningFilter
          label={t('commonSpecies')}
          options={speciesOptions}
          selected={species}
          onChange={(value) => {
            editor.clearSelection();
            setSpecies(value);
          }}
          t={t}
        />
        <PlanningFilter
          label={t('zoneLabel')}
          options={locationOptions}
          selected={locations}
          onChange={(value) => {
            editor.clearSelection();
            setLocations(value);
          }}
          t={t}
        />
      </div>
      {groups.map(({ id, heading, entries }) => (
        <section key={id} className={styles.group}>
          <header className={styles.groupHeader}>
            <h2>{heading}</h2>
            <OverviewPlanningGroup
              boxes={entries.map(({ box }) => box)}
              heading={heading}
              editor={editor}
              t={t}
            />
          </header>
          <ul className={styles.rows}>
            {entries.map(({ box }) => (
              <li key={box.id} className={styles.row}>
                <input
                  type="checkbox"
                  aria-label={t('overviewPlanningSelectBox').replace(
                    '{box}',
                    box.global_code,
                  )}
                  checked={editor.selected.has(box.id)}
                  onChange={() => editor.toggleBoxes([box])}
                  disabled={editor.disabled}
                />
                <OverviewBoxLink box={box} onOpen={onOpen} />
                <span>{speciesLabel(box)}</span>
                <span>{box.thermal_zone?.name ?? t('noZone')}</span>
                <OverviewPlanningCard box={box} editor={editor} t={t} />
              </li>
            ))}
          </ul>
        </section>
      ))}
      {!groups.length && (
        <p>{t(boxes.length ? 'overviewEmpty' : 'weeklyNoActiveBoxes')}</p>
      )}
      <OverviewPlanningToolbar editor={editor} t={t} />
      {editor.confirmActionModal}
    </>
  );
}
