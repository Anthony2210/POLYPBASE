import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeAll, describe, expect, it, vi } from 'vitest';

import { createTranslator } from '../i18n';
import { renderWithLocale } from '../test/renderWithLocale';
import LocationBlocksAdminPanel from './LocationBlocksAdminPanel';

const block = { id: 7, name: 'North rack' };
const label = createTranslator('en');

beforeAll(() => {
  globalThis.ResizeObserver ??= class {
    observe() {}
    unobserve() {}
    disconnect() {}
  } as unknown as typeof ResizeObserver;
});

function renderPanel() {
  const onCreate = vi.fn().mockResolvedValue({ id: 8, name: 'New rack' });
  const onUpdate = vi
    .fn()
    .mockResolvedValue({ ...block, name: 'Updated rack' });
  const onDelete = vi.fn().mockResolvedValue(undefined);
  const onLocationsChanged = vi.fn().mockResolvedValue(undefined);
  renderWithLocale('en', (t) => (
    <LocationBlocksAdminPanel
      blocks={[block]}
      locations={[]}
      addLocation={null}
      renderLocations={() => null}
      loadStatus="ready"
      loadError={null}
      onRetry={vi.fn()}
      onCreate={onCreate}
      onUpdate={onUpdate}
      onDelete={onDelete}
      onLocationsChanged={onLocationsChanged}
      t={t}
    />
  ));
  return { onCreate, onUpdate, onDelete, onLocationsChanged };
}

describe('LocationBlocksAdminPanel', () => {
  it('creates a block in the standard dialog', async () => {
    const user = userEvent.setup();
    const { onCreate } = renderPanel();
    const addBlock = screen.getByRole('button', {
      name: label('adminLabAddBlock'),
    });
    expect(addBlock.classList.contains('label-list-ghost-button')).toBe(true);
    expect(addBlock.querySelectorAll('svg')).toHaveLength(1);
    await user.click(addBlock);
    await user.type(
      screen.getByLabelText(label('adminLabBlockName')),
      'New rack',
    );
    await user.click(screen.getByRole('button', { name: label('commonSave') }));
    await waitFor(() =>
      expect(onCreate).toHaveBeenCalledWith({ name: 'New rack' }),
    );
  });

  it('renames and deletes blocks from the standard three-dot menu', async () => {
    const user = userEvent.setup();
    const { onUpdate, onDelete } = renderPanel();
    const actions = screen.getByRole('button', {
      name: `${label('boxInventoryActions')} North rack`,
    });
    await user.click(actions);
    const menu = screen.getByRole('menu');
    await user.click(
      within(menu).getByRole('menuitem', { name: label('adminLabEditBlock') }),
    );
    const input = screen.getByLabelText(label('adminLabBlockName'));
    await user.clear(input);
    await user.type(input, 'Updated rack');
    await user.click(screen.getByRole('button', { name: label('commonSave') }));
    await waitFor(() =>
      expect(onUpdate).toHaveBeenCalledWith(7, { name: 'Updated rack' }),
    );
    await user.click(actions);
    await user.click(
      within(screen.getByRole('menu')).getByRole('menuitem', {
        name: label('adminLabDeleteLocation'),
      }),
    );
    const dialog = screen.getByRole('dialog', { name: 'Delete North rack' });
    expect(
      within(dialog).getByText(label('adminLabDeleteBlockHelp')),
    ).toBeTruthy();
    expect(onDelete).not.toHaveBeenCalled();
    await user.keyboard('{Escape}');
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(onDelete).not.toHaveBeenCalled();

    await user.click(actions);
    await user.click(
      within(screen.getByRole('menu')).getByRole('menuitem', {
        name: label('adminLabDeleteLocation'),
      }),
    );
    await user.click(
      within(screen.getByRole('dialog')).getByRole('button', {
        name: label('adminLabDeleteLocation'),
      }),
    );
    expect(onDelete).toHaveBeenCalledExactlyOnceWith(7);
  });

  it('opens membership selection for a block', async () => {
    const user = userEvent.setup();
    const { onLocationsChanged } = renderPanel();
    const chooseLocations = screen.getByRole('button', {
      name: label('adminLabChooseLocations'),
    });
    expect(chooseLocations.classList.contains('label-list-ghost-button')).toBe(
      true,
    );
    expect(chooseLocations.querySelectorAll('svg')).toHaveLength(0);
    await user.click(chooseLocations);
    await user.click(screen.getByRole('button', { name: label('cancel') }));
    expect(onLocationsChanged).not.toHaveBeenCalled();
  });
});
