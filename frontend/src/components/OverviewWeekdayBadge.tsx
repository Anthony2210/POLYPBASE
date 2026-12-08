import { useCallback, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { ApiError, ApiResourceCancelledError } from '../api/client';
import { useAnchoredPopover } from '../hooks/useAnchoredPopover';
import { getLanguageLocale, type Translator } from '../i18n';
import type { OverviewBox, PlannedWeekday } from '../types';
import { formatWeekdayName } from '../utils/weekday';
import OverviewWeekdayPicker from './OverviewWeekdayPicker';
import styles from './OverviewWeekdayBadge.module.css';

export type SaveOverviewWeekday = (
  boxId: number,
  weekday: PlannedWeekday | null,
) => Promise<void>;

export default function OverviewWeekdayBadge({
  box,
  save,
  disabled,
  t,
}: {
  box: OverviewBox;
  save?: SaveOverviewWeekday;
  disabled: boolean;
  t: Translator;
}) {
  const [isOpen, setIsOpen] = useState(false);
  const [message, setMessage] = useState<{
    type: 'error' | 'success';
    text: string;
  } | null>(null);
  const inFlight = useRef(false);
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const close = useCallback((restoreFocus = false) => {
    setIsOpen(false);
    if (restoreFocus) triggerRef.current?.focus();
  }, []);
  const { anchorRef, panelRef, position, id } =
    useAnchoredPopover<HTMLButtonElement>(isOpen, close, 'end');
  useLayoutEffect(() => {
    if (isOpen && position.visibility === 'visible')
      panelRef.current
        ?.querySelector<HTMLButtonElement>('button[aria-pressed="true"]')
        ?.focus();
  }, [isOpen, panelRef, position.visibility]);

  const label =
    box.planned_weekday == null
      ? t('plannedWeekdayNone')
      : formatWeekdayName(box.planned_weekday, getLanguageLocale(t.language));
  if (!save) return <small className="overview-zone-label">{label}</small>;
  const title = t('overviewPlanningBoxDay').replace('{box}', box.global_code);

  async function apply(weekday: PlannedWeekday | null) {
    close(true);
    if (
      !save ||
      disabled ||
      inFlight.current ||
      box.planned_weekday === weekday
    )
      return;
    inFlight.current = true;
    setMessage(null);
    try {
      await save(box.id, weekday);
      setMessage({ type: 'success', text: t('overviewPlanningQuickSaved') });
    } catch (error) {
      if (error instanceof ApiResourceCancelledError) return;
      setMessage({
        type: 'error',
        text:
          error instanceof ApiError && error.status === 403
            ? t('plannedWeekdayForbidden')
            : t('overviewPlanningSaveError'),
      });
    } finally {
      inFlight.current = false;
    }
  }

  return (
    <>
      <button
        type="button"
        className={`overview-zone-button ${styles.trigger}`}
        ref={(node) => {
          anchorRef.current = node;
          triggerRef.current = node;
        }}
        aria-label={`${label} — ${title}`}
        aria-haspopup="dialog"
        aria-expanded={isOpen}
        aria-controls={isOpen ? id : undefined}
        aria-disabled={disabled || undefined}
        onClick={() => {
          if (disabled || inFlight.current) return;
          setMessage(null);
          setIsOpen(!isOpen);
        }}
      >
        {label}
      </button>
      <small
        role={message?.type === 'error' ? 'alert' : 'status'}
        className={message?.type === 'error' ? 'inline-error' : styles.feedback}
      >
        {message?.text}
      </small>
      {isOpen &&
        createPortal(
          <div
            id={id}
            className={`anchored-popover ${styles.panel}`}
            ref={panelRef}
            style={position}
            role="dialog"
            aria-label={title}
            onBlur={(event) => {
              if (
                !event.currentTarget.contains(event.relatedTarget) &&
                !anchorRef.current?.contains(event.relatedTarget)
              )
                close();
            }}
            onKeyDown={(event) => {
              if (event.key === 'Tab') close(true);
            }}
          >
            <OverviewWeekdayPicker
              boxCode={box.global_code}
              weekday={box.planned_weekday}
              disabled={disabled}
              onChange={(day) => void apply(day)}
              t={t}
            />
          </div>,
          document.body,
        )}
    </>
  );
}
