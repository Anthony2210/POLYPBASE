import { useCallback, useRef, useState } from 'react';
import { ApiError, ApiResourceCancelledError } from '../api/client';
import { getLanguageLocale, type Translator } from '../i18n';
import type { OverviewBox, PlannedWeekday } from '../types';
import { formatWeekdayName, PLANNED_WEEKDAYS } from '../utils/weekday';
import { useConfirmAction } from './ConfirmActionModal';
import SegmentedControl from './SegmentedControl';
import styles from './OverviewPlanningEditor.module.css';

const MAX_BOXES = 100;
const NO_DAY = 'none';

export type SaveOverviewPlanning = (
  boxIds: number[],
  day: PlannedWeekday | null,
) => Promise<void>;

export function useOverviewPlanningEditor(
  boxes: readonly OverviewBox[],
  save: SaveOverviewPlanning | undefined,
  awaitingRefresh: boolean,
  t: Translator,
) {
  const [editing, setEditing] = useState(false);
  const [selected, setSelected] = useState<ReadonlySet<number>>(new Set());
  const [target, setTarget] = useState('');
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<{
    boxId: number | null;
    message: string;
  } | null>(null);
  const inFlight = useRef(false);
  const { confirmAction, confirmActionModal } = useConfirmAction();
  const clearSelection = useCallback(() => setSelected(new Set()), []);
  const selectedBoxes = boxes.filter((box) => selected.has(box.id));
  const overLimit = selectedBoxes.length > MAX_BOXES;
  const day = PLANNED_WEEKDAYS.find((weekday) => String(weekday) === target);
  const bulkDay = target === NO_DAY ? null : day;
  const bulkChanges = selectedBoxes.filter(
    (box) => box.planned_weekday !== bulkDay,
  );
  const disabled = saving || awaitingRefresh;

  function toggle() {
    setEditing(!editing);
    clearSelection();
    setTarget('');
    setError(null);
  }

  function toggleBoxes(group: readonly OverviewBox[]) {
    setSelected((current) => {
      const next = new Set(current);
      if (group.every((box) => current.has(box.id))) {
        for (const box of group) next.delete(box.id);
      } else {
        for (const box of group) next.add(box.id);
      }
      return next;
    });
  }

  async function apply(
    changed: readonly OverviewBox[],
    weekday: PlannedWeekday | null,
    boxId: number | null = null,
  ) {
    if (
      !save ||
      awaitingRefresh ||
      inFlight.current ||
      !changed.length ||
      changed.length > MAX_BOXES
    )
      return;
    inFlight.current = true;
    const locale = getLanguageLocale(t.language);
    const label =
      weekday == null
        ? t('plannedWeekdayNone')
        : formatWeekdayName(weekday, locale);
    try {
      const confirmed = await confirmAction({
        title: t('overviewPlanningConfirmTitle'),
        hideKicker: true,
        message: t(
          changed.length === 1
            ? 'overviewPlanningConfirmOne'
            : 'overviewPlanningConfirmMany',
        )
          .replace(
            '{count}',
            new Intl.NumberFormat(locale).format(changed.length),
          )
          .replace('{day}', label),
        confirmLabel: t('overviewPlanningApply'),
        cancelLabel: t('cancel'),
      });
      if (!confirmed) return;
      setError(null);
      setSaving(true);
      await save(
        changed.map((box) => box.id),
        weekday,
      );
      setSelected((current) => {
        const next = new Set(current);
        for (const box of changed) next.delete(box.id);
        return next;
      });
    } catch (requestError) {
      if (requestError instanceof ApiResourceCancelledError) return;
      const status =
        requestError instanceof ApiError ? requestError.status : null;
      setError({
        boxId,
        message:
          status === 403
            ? t('plannedWeekdayForbidden')
            : t('overviewPlanningSaveError'),
      });
    } finally {
      inFlight.current = false;
      setSaving(false);
    }
  }

  return {
    active: Boolean(save && editing),
    toggle,
    toggleBoxes,
    selected,
    clearSelection,
    selectedCount: selectedBoxes.length,
    overLimit,
    target,
    setTarget,
    disabled,
    saving,
    error,
    confirmActionModal,
    canApply:
      !disabled &&
      !overLimit &&
      bulkDay !== undefined &&
      bulkChanges.length > 0,
    applyBulk: () =>
      !overLimit && bulkDay !== undefined && apply(bulkChanges, bulkDay),
    applyOne: (box: OverviewBox, weekday: PlannedWeekday | null) => {
      if (box.planned_weekday !== weekday) void apply([box], weekday, box.id);
    },
  };
}

type Editor = ReturnType<typeof useOverviewPlanningEditor>;

export function OverviewPlanningToolbar({
  editor,
  t,
}: {
  editor: Editor;
  t: Translator;
}) {
  const locale = getLanguageLocale(t.language);
  return (
    <section className={styles.toolbar} aria-label={t('overviewPlanningEdit')}>
      <div className={styles.actions}>
        <p role="status">
          {t('overviewPlanningSelected').replace(
            '{count}',
            new Intl.NumberFormat(locale).format(editor.selectedCount),
          )}
        </p>
        <label className={styles.field}>
          {t('plannedWeekdayLabel')}
          <select
            value={editor.target}
            onChange={(event) => editor.setTarget(event.target.value)}
            disabled={editor.disabled}
          >
            <option value="">{t('overviewPlanningChooseDay')}</option>
            {PLANNED_WEEKDAYS.map((day) => (
              <option key={day} value={day}>
                {formatWeekdayName(day, locale)}
              </option>
            ))}
            <option value={NO_DAY}>{t('plannedWeekdayNone')}</option>
          </select>
        </label>
        <button
          type="button"
          className="primary-button"
          disabled={!editor.canApply}
          onClick={() => void editor.applyBulk()}
        >
          {editor.saving ? t('saving') : t('overviewPlanningApply')}
        </button>
      </div>
      {editor.overLimit && (
        <p className="inline-error" role="alert">
          {t('overviewPlanningLimitError').replace(
            '{max}',
            new Intl.NumberFormat(locale).format(MAX_BOXES),
          )}
        </p>
      )}
      {editor.error?.boxId === null && (
        <p className="inline-error" role="alert">
          {editor.error.message}
        </p>
      )}
    </section>
  );
}

export function OverviewPlanningCard({
  box,
  editor,
  t,
}: {
  box: OverviewBox;
  editor: Editor;
  t: Translator;
}) {
  const locale = getLanguageLocale(t.language);
  const options = [
    ...PLANNED_WEEKDAYS.map((weekday) => ({
      value: String(weekday),
      label: formatWeekdayName(weekday, locale, 'short'),
      ariaLabel: formatWeekdayName(weekday, locale),
    })),
    {
      value: NO_DAY,
      label: t('plannedWeekdayValueNone'),
      ariaLabel: t('plannedWeekdayNone'),
    },
  ];
  return (
    <div className={styles.cardControls}>
      <label className={styles.selection}>
        <input
          type="checkbox"
          checked={editor.selected.has(box.id)}
          onChange={() => editor.toggleBoxes([box])}
          disabled={editor.disabled}
        />
        {t('overviewPlanningSelectBox').replace('{box}', box.global_code)}
      </label>
      <SegmentedControl
        compact
        manual
        disabled={editor.disabled}
        label={t('overviewPlanningBoxDay').replace('{box}', box.global_code)}
        value={
          box.planned_weekday == null ? NO_DAY : String(box.planned_weekday)
        }
        options={options}
        onChange={(value) => {
          const day = PLANNED_WEEKDAYS.find(
            (weekday) => String(weekday) === value,
          );
          if (value === NO_DAY || day !== undefined)
            editor.applyOne(box, day ?? null);
        }}
      />
      {editor.error?.boxId === box.id && (
        <p className="inline-error" role="alert">
          {editor.error.message}
        </p>
      )}
    </div>
  );
}

export function OverviewPlanningGroup({
  boxes,
  heading,
  editor,
  t,
}: {
  boxes: readonly OverviewBox[];
  heading: string | null;
  editor: Editor;
  t: Translator;
}) {
  const count = boxes.filter((box) => editor.selected.has(box.id)).length;
  const pressed = count === boxes.length ? true : count > 0 ? 'mixed' : false;
  return (
    <button
      type="button"
      className="secondary-button"
      aria-pressed={pressed}
      disabled={editor.disabled}
      onClick={() => editor.toggleBoxes(boxes)}
    >
      {heading === null
        ? t('overviewPlanningSelectAll')
        : t('overviewPlanningSelectGroup').replace('{group}', heading)}
    </button>
  );
}
