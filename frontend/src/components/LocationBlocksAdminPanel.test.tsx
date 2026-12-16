import { screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';

import { createTranslator, type TranslationKey } from '../i18n';
import { renderWithLocale } from '../test/renderWithLocale';
import LocationBlocksAdminPanel from './LocationBlocksAdminPanel';

const block = { id: 7, name: 'North rack', display_order: 2 };
const anticipated = (key: string) =>
  createTranslator('en')(key as TranslationKey);

function renderPanel(
  props: Partial<React.ComponentProps<typeof LocationBlocksAdminPanel>> = {},
) {
  const t = createTranslator('en');
  const onCreate = vi.fn().mockResolvedValue({
    id: 8,
    name: 'New rack',
    display_order: 3,
  });
  const onUpdate = vi.fn().mockResolvedValue({
    ...block,
    name: 'Updated rack',
  });
  const onDelete = vi.fn().mockResolvedValue(undefined);
  renderWithLocale('en', () => (
    <LocationBlocksAdminPanel
      blocks={[]}
      loadStatus="ready"
      loadError={null}
      onRetry={vi.fn()}
      onCreate={onCreate}
      onUpdate={onUpdate}
      onDelete={onDelete}
      t={t}
      {...props}
    />
  ));
  return { onCreate, onUpdate, onDelete };
}

describe('LocationBlocksAdminPanel', () => {
  it('shows the loading and empty states', () => {
    const { rerender } = renderWithLocale('en', (t) => (
      <LocationBlocksAdminPanel
        blocks={[]}
        loadStatus="loading"
        loadError={null}
        onRetry={vi.fn()}
        onCreate={vi.fn()}
        onUpdate={vi.fn()}
        onDelete={vi.fn()}
        t={t}
      />
    ));
    expect(
      screen.getByRole('region', { name: anticipated('adminLabBlocksTitle') }),
    ).toBeTruthy();

    rerender(
      <LocationBlocksAdminPanel
        blocks={[]}
        loadStatus="ready"
        loadError={null}
        onRetry={vi.fn()}
        onCreate={vi.fn()}
        onUpdate={vi.fn()}
        onDelete={vi.fn()}
        t={createTranslator('en')}
      />,
    );
    expect(screen.getByText(anticipated('adminLabNoBlocks'))).toBeTruthy();
  });

  it('offers a retry after a block list error', async () => {
    const user = userEvent.setup();
    const onRetry = vi.fn();
    renderPanel({
      loadStatus: 'error',
      loadError: 'Request failed',
      onRetry,
    });

    expect(screen.getByRole('alert').textContent).toContain('Request failed');
    await user.click(
      screen.getByRole('button', { name: anticipated('commonRetry') }),
    );
    expect(onRetry).toHaveBeenCalledOnce();
  });

  it('creates blocks and validates a whitespace-only name', async () => {
    const user = userEvent.setup();
    const { onCreate } = renderPanel();
    await user.type(
      screen.getByLabelText(anticipated('adminLabBlockName')),
      '   ',
    );
    await user.type(
      screen.getByLabelText(anticipated('adminLabBlockOrder')),
      '0',
    );
    await user.click(
      screen.getByRole('button', { name: anticipated('adminLabAddBlock') }),
    );

    expect(
      await screen.findByText(anticipated('adminLabBlockNameRequired')),
    ).toBeTruthy();
    expect(onCreate).not.toHaveBeenCalled();

    const name = screen.getByLabelText(anticipated('adminLabBlockName'), {
      exact: false,
    });
    await user.clear(name);
    await user.type(name, 'New rack');
    await user.click(
      screen.getByRole('button', { name: anticipated('adminLabAddBlock') }),
    );

    await waitFor(() =>
      expect(onCreate).toHaveBeenCalledWith({
        name: 'New rack',
        display_order: 0,
      }),
    );
    expect(screen.getByRole('status').textContent).toBe(
      anticipated('adminLabBlockSaved'),
    );
  });

  it('updates and deletes a block', async () => {
    const user = userEvent.setup();
    const { onUpdate, onDelete } = renderPanel({ blocks: [block] });

    await user.click(screen.getByRole('button', { name: /Edit/ }));
    const nameInputs = screen.getAllByLabelText(
      anticipated('adminLabBlockName'),
    );
    await user.clear(nameInputs[1]);
    await user.type(nameInputs[1], 'Updated rack');
    await user.click(
      screen.getByRole('button', { name: anticipated('commonSave') }),
    );
    await waitFor(() =>
      expect(onUpdate).toHaveBeenCalledWith(7, {
        name: 'Updated rack',
        display_order: 2,
      }),
    );

    await user.click(
      screen.getByRole('button', {
        name: anticipated('adminLabDeleteLocation'),
      }),
    );
    await waitFor(() => expect(onDelete).toHaveBeenCalledWith(7));
  });
});
