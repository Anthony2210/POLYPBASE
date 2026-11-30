import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { useState } from 'react';
import { describe, expect, it, vi } from 'vitest';

import type { BoxSearchFilter } from '../utils/boxLookup';
import { createTranslator, type Translator } from '../i18n';
import BoxSearchFilterControl from './BoxSearchFilterControl';

function StatefulFilter({
  initial,
  t,
}: {
  initial: BoxSearchFilter;
  t: Translator;
}) {
  const [value, setValue] = useState<BoxSearchFilter>(initial);
  return <BoxSearchFilterControl value={value} onChange={setValue} t={t} />;
}

function renderFilter(initial: BoxSearchFilter) {
  const t = createTranslator('fr');
  return render(<StatefulFilter initial={initial} t={t} />);
}

function segments() {
  return screen.getAllByRole('button');
}

function expectSelection(selected: BoxSearchFilter) {
  const expected = { active: 0, inactive: 1, all: 2 }[selected];
  expect(
    segments().map((button) => button.getAttribute('aria-pressed')),
  ).toEqual(segments().map((_, index) => String(index === expected)));
  expect(segments().map((button) => button.tabIndex)).toEqual(
    segments().map((_, index) => (index === expected ? 0 : -1)),
  );
}

describe('BoxSearchFilterControl', () => {
  it('renders the status segments as one labelled tray in the search bar', () => {
    renderFilter('active');

    expect(
      screen.getByRole('group', { name: 'Statut des boîtes' }),
    ).toBeInstanceOf(HTMLElement);
    expect(segments().map((button) => button.textContent)).toEqual([
      'Actives',
      'Inactives',
      'Toutes',
    ]);
    expectSelection('active');
  });

  it('reports the chosen status and keeps one selected segment', async () => {
    renderFilter('all');

    await userEvent.click(screen.getByRole('button', { name: 'Inactives' }));
    expectSelection('inactive');
  });

  it('moves the selection with the keyboard without extra tab stops', async () => {
    renderFilter('active');

    segments()[0].focus();
    await userEvent.keyboard('{arrowright}');
    expect(document.activeElement).toBe(segments()[1]);
    expectSelection('inactive');
  });
});

describe('BoxSearchFilterControl change events', () => {
  it('propagates the segment value to the caller', async () => {
    const onChange = vi.fn();
    render(
      <BoxSearchFilterControl
        value="active"
        onChange={onChange}
        t={createTranslator('fr')}
      />,
    );

    await userEvent.click(screen.getByRole('button', { name: 'Toutes' }));
    expect(onChange).toHaveBeenCalledWith('all');
  });
});
