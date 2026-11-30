import { screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { useState } from 'react';
import { describe, expect, it, vi } from 'vitest';

import type { Translator } from '../i18n';
import { renderWithLocale } from '../test/renderWithLocale';
import SearchField from './SearchField';

type Variant = 'default' | 'control-deck';

function SearchFieldWithState({
  t,
  initial,
  clear,
  variant,
  onSubmit,
}: {
  t: Translator;
  initial: string;
  clear?: boolean;
  variant?: Variant;
  onSubmit?: () => void;
}) {
  const [value, setValue] = useState(initial);
  return (
    <SearchField
      labels={{ label: t('searchOrScan'), placeholder: t('searchPlaceholder') }}
      clearLabel={clear ? t('searchClear') : undefined}
      variant={variant}
      value={value}
      onChange={setValue}
      onSubmit={onSubmit}
    />
  );
}

function searchInput() {
  return screen.getByRole('searchbox');
}

describe('SearchField', () => {
  it('labels the input with the copy of the active locale', () => {
    renderWithLocale('fr', (t) => (
      <SearchField
        labels={{
          label: t('searchOrScan'),
          placeholder: t('searchPlaceholder'),
        }}
        value=""
        onChange={vi.fn()}
      />
    ));

    expect(screen.getByLabelText('Recherche ou scan')).toBe(searchInput());
    expect(searchInput().getAttribute('placeholder')).toBe(
      'Code boîte, espèce, souche',
    );
  });

  it('switches the accessible label and placeholder with the locale', () => {
    renderWithLocale('ja', (t) => (
      <SearchField
        labels={{
          label: t('searchOrScan'),
          placeholder: t('searchPlaceholder'),
        }}
        value=""
        onChange={vi.fn()}
      />
    ));

    expect(screen.getByLabelText('検索またはスキャン')).toBe(searchInput());
    expect(searchInput().getAttribute('placeholder')).toBe(
      '容器コード、種、系統',
    );
  });

  it('reports typing through onChange', async () => {
    renderWithLocale('fr', (t) => <SearchFieldWithState t={t} initial="" />);

    await userEvent.type(searchInput(), 'DEMO-1');
    expect((searchInput() as HTMLInputElement).value).toBe('DEMO-1');
  });

  it('submits the surrounding form on Enter', async () => {
    const user = userEvent.setup();
    const onSubmit = vi.fn();
    renderWithLocale('fr', (t) => (
      <SearchFieldWithState t={t} initial="DEMO-1" onSubmit={onSubmit} />
    ));

    await user.type(searchInput(), '{enter}');
    expect(onSubmit).toHaveBeenCalledTimes(1);
  });

  it('exposes the combobox wiring on the input', () => {
    renderWithLocale('fr', (t) => (
      <SearchField
        labels={{
          label: t('searchOrScan'),
          placeholder: t('searchPlaceholder'),
        }}
        activeDescendant="suggestion-3"
        controls="suggestion-list"
        expanded
        value="DEMO"
        onChange={vi.fn()}
      />
    ));

    const input = searchInput();
    expect(input.getAttribute('aria-activedescendant')).toBe('suggestion-3');
    expect(input.getAttribute('aria-controls')).toBe('suggestion-list');
    expect(input.getAttribute('aria-expanded')).toBe('true');
    expect(input.getAttribute('aria-autocomplete')).toBe('list');
  });

  it('renders no clear button in the default variant', () => {
    renderWithLocale('fr', (t) => (
      <SearchFieldWithState t={t} initial="DEMO-1" />
    ));

    expect(
      screen.queryByRole('button', { name: 'Effacer la recherche' }),
    ).toBeNull();
  });

  it('shows the clear button in the control-deck variant only with a value', () => {
    const { unmount } = renderWithLocale('fr', (t) => (
      <SearchFieldWithState t={t} initial="" clear variant="control-deck" />
    ));
    expect(
      screen.queryByRole('button', { name: 'Effacer la recherche' }),
    ).toBeNull();
    unmount();

    renderWithLocale('fr', (t) => (
      <SearchFieldWithState
        t={t}
        initial="DEMO-1"
        clear
        variant="control-deck"
      />
    ));
    expect(
      screen.getByRole('button', { name: 'Effacer la recherche' }),
    ).toBeDefined();
  });

  it('clearing from the control deck empties the field and refocuses the input', async () => {
    const user = userEvent.setup();
    renderWithLocale('fr', (t) => (
      <SearchFieldWithState
        t={t}
        initial="DEMO-1"
        clear
        variant="control-deck"
      />
    ));

    await user.click(
      screen.getByRole('button', { name: 'Effacer la recherche' }),
    );
    expect((searchInput() as HTMLInputElement).value).toBe('');
    expect(document.activeElement).toBe(searchInput());
  });
});
