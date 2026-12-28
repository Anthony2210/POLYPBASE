import { fireEvent, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { useState } from 'react';
import { beforeAll, describe, expect, it } from 'vitest';
import { createTranslator } from '../i18n';
import type { TableSort } from '../utils/tableSorting';
import { SortableHeader } from './SortableHeader';

beforeAll(() => {
  globalThis.ResizeObserver ??= class {
    observe() {}
    unobserve() {}
    disconnect() {}
  } as unknown as typeof ResizeObserver;
});

const t = createTranslator('en');
type Key = 'created' | 'code' | 'species';

function Headers({ disabled }: { disabled?: boolean }) {
  const [sort, onSort] = useState<TableSort<Key> | null>(null);
  return (
    <>
      <table>
        <thead>
          <tr>
            <SortableHeader<Key>
              as="th"
              label="Box"
              sort={sort}
              onSort={onSort}
              t={t}
              disabled={disabled}
              options={[
                { key: 'code', label: 'Code', kind: 'text' },
                { key: 'species', label: 'Species', kind: 'text' },
              ]}
            />
            <SortableHeader<Key>
              as="th"
              label="Created on"
              sort={sort}
              onSort={onSort}
              t={t}
              options={[{ key: 'created', label: 'Created on', kind: 'date' }]}
            />
          </tr>
        </thead>
      </table>
      <button type="button">Outside</button>
    </>
  );
}

function GridHeader({ semantic = false }: { semantic?: boolean }) {
  const [sort, onSort] = useState<TableSort<'name'> | null>(null);
  return (
    <div role={semantic ? 'table' : undefined}>
      <div role={semantic ? 'row' : undefined}>
        <SortableHeader
          as={semantic ? 'columnheader' : 'div'}
          label="場所"
          sort={sort}
          onSort={onSort}
          t={createTranslator('ja')}
          options={[{ key: 'name', label: '場所', kind: 'text' }]}
        />
      </div>
    </div>
  );
}

describe('SortableHeader', () => {
  it('exposes sort direction only on the active native header and updates a stable status', async () => {
    const user = userEvent.setup();
    render(<Headers />);
    const box = screen.getByRole('columnheader', { name: 'Box' });
    const dates = screen.getByRole('columnheader', { name: 'Created on' });
    const dateStatus = within(dates).getByRole('status');
    expect(box.hasAttribute('aria-sort')).toBe(false);
    expect(dates.hasAttribute('aria-sort')).toBe(false);
    expect(dateStatus.textContent).toBe('');
    await user.click(within(dates).getByRole('button'));
    expect(dates.getAttribute('aria-sort')).toBe('descending');
    expect(dateStatus.textContent).toBe('Sorted by Created on, descending');
    await user.keyboard(' ');
    expect(dates.getAttribute('aria-sort')).toBe('ascending');
    expect(dateStatus.textContent).toBe('Sorted by Created on, ascending');
    await user.click(within(box).getByRole('button', { name: 'Box' }));
    await user.click(screen.getByRole('menuitemradio', { name: 'Species' }));
    expect(box.getAttribute('aria-sort')).toBe('ascending');
    expect(dates.hasAttribute('aria-sort')).toBe(false);
    expect(dateStatus.textContent).toBe('');
    expect(within(box).getByRole('status').textContent).toBe(
      'Sorted by Species, ascending',
    );
  });

  it('opens, navigates, reverses and dismisses a portaled menu from the keyboard', async () => {
    const user = userEvent.setup();
    const { container } = render(<Headers />);
    const title = screen.getByRole('button', { name: 'Box' });
    await user.tab();
    expect(document.activeElement).toBe(title);
    await user.keyboard('{ArrowUp}');
    expect(title.getAttribute('aria-expanded')).toBe('true');
    const menu = screen.getByRole('menu', { name: 'Box' });
    expect(container.contains(menu)).toBe(false);
    expect(title.getAttribute('aria-controls')).toBe(menu.id);
    const species = within(menu).getByRole('menuitemradio', {
      name: 'Species',
      checked: false,
    });
    const code = within(menu).getByRole('menuitemradio', {
      name: 'Code',
      checked: false,
    });
    expect(document.activeElement).toBe(species);
    await user.keyboard('{ArrowDown}');
    expect(document.activeElement).toBe(code);
    await user.keyboard('{End}{Home}{Enter}');
    expect(screen.queryByRole('menu')).toBeNull();
    expect(document.activeElement).toBe(title);
    expect(title.getAttribute('aria-expanded')).toBe('false');
    await user.keyboard('{Enter}');
    expect(
      screen.getByRole('menuitemradio', { name: 'Code', checked: true }),
    ).toBe(document.activeElement);
    await user.keyboard(' ');
    expect(
      screen
        .getByRole('columnheader', { name: 'Box' })
        .getAttribute('aria-sort'),
    ).toBe('descending');
    await user.keyboard('{Enter}{Escape}');
    expect(screen.queryByRole('menu')).toBeNull();
    expect(document.activeElement).toBe(title);
    await user.keyboard('{Enter}');
    fireEvent.pointerDown(screen.getByRole('button', { name: 'Outside' }));
    expect(screen.queryByRole('menu')).toBeNull();
  });

  it('uses localized status text without inventing table semantics for a visual grid', async () => {
    const user = userEvent.setup();
    const { container } = render(<GridHeader />);
    const title = screen.getByRole('button', { name: '場所' });
    await user.click(title);
    expect(container.querySelector('[aria-sort]')).toBeNull();
    expect(screen.getByRole('status').textContent).toBe(
      '場所で昇順に並べ替えました',
    );
    expect(
      screen.getByRole('button', {
        name: '場所',
        description: '場所で昇順に並べ替えました',
      }),
    ).toBe(title);
  });

  it('exposes aria-sort on an ARIA columnheader, not its button', async () => {
    const user = userEvent.setup();
    render(<GridHeader semantic />);
    const header = screen.getByRole('columnheader', { name: '場所' });
    const title = within(header).getByRole('button');
    await user.click(title);
    expect(header.getAttribute('aria-sort')).toBe('ascending');
    expect(title.hasAttribute('aria-sort')).toBe(false);
  });

  it('keeps disabled titles out of the tab order', async () => {
    const user = userEvent.setup();
    render(<Headers disabled />);
    await user.tab();
    expect(document.activeElement).toBe(
      screen.getByRole('button', { name: 'Created on' }),
    );
    await user.click(screen.getByRole('button', { name: 'Box' }));
    expect(screen.queryByRole('menu')).toBeNull();
  });
});
