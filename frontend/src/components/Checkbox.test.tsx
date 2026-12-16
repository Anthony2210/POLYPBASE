import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';

import Checkbox from './Checkbox';

describe('Checkbox', () => {
  it('uses the label as the accessible name and toggles from the whole label', async () => {
    const user = userEvent.setup();
    const onChange = vi.fn();
    render(
      <Checkbox label="Recorded count" checked={false} onChange={onChange} />,
    );

    const box = screen.getByRole('checkbox', { name: 'Recorded count' });
    expect(box).toBeInstanceOf(HTMLInputElement);
    expect((box as HTMLInputElement).checked).toBe(false);

    await user.click(screen.getByText('Recorded count'));
    expect(onChange).toHaveBeenCalledWith(true);
  });

  it('renders optional secondary text below the label', () => {
    render(
      <Checkbox
        label="Recorded count"
        secondary="Optional detail"
        checked
        onChange={() => undefined}
      />,
    );
    expect(screen.getByText('Optional detail')).toBeTruthy();
  });

  it('sets the indeterminate state only when requested', () => {
    const { rerender } = render(
      <Checkbox label="Partial" checked={false} onChange={() => undefined} />,
    );
    const box = screen.getByRole('checkbox') as HTMLInputElement;
    expect(box.indeterminate).toBe(false);

    rerender(
      <Checkbox
        label="Partial"
        checked={false}
        indeterminate
        onChange={() => undefined}
      />,
    );
    expect(box.indeterminate).toBe(true);
  });

  it('disables the box and ignores clicks when disabled', async () => {
    const user = userEvent.setup();
    const onChange = vi.fn();
    render(<Checkbox label="Disabled" checked disabled onChange={onChange} />);

    const box = screen.getByRole('checkbox') as HTMLInputElement;
    expect(box.disabled).toBe(true);
    await user.click(box);
    expect(onChange).not.toHaveBeenCalled();
  });
});
