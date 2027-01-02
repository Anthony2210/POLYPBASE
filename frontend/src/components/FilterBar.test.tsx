import { render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';

import FilterBar from './FilterBar';

const base = {
  ariaLabel: 'Filters',
  title: 'Filters',
  shown: 3,
  total: 5,
  showingLabel: 'shown',
};

describe('FilterBar', () => {
  it('puts the action at the end of the header, after the reset', () => {
    render(
      <FilterBar
        {...base}
        onReset={vi.fn()}
        resetLabel="Reset"
        action={<button type="button">Add</button>}
      >
        <input aria-label="Search" />
      </FilterBar>,
    );
    const header = screen.getByRole('region', { name: 'Filters' })
      .firstElementChild as HTMLElement;
    expect(header.tagName).toBe('HEADER');
    expect(header.hasAttribute('data-action')).toBe(true);
    expect(
      Array.from(header.querySelectorAll('button')).map(
        (button) => button.textContent,
      ),
    ).toEqual(['Reset', 'Add']);
    expect(header.lastElementChild?.textContent).toBe('Add');
  });

  it('keeps the header as before without an action', () => {
    render(
      <FilterBar {...base} onReset={vi.fn()} resetLabel="Reset">
        <input aria-label="Search" />
      </FilterBar>,
    );
    const header = screen.getByRole('region', { name: 'Filters' })
      .firstElementChild as HTMLElement;
    expect(header.hasAttribute('data-action')).toBe(false);
    expect(header.children).toHaveLength(2);
    expect(header.lastElementChild?.tagName).toBe('BUTTON');
  });
});
