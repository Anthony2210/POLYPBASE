import { act, fireEvent, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { renderWithLocale } from '../test/renderWithLocale';
import type { BoxItem } from '../types';
import QrReader from './QrReader';

type DecodeCallback = (result: { getText: () => string } | undefined) => void;
type FakeControls = {
  stop: ReturnType<typeof vi.fn>;
  switchTorch?: ReturnType<typeof vi.fn>;
};

// A fake camera: each start records its decode callback and controls, or
// fails with the queued browser error.
const camera = vi.hoisted(() => ({
  starts: [] as { callback: DecodeCallback; controls: FakeControls }[],
  failures: [] as string[],
  torch: false,
}));

vi.mock('@zxing/browser', () => ({
  BrowserQRCodeReader: class {
    async decodeFromConstraints(
      constraints: MediaStreamConstraints,
      _video: HTMLVideoElement,
      callback: DecodeCallback,
    ) {
      expect(constraints).toEqual({
        video: { facingMode: { ideal: 'environment' } },
        audio: false,
      });
      const failure = camera.failures.shift();
      if (failure) throw Object.assign(new Error(failure), { name: failure });
      const controls: FakeControls = { stop: vi.fn() };
      if (camera.torch)
        controls.switchTorch = vi.fn().mockResolvedValue(undefined);
      camera.starts.push({ callback, controls });
      return controls;
    }
  },
}));

const api = vi.hoisted(() => ({ apiGet: vi.fn() }));
vi.mock('../api/client', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../api/client')>()),
  apiGet: api.apiGet,
}));

const { ApiError } = await import('../api/client');

const GLOBAL_ID = 'c0ffee00-1234-4567-89ab-0123456789ab';

function makeBox(id: number, code: string, status = 'active'): BoxItem {
  const species = {
    id: 1,
    scientific_name: 'Aurelia aurita',
    common_name: '',
    genus_species_code: 'AAU',
  };
  return {
    id,
    global_code: code,
    previous_global_code: '',
    former_codes: [],
    local_code: '',
    box_number: String(id),
    status,
    organization: { id: 1, name: 'Synthetic lab', slug: 'synthetic-lab' },
    species,
    strain: {
      id: 1,
      code: 'AAU-SYN-1',
      number: 1,
      origin_code: 'SYN',
      species,
    },
    thermal_zone: null,
    entered_on: '2026-01-01',
    current_location_started_at: null,
    latest_measurement: null,
    current_polyp_state: null,
    latest_salinity_psu: null,
  } as unknown as BoxItem;
}

const boxes = [
  makeBox(1, 'SYN-AAU-001'),
  makeBox(2, 'SYN-AAU-002'),
  makeBox(3, 'SYN-OLD-003', 'inactive'),
];

function renderReader(overrides: Partial<Parameters<typeof QrReader>[0]> = {}) {
  const props = {
    onClose: vi.fn(),
    onOpenScannedBox: vi.fn(),
    onSelectBox: vi.fn(),
    onSelectSearchResult: vi.fn(),
    onResolveBoxCode: vi.fn().mockResolvedValue(null),
    onRequestBoxCollection: vi.fn(),
    ...overrides,
  };
  const view = renderWithLocale('fr', (t) => (
    <QrReader
      boxes={boxes}
      recentBoxes={[boxes[1]]}
      boxCollectionStatus="ready"
      onRetryBoxCollection={vi.fn()}
      isPhoneLayout
      t={t}
      {...props}
    />
  ));
  return { ...props, view };
}

async function live(index = 0) {
  await waitFor(() => expect(camera.starts[index]).toBeTruthy());
  return camera.starts[index];
}

function decode(start: { callback: DecodeCallback }, value: string) {
  act(() => start.callback({ getText: () => value }));
}

beforeEach(() => {
  camera.starts = [];
  camera.failures = [];
  camera.torch = false;
  api.apiGet.mockReset();
  Object.defineProperty(window, 'isSecureContext', {
    configurable: true,
    value: true,
  });
  Object.defineProperty(navigator, 'mediaDevices', {
    configurable: true,
    value: { getUserMedia: vi.fn() },
  });
  Object.defineProperty(document, 'visibilityState', {
    configurable: true,
    value: 'visible',
  });
  Element.prototype.scrollIntoView ??= vi.fn();
});

afterEach(() => {
  vi.useRealTimers();
});

describe('QR reader scanning', () => {
  it('aims with an instruction, a close button and a manual search, without a lamp when unsupported', async () => {
    renderReader();
    await live();
    expect(
      screen.getByRole('dialog', { name: 'Scanner une boîte' }),
    ).toBeTruthy();
    expect(screen.getByText('Placez le QR code dans le cadre')).toBeTruthy();
    expect(document.activeElement).toBe(
      screen.getByRole('button', { name: 'Fermer' }),
    );
    expect(
      screen.getByRole('button', { name: 'Chercher à la main' }),
    ).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Lampe' })).toBeNull();
  });

  it('offers the lamp only when the camera supports it', async () => {
    camera.torch = true;
    const { view } = renderReader();
    const start = await live();
    const lamp = await screen.findByRole('button', { name: 'Lampe' });
    expect(lamp.getAttribute('aria-pressed')).toBe('false');
    await userEvent.click(lamp);
    expect(start.controls.switchTorch).toHaveBeenCalledWith(true);
    expect(lamp.getAttribute('aria-pressed')).toBe('true');
    view.unmount();
    expect(start.controls.stop).toHaveBeenCalledTimes(1);
  });

  it('opens a known box once, at once, stops the camera and shows the result', async () => {
    const { onOpenScannedBox } = renderReader();
    const start = await live();
    decode(start, 'https://polypbase.test/boxes/SYN-AAU-002/');
    expect(onOpenScannedBox).toHaveBeenCalledWith({
      id: 2,
      code: 'SYN-AAU-002',
      species: 'Aurelia aurita',
    });
    expect(screen.getByText('Boîte trouvée')).toBeTruthy();
    expect(screen.getByText('SYN-AAU-002')).toBeTruthy();
    await waitFor(() => expect(start.controls.stop).toHaveBeenCalled());
    decode(start, 'https://polypbase.test/boxes/SYN-AAU-001/');
    expect(onOpenScannedBox).toHaveBeenCalledTimes(1);
  });

  it('announces an unknown code once, keeps reading, then opens a valid one', async () => {
    api.apiGet.mockRejectedValueOnce(new ApiError(404, 'Not found.'));
    api.apiGet.mockResolvedValueOnce({ id: 1, global_code: 'SYN-AAU-001' });
    const { onOpenScannedBox } = renderReader();
    const start = await live();
    const unknown = `/bac/${GLOBAL_ID}/`;
    decode(start, unknown);
    expect(await screen.findByText('Aucune boîte trouvée')).toBeTruthy();
    expect(
      screen.getByText(
        'Ce QR code ne correspond à aucune boîte de votre structure. Vous pouvez en scanner un autre.',
      ),
    ).toBeTruthy();
    expect(api.apiGet).toHaveBeenCalledWith(`/api/boxes/global/${GLOBAL_ID}/`);
    decode(start, unknown);
    expect(api.apiGet).toHaveBeenCalledTimes(1);
    expect(start.controls.stop).not.toHaveBeenCalled();

    decode(start, `/bac/${GLOBAL_ID.replace('c0ffee00', 'c0ffee01')}/`);
    await waitFor(() =>
      expect(onOpenScannedBox).toHaveBeenCalledWith({
        id: 1,
        code: 'SYN-AAU-001',
        species: 'Aurelia aurita',
      }),
    );
  });

  it('reads the same unknown code again after the cooldown', async () => {
    const now = vi.spyOn(Date, 'now').mockReturnValue(1_000);
    api.apiGet.mockRejectedValue(new ApiError(404, 'Not found.'));
    renderReader();
    const start = await live();
    decode(start, `/bac/${GLOBAL_ID}/`);
    await screen.findByText('Aucune boîte trouvée');
    now.mockReturnValue(1_000 + 2_600);
    decode(start, `/bac/${GLOBAL_ID}/`);
    await waitFor(() => expect(api.apiGet).toHaveBeenCalledTimes(2));
    now.mockRestore();
  });

  it('tells a network failure, a foreign code and an unknown box apart', async () => {
    api.apiGet.mockRejectedValueOnce(new TypeError('Failed to fetch'));
    const onResolveBoxCode = vi.fn().mockResolvedValue(null);
    renderReader({ onResolveBoxCode });
    const start = await live();
    decode(start, `/bac/${GLOBAL_ID}/`);
    expect(await screen.findByText('Connexion impossible')).toBeTruthy();
    decode(start, 'https://example.test/menu');
    expect(
      await screen.findByText('Ce QR code ne vient pas de Polypbase'),
    ).toBeTruthy();
    expect(onResolveBoxCode).toHaveBeenCalledWith('https://example.test/menu');
    decode(start, 'SYN-NONE-999');
    expect(await screen.findByText('Aucune boîte trouvée')).toBeTruthy();
  });

  it('explains a refused camera, then retries once allowed', async () => {
    camera.failures.push('NotAllowedError');
    renderReader();
    expect(await screen.findByText('La caméra est bloquée')).toBeTruthy();
    expect(
      screen.getByRole('button', { name: 'Chercher à la main' }),
    ).toBeTruthy();
    await userEvent.click(screen.getByRole('button', { name: 'Réessayer' }));
    await live();
    expect(screen.queryByText('La caméra est bloquée')).toBeNull();
    expect(screen.getByText('Placez le QR code dans le cadre')).toBeTruthy();
  });

  it.each([
    ['NotFoundError', 'Aucune caméra trouvée'],
    ['NotReadableError', 'La caméra est déjà utilisée'],
  ])('explains a %s camera error', async (name, title) => {
    camera.failures.push(name);
    renderReader();
    expect(await screen.findByText(title)).toBeTruthy();
  });

  it('asks for HTTPS outside a secure page', async () => {
    Object.defineProperty(window, 'isSecureContext', {
      configurable: true,
      value: false,
    });
    renderReader();
    expect(
      await screen.findByText('Le scan caméra nécessite une adresse HTTPS.'),
    ).toBeTruthy();
    expect(camera.starts).toHaveLength(0);
  });

  it('stops the camera while the page is hidden and restarts it when visible', async () => {
    renderReader();
    const first = await live();
    Object.defineProperty(document, 'visibilityState', {
      configurable: true,
      value: 'hidden',
    });
    act(() => {
      document.dispatchEvent(new Event('visibilitychange'));
    });
    expect(first.controls.stop).toHaveBeenCalledTimes(1);
    Object.defineProperty(document, 'visibilityState', {
      configurable: true,
      value: 'visible',
    });
    act(() => {
      document.dispatchEvent(new Event('visibilitychange'));
    });
    await live(1);
  });

  it('closes on Escape and returns focus to the opener', async () => {
    const opener = document.createElement('button');
    document.body.append(opener);
    opener.focus();
    const { onClose, view } = renderReader();
    const start = await live();
    fireEvent.keyDown(document, { key: 'Escape' });
    expect(onClose).toHaveBeenCalledTimes(1);
    view.unmount();
    expect(start.controls.stop).toHaveBeenCalledTimes(1);
    expect(document.activeElement).toBe(opener);
    opener.remove();
  });
});

describe('QR reader manual search', () => {
  it('stops the camera, focuses the field, lists recent boxes, and goes back to scanning', async () => {
    const user = userEvent.setup();
    const { onRequestBoxCollection, onSelectBox } = renderReader();
    const first = await live();
    await user.click(
      screen.getByRole('button', { name: 'Chercher à la main' }),
    );
    expect(first.controls.stop).toHaveBeenCalledTimes(1);
    expect(
      screen.getByRole('dialog', { name: 'Chercher une boîte' }),
    ).toBeTruthy();
    expect(document.activeElement).toBe(screen.getByRole('searchbox'));
    expect(onRequestBoxCollection).toHaveBeenCalled();
    expect(screen.getByText('Dernières boîtes ouvertes')).toBeTruthy();
    // No status filter until something is typed.
    expect(screen.queryByRole('button', { name: 'Actives' })).toBeNull();
    await user.click(screen.getByRole('option', { name: /SYN-AAU-002/ }));
    expect(onSelectBox).toHaveBeenCalledWith(2);

    await user.click(screen.getByRole('button', { name: 'Scanner' }));
    await live(1);
    expect(document.activeElement).toBe(
      screen.getByRole('button', { name: 'Chercher à la main' }),
    );
  });

  it('filters like Lab Tracking and offers all boxes when no active box matches', async () => {
    const user = userEvent.setup();
    const { onSelectSearchResult } = renderReader({
      initialSearch: { query: '', filter: 'active' },
    });
    const field = screen.getByRole('searchbox');
    expect(document.activeElement).toBe(field);
    await user.type(field, 'SYN-OLD');
    expect(screen.getByText('Aucune boîte active trouvée')).toBeTruthy();
    expect(
      screen.getByText(
        'Vérifiez le code, ou cherchez aussi dans les boîtes inactives.',
      ),
    ).toBeTruthy();
    await user.click(
      screen.getByRole('button', { name: 'Chercher dans toutes les boîtes' }),
    );
    expect(
      screen
        .getByRole('button', { name: 'Toutes' })
        .getAttribute('aria-pressed'),
    ).toBe('true');
    expect(document.activeElement).toBe(field);
    await user.keyboard('{Enter}');
    expect(onSelectSearchResult).toHaveBeenCalledWith(3, {
      query: 'SYN-OLD',
      filter: 'all',
    });
  });

  it('keeps the Tab order inside the panel', async () => {
    const user = userEvent.setup();
    renderReader({ initialSearch: { query: '', filter: 'active' } });
    const dialog = screen.getByRole('dialog');
    for (let step = 0; step < 8; step += 1) {
      await user.tab();
      expect(dialog.contains(document.activeElement)).toBe(true);
    }
    expect(camera.starts).toHaveLength(0);
  });
});
