import { act, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import StepperButton from './StepperButton';

function renderStepper() {
  const onStep = vi.fn();
  render(
    <StepperButton aria-label="Polypes +1" onStep={onStep}>
      +
    </StepperButton>,
  );
  return { button: screen.getByRole('button'), onStep };
}

const at = (x: number, y: number, pointerType = 'touch') => ({
  pointerId: 1,
  pointerType,
  clientX: x,
  clientY: y,
});

beforeEach(() => {
  vi.useFakeTimers();
});

afterEach(() => {
  vi.useRealTimers();
});

describe('StepperButton', () => {
  it('steps once on release of a touch tap', () => {
    const { button, onStep } = renderStepper();
    fireEvent.pointerDown(button, at(10, 10));
    expect(onStep).not.toHaveBeenCalled();
    fireEvent.pointerUp(button, at(11, 12));
    expect(onStep).toHaveBeenCalledOnce();
  });

  it('changes nothing when a touch starts a scroll', () => {
    const { button, onStep } = renderStepper();
    fireEvent.pointerDown(button, at(10, 10));
    fireEvent.pointerMove(button, at(10, 40));
    fireEvent.pointerUp(button, at(10, 40));
    fireEvent.pointerDown(button, at(10, 10));
    fireEvent.pointerCancel(button, at(10, 12));
    act(() => vi.advanceTimersByTime(1000));
    expect(onStep).not.toHaveBeenCalled();
  });

  it('repeats on a long touch press without an extra step on release', () => {
    const { button, onStep } = renderStepper();
    fireEvent.pointerDown(button, at(10, 10));
    act(() => vi.advanceTimersByTime(339));
    expect(onStep).not.toHaveBeenCalled();
    act(() => vi.advanceTimersByTime(1 + 95 * 3));
    expect(onStep).toHaveBeenCalledTimes(4);
    fireEvent.pointerUp(button, at(10, 10));
    act(() => vi.advanceTimersByTime(500));
    expect(onStep).toHaveBeenCalledTimes(4);
  });

  it('keeps the mouse stepping on press and repeating', () => {
    const { button, onStep } = renderStepper();
    fireEvent.pointerDown(button, at(10, 10, 'mouse'));
    expect(onStep).toHaveBeenCalledOnce();
    act(() => vi.advanceTimersByTime(340 + 95));
    expect(onStep).toHaveBeenCalledTimes(2);
    fireEvent.pointerUp(button, at(10, 10, 'mouse'));
    expect(onStep).toHaveBeenCalledTimes(2);
  });

  it('keeps one step per key press', () => {
    const { button, onStep } = renderStepper();
    fireEvent.keyDown(button, { key: 'Enter' });
    fireEvent.keyDown(button, { key: 'Enter', repeat: true });
    fireEvent.keyDown(button, { key: ' ' });
    expect(onStep).toHaveBeenCalledTimes(2);
  });
});
