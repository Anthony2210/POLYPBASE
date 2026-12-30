import { fireEvent, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { useState } from 'react';
import { afterAll, beforeAll, beforeEach, expect, it, vi } from 'vitest';

import { createTranslator, type Translator } from '../i18n';
import { renderWithLocale } from '../test/renderWithLocale';
import ProfilePhotoCropDialog from './ProfilePhotoCropDialog';
import { drawPhotoCrop, encodeProfilePhoto } from './profilePhotoImage';

vi.mock('../hooks/useIsDesktopApp', () => ({ useIsDesktopApp: () => true }));
vi.mock('./profilePhotoImage', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./profilePhotoImage')>()),
  drawPhotoCrop: vi.fn(),
  encodeProfilePhoto: vi.fn(),
}));

const draw = vi.mocked(drawPhotoCrop);
const encode = vi.mocked(encodeProfilePhoto);
const image = { width: 1200, height: 800, close: vi.fn() };
const jpeg = new Blob([], { type: 'image/jpeg' });
const t = createTranslator('en');
const addedDialogMethods: string[] = [];

beforeAll(() => {
  const prototype = HTMLDialogElement.prototype;
  for (const [name, method] of Object.entries({
    showModal(this: HTMLDialogElement) {
      this.open = true;
    },
    close(this: HTMLDialogElement) {
      this.open = false;
    },
  })) {
    if (name in prototype) continue;
    Object.defineProperty(prototype, name, {
      value: method,
      configurable: true,
    });
    addedDialogMethods.push(name);
  }
});

afterAll(() => {
  for (const name of addedDialogMethods)
    Reflect.deleteProperty(HTMLDialogElement.prototype, name);
});

beforeEach(() => {
  vi.clearAllMocks();
  encode.mockResolvedValue(jpeg);
});

function Harness({
  onSave,
  t,
}: {
  onSave: (blob: Blob) => Promise<void>;
  t: Translator;
}) {
  const [open, setOpen] = useState(false);
  return (
    <>
      <button type="button" onClick={() => setOpen(true)}>
        Choose photo
      </button>
      {open && (
        <ProfilePhotoCropDialog
          image={image}
          t={t}
          onCancel={() => setOpen(false)}
          onSave={async (blob) => {
            await onSave(blob);
            setOpen(false);
          }}
        />
      )}
    </>
  );
}

async function openCrop(
  onSave = vi.fn<(blob: Blob) => Promise<void>>().mockResolvedValue(undefined),
) {
  renderWithLocale('en', (t) => <Harness t={t} onSave={onSave} />);
  const user = userEvent.setup();
  const opener = screen.getByRole('button', { name: 'Choose photo' });
  await user.click(opener);
  const dialog = screen.getByRole('dialog', {
    name: t('profilePhotoCropTitle'),
  });
  const preview = screen.getByRole('application', {
    name: t('profilePhotoCropLabel'),
  });
  const zoom = screen.getByRole('slider', { name: t('profilePhotoZoom') });
  const save = screen.getByRole('button', { name: t('commonSave') });
  const cancel = screen.getByRole('button', { name: t('cancel') });
  return { user, opener, dialog, preview, zoom, save, cancel, onSave };
}

it('moves the crop with arrows, zooms independently, and saves the visible crop', async () => {
  const { user, opener, preview, zoom, save, onSave } = await openCrop();
  expect(screen.getByText(t('profilePhotoVisibilityNotice'))).toBeTruthy();
  expect(document.activeElement).toBe(preview);
  await user.keyboard('{ArrowRight}');
  expect(draw).toHaveBeenLastCalledWith(expect.any(HTMLCanvasElement), image, {
    x: 568,
    y: 400,
    zoom: 1,
  });
  await user.tab();
  expect(document.activeElement).toBe(zoom);
  fireEvent.change(zoom, { target: { value: '200' } });
  expect(zoom.getAttribute('aria-valuetext')).toBe('200%');
  expect(draw).toHaveBeenLastCalledWith(expect.any(HTMLCanvasElement), image, {
    x: 568,
    y: 400,
    zoom: 2,
  });
  await user.click(save);
  expect(encode).toHaveBeenCalledWith(image, { x: 568, y: 400, zoom: 2 });
  expect(onSave).toHaveBeenCalledWith(jpeg);
  expect(document.activeElement).toBe(opener);
  expect(image.close).not.toHaveBeenCalled();
});

it('cancels without saving and restores opener focus for the button and native Escape', async () => {
  const { user, opener, cancel, dialog } = await openCrop();
  await user.click(cancel);
  expect(dialog.isConnected).toBe(false);
  expect(document.activeElement).toBe(opener);
  await user.click(opener);
  fireEvent(
    screen.getByRole('dialog'),
    new Event('cancel', { cancelable: true }),
  );
  expect(screen.queryByRole('dialog')).toBeNull();
  expect(document.activeElement).toBe(opener);
  expect(encode).not.toHaveBeenCalled();
});

it('blocks changes and dismissal while saving, then announces a failure and allows retry', async () => {
  let reject!: (reason: Error) => void;
  const onSave = vi
    .fn<(blob: Blob) => Promise<void>>()
    .mockImplementationOnce(
      () =>
        new Promise((_resolve, fail) => {
          reject = fail;
        }),
    )
    .mockResolvedValue(undefined);
  const { user, dialog, preview, zoom, save, cancel } = await openCrop(onSave);
  await user.click(save);
  expect(preview.getAttribute('aria-disabled')).toBe('true');
  expect((zoom as HTMLInputElement).disabled).toBe(true);
  expect((cancel as HTMLButtonElement).disabled).toBe(true);
  await user.click(save);
  fireEvent(dialog, new Event('cancel', { cancelable: true }));
  expect(dialog.isConnected).toBe(true);
  expect(onSave).toHaveBeenCalledOnce();
  reject(new Error('Untranslated server error'));
  await waitFor(() =>
    expect(screen.getByRole('alert').textContent).toBe(
      t('profilePhotoSaveError'),
    ),
  );
  expect(document.activeElement).toBe(save);
  await user.click(save);
  expect(onSave).toHaveBeenCalledTimes(2);
  expect(dialog.isConnected).toBe(false);
});
