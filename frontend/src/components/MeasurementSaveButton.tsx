import styles from './MeasurementSaveButton.module.css';
import {
  type CSSProperties,
  type PointerEvent as ReactPointerEvent,
  useEffect,
  useRef,
  useState,
} from 'react';

import { triggerHaptic } from '../utils/haptics';

type MeasurementSaveButtonLabels = {
  hold: string;
  save: string;
  saving: string;
};

export default function MeasurementSaveButton({
  isDesktop,
  isDisabled = false,
  isSaving,
  labels,
  onSave,
}: {
  isDesktop: boolean;
  isDisabled?: boolean;
  isSaving: boolean;
  labels: MeasurementSaveButtonLabels;
  onSave: () => Promise<boolean>;
}) {
  const holdDuration = 700;
  const hintDuration = 1600;
  const frameRef = useRef<number | null>(null);
  const holdStartRef = useRef<number | null>(null);
  const holdPointerRef = useRef<number | null>(null);
  const hintTimerRef = useRef<number | null>(null);
  const buttonRef = useRef<HTMLButtonElement | null>(null);
  const [isHolding, setIsHolding] = useState(false);
  const [holdProgress, setHoldProgress] = useState(0);
  const [isHintVisible, setIsHintVisible] = useState(false);

  useEffect(
    () => () => {
      if (frameRef.current != null) {
        window.cancelAnimationFrame(frameRef.current);
      }
      if (hintTimerRef.current != null) {
        window.clearTimeout(hintTimerRef.current);
      }
    },
    [],
  );

  /** A press released too early says how to save, then fades away. */
  function showHint() {
    if (hintTimerRef.current != null) window.clearTimeout(hintTimerRef.current);
    setIsHintVisible(true);
    hintTimerRef.current = window.setTimeout(() => {
      hintTimerRef.current = null;
      setIsHintVisible(false);
    }, hintDuration);
  }

  function cancelHold() {
    if (frameRef.current != null) {
      window.cancelAnimationFrame(frameRef.current);
      frameRef.current = null;
    }
    holdStartRef.current = null;
    holdPointerRef.current = null;
    setIsHolding(false);
    setHoldProgress(0);
  }

  function releaseHold() {
    const wasHolding = holdStartRef.current != null;
    cancelHold();
    if (wasHolding) showHint();
  }

  /**
   * Touch keeps the pointer on the button it started on, so leaving the
   * button is read from the pointer's position, not from pointerleave.
   */
  function followHold(event: ReactPointerEvent<HTMLButtonElement>) {
    if (
      holdStartRef.current == null ||
      event.pointerId !== holdPointerRef.current
    )
      return;
    const rect = event.currentTarget.getBoundingClientRect();
    if (
      event.clientX < rect.left ||
      event.clientX > rect.right ||
      event.clientY < rect.top ||
      event.clientY > rect.bottom
    )
      cancelHold();
  }

  function completeHold() {
    frameRef.current = null;
    holdStartRef.current = null;
    holdPointerRef.current = null;
    setHoldProgress(1);
    setIsHolding(false);
    if (buttonRef.current?.form && !buttonRef.current.form.reportValidity()) {
      setHoldProgress(0);
      return;
    }
    triggerHaptic(10);
    void onSave();
  }

  function updateHoldProgress(timestamp: number) {
    if (holdStartRef.current == null) return;

    const progress = Math.min(
      (timestamp - holdStartRef.current) / holdDuration,
      1,
    );
    setHoldProgress(progress);

    if (progress >= 1) {
      completeHold();
      return;
    }

    frameRef.current = window.requestAnimationFrame(updateHoldProgress);
  }

  function startHold(event: ReactPointerEvent<HTMLButtonElement>) {
    if (isDisabled || isSaving) return;

    holdPointerRef.current = event.pointerId;
    holdStartRef.current = performance.now();
    setIsHolding(true);
    setHoldProgress(0);
    frameRef.current = window.requestAnimationFrame(updateHoldProgress);
  }

  if (isDesktop) {
    return (
      <button
        className={`measurement-save-button ${styles.root}`}
        type="submit"
        disabled={isDisabled || isSaving}
      >
        <span>{isSaving ? labels.saving : labels.save}</span>
      </button>
    );
  }

  const buttonClass = [
    'measurement-save-button',
    styles.root,
    'is-hold-action',
    isHolding ? 'is-holding' : '',
  ]
    .filter(Boolean)
    .join(' ');

  return (
    <span className={styles.holdAction}>
      <button
        ref={buttonRef}
        className={buttonClass}
        type="button"
        disabled={isDisabled || isSaving}
        title={labels.hold}
        aria-label={labels.hold}
        style={
          {
            '--hold-progress': `${holdProgress * 360}deg`,
            userSelect: 'none',
            WebkitUserSelect: 'none',
          } as CSSProperties
        }
        onPointerDown={startHold}
        onPointerMove={followHold}
        onPointerUp={releaseHold}
        onPointerCancel={cancelHold}
        onPointerLeave={cancelHold}
        onContextMenu={(event) => event.preventDefault()}
        onKeyDown={(event) => {
          if (event.key === 'Enter' || event.key === ' ') {
            event.preventDefault();
            if (isDisabled || isSaving) return;
            if (
              event.currentTarget.form &&
              !event.currentTarget.form.reportValidity()
            ) {
              return;
            }
            void onSave();
          }
        }}
      >
        <span className="hold-save-progress" aria-hidden="true" />
        <span>{isSaving ? labels.saving : labels.save}</span>
      </button>
      {/* The button's accessible name already says to hold it. */}
      {isHintVisible ? (
        <span className={styles.hint} aria-hidden="true">
          {labels.hold}
        </span>
      ) : null}
    </span>
  );
}
