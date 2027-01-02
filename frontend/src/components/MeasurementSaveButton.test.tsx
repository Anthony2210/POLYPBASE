import { act, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import MeasurementSaveButton from './MeasurementSaveButton';

const labels = {
  hold: 'Maintenir pour enregistrer',
  save: 'Enregistrer le relevé',
  saving: 'Enregistrement…',
};

function renderHold(onSave = vi.fn(async () => true)) {
  render(
    <MeasurementSaveButton
      isDesktop={false}
      isSaving={false}
      labels={labels}
      onSave={onSave}
    />,
  );
  const button = screen.getByRole('button', { name: labels.hold });
  button.getBoundingClientRect = () =>
    ({
      left: 0,
      top: 0,
      right: 200,
      bottom: 50,
      width: 200,
      height: 50,
    }) as DOMRect;
  return { button, onSave };
}

afterEach(() => {
  vi.useRealTimers();
});

describe('MeasurementSaveButton on touch', () => {
  it('says to hold after a short press and keeps its text', () => {
    vi.useFakeTimers();
    const { button, onSave } = renderHold();
    fireEvent.pointerDown(button, { pointerId: 1, clientX: 100, clientY: 25 });
    fireEvent.pointerUp(button, { pointerId: 1, clientX: 100, clientY: 25 });
    expect(screen.getByText(labels.hold)).toBeTruthy();
    expect(button.textContent).toBe(labels.save);
    act(() => vi.advanceTimersByTime(2000));
    expect(screen.queryByText(labels.hold)).toBeNull();
    expect(onSave).not.toHaveBeenCalled();
  });

  it('cancels the hold when the finger leaves the button', () => {
    vi.useFakeTimers();
    const { button, onSave } = renderHold();
    fireEvent.pointerDown(button, { pointerId: 1, clientX: 100, clientY: 25 });
    fireEvent.pointerMove(button, { pointerId: 1, clientX: 100, clientY: -20 });
    act(() => vi.advanceTimersByTime(1500));
    fireEvent.pointerUp(button, { pointerId: 1, clientX: 100, clientY: -20 });
    expect(onSave).not.toHaveBeenCalled();
    // Leaving is a cancel, not a short press: no hint.
    expect(screen.queryByText(labels.hold)).toBeNull();
    expect(button.className).not.toContain('is-holding');
  });

  it('keeps the hold while the finger stays on the button', () => {
    const { button } = renderHold();
    fireEvent.pointerDown(button, { pointerId: 1, clientX: 100, clientY: 25 });
    fireEvent.pointerMove(button, { pointerId: 1, clientX: 180, clientY: 45 });
    expect(button.className).toContain('is-holding');
  });
});
