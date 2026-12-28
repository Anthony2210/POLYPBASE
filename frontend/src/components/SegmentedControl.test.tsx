import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { useState } from 'react';
import { describe, expect, it, vi } from 'vitest';

import SegmentedControl from './SegmentedControl';

type Status = 'active' | 'inactive' | 'all';

const options: readonly { value: Status; label: string }[] = [
  { value: 'active', label: 'Active' },
  { value: 'inactive', label: 'Inactive' },
  { value: 'all', label: 'All' },
];

function StatefulControl({ initial }: { initial: Status }) {
  const [value, setValue] = useState<Status>(initial);
  return (
    <SegmentedControl
      label="Box status"
      options={options}
      value={value}
      onChange={setValue}
    />
  );
}

function segments() {
  return screen.getAllByRole('button');
}

function expectSelection(selected: Status) {
  expect(
    segments().map((segment) => segment.getAttribute('aria-pressed')),
  ).toEqual(options.map((option) => (option.value === selected).toString()));
  expect(segments().map((segment) => segment.tabIndex)).toEqual(
    options.map((option) => (option.value === selected ? 0 : -1)),
  );
}

describe('SegmentedControl', () => {
  it('renders a labelled group with one selected, tabbable segment', () => {
    render(<StatefulControl initial="active" />);

    const group = screen.getByRole('group', { name: 'Box status' });
    expect(group.querySelectorAll('button')).toHaveLength(options.length);
    expect(segments().map((segment) => segment.textContent)).toEqual(
      options.map((option) => option.label),
    );
    expectSelection('active');
  });

  it('moves focus and selection with arrow keys and wraps around', async () => {
    const user = userEvent.setup();
    render(<StatefulControl initial="active" />);

    segments()[0].focus();
    await user.keyboard('{arrowleft}');
    expect(document.activeElement).toBe(segments()[2]);
    expectSelection('all');

    await user.keyboard('{arrowright}');
    expect(document.activeElement).toBe(segments()[0]);
    expectSelection('active');

    await user.keyboard('{arrowright}');
    expect(document.activeElement).toBe(segments()[1]);
    expectSelection('inactive');
  });

  it('jumps to the first and last segment with Home and End', async () => {
    const user = userEvent.setup();
    render(<StatefulControl initial="active" />);

    segments()[0].focus();
    await user.keyboard('{end}');
    expect(document.activeElement).toBe(segments()[2]);
    expectSelection('all');

    await user.keyboard('{home}');
    expect(document.activeElement).toBe(segments()[0]);
    expectSelection('active');
  });

  it('leaves focus handling to Tab without changing the selection', async () => {
    const user = userEvent.setup();
    render(
      <SegmentedControl
        label="Box status"
        options={options}
        value="active"
        onChange={vi.fn()}
      />,
    );

    segments()[0].focus();
    await user.keyboard('{tab}');
    expect(document.activeElement).not.toBe(segments()[0]);
    expectSelection('active');
  });

  it('selects a segment by pointer click', async () => {
    const user = userEvent.setup();
    render(<StatefulControl initial="active" />);

    await user.click(segments()[1]);
    expectSelection('inactive');
  });

  it('prevents pointer and keyboard changes when disabled', async () => {
    const user = userEvent.setup();
    const onChange = vi.fn();
    render(
      <SegmentedControl
        label="Box status"
        options={options}
        value="active"
        disabled
        onChange={onChange}
      />,
    );

    const group = screen.getByRole('group', { name: 'Box status' });
    expect((group as HTMLFieldSetElement).disabled).toBe(true);
    for (const button of segments()) {
      expect(button.matches(':disabled')).toBe(true);
    }

    await user.click(segments()[1]);
    await user.keyboard('{arrowright}');
    expect(onChange).not.toHaveBeenCalled();
    expectSelection('active');
  });

  it('moves focus without selecting in manual mode until activated', async () => {
    const user = userEvent.setup();
    const onChange = vi.fn();
    render(
      <SegmentedControl
        label="Weekday"
        options={[
          { value: '1', label: 'L', ariaLabel: 'lundi' },
          { value: '2', label: 'M', ariaLabel: 'mardi' },
          { value: 'none', label: 'aucun jour', ariaLabel: 'Aucun jour prévu' },
        ]}
        value="1"
        compact
        inline
        manual
        onChange={onChange}
      />,
    );

    const buttons = segments();
    expect(buttons.map((b) => b.getAttribute('aria-label'))).toEqual([
      'lundi',
      'mardi',
      'Aucun jour prévu',
    ]);
    expect(buttons.map((b) => b.getAttribute('data-label'))).toEqual([
      'L',
      'M',
      'aucun jour',
    ]);

    buttons[0].focus();
    await user.keyboard('{arrowright}');
    expect(document.activeElement).toBe(buttons[1]);
    expect(onChange).not.toHaveBeenCalled();

    await user.keyboard('{Enter}');
    expect(onChange).toHaveBeenCalledWith('2');
  });
});
