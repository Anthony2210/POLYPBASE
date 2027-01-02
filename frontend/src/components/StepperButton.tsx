import styles from './StepperButton.module.css';
import {
  type KeyboardEvent,
  type PointerEvent,
  type ReactNode,
  useEffect,
  useRef,
  useState,
} from 'react';

const REPEAT_DELAY = 340;
const REPEAT_INTERVAL = 95;
/** A finger that moves further than this is scrolling, not stepping. */
const TOUCH_SLOP = 10;

type TouchPress = {
  pointerId: number;
  x: number;
  y: number;
  /** Set once the long press has started repeating. */
  repeating: boolean;
};

export default function StepperButton({
  'aria-label': ariaLabel,
  children,
  onStep,
}: {
  'aria-label': string;
  children: ReactNode;
  onStep: () => void;
}) {
  const delayRef = useRef<number | null>(null);
  const intervalRef = useRef<number | null>(null);
  const touchRef = useRef<TouchPress | null>(null);
  // The pressed look belongs to this button instance alone, so pressing one
  // control can never mark another one pressed, including the same symbol in
  // another field. It clears as soon as this button is released.
  const [isPressed, setIsPressed] = useState(false);

  function clearRepeat() {
    if (delayRef.current != null) {
      window.clearTimeout(delayRef.current);
      delayRef.current = null;
    }

    if (intervalRef.current != null) {
      window.clearInterval(intervalRef.current);
      intervalRef.current = null;
    }

    touchRef.current = null;
    setIsPressed(false);
  }

  useEffect(() => clearRepeat, []);

  function startRepeat(event: PointerEvent<HTMLButtonElement>) {
    event.preventDefault();
    // Preventing native pointer behavior must not leave focus on a previous control.
    event.currentTarget.focus({ preventScroll: true });
    clearRepeat();
    setIsPressed(true);

    if (event.pointerType === 'touch') {
      // A finger may be starting a scroll: nothing changes until it is
      // released in place or held long enough to repeat.
      const press: TouchPress = {
        pointerId: event.pointerId,
        x: event.clientX,
        y: event.clientY,
        repeating: false,
      };
      touchRef.current = press;
      delayRef.current = window.setTimeout(() => {
        press.repeating = true;
        onStep();
        intervalRef.current = window.setInterval(onStep, REPEAT_INTERVAL);
      }, REPEAT_DELAY);
      return;
    }

    onStep();
    delayRef.current = window.setTimeout(() => {
      intervalRef.current = window.setInterval(onStep, REPEAT_INTERVAL);
    }, REPEAT_DELAY);
  }

  function followTouch(event: PointerEvent<HTMLButtonElement>) {
    const press = touchRef.current;
    if (!press || press.repeating || event.pointerId !== press.pointerId)
      return;
    if (
      Math.abs(event.clientX - press.x) > TOUCH_SLOP ||
      Math.abs(event.clientY - press.y) > TOUCH_SLOP
    )
      clearRepeat();
  }

  function endPress(event: PointerEvent<HTMLButtonElement>) {
    const press = touchRef.current;
    // A tap in place applies its single step on release.
    const isTap =
      press != null && !press.repeating && event.pointerId === press.pointerId;
    clearRepeat();
    if (isTap) onStep();
  }

  function handleKeyboard(event: KeyboardEvent<HTMLButtonElement>) {
    if ((event.key === 'Enter' || event.key === ' ') && !event.repeat) {
      event.preventDefault();
      onStep();
    }
  }

  return (
    <button
      type="button"
      className={`count-stepper-button ${styles.root}${isPressed ? ' is-pressed' : ''}`}
      aria-label={ariaLabel}
      onPointerDown={startRepeat}
      onPointerMove={followTouch}
      onPointerUp={endPress}
      onPointerLeave={clearRepeat}
      onPointerCancel={clearRepeat}
      onBlur={clearRepeat}
      onKeyDown={handleKeyboard}
      onContextMenu={(event) => event.preventDefault()}
    >
      {children}
    </button>
  );
}
