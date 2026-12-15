import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const { apiGet, apiPut, ApiError } = vi.hoisted(() => {
  class ApiError extends Error {
    status: number;
    data: unknown;
    constructor(status: number, message: string, data: unknown = null) {
      super(message);
      this.status = status;
      this.data = data;
    }
  }
  return { apiGet: vi.fn(), apiPut: vi.fn(), ApiError };
});

vi.mock('../api/client', () => ({ ApiError, apiGet, apiPut }));

import { renderWithLocale } from '../test/renderWithLocale';
import InstitutionSettingsAdminSection from './InstitutionSettingsAdminSection';

const SETTINGS = {
  temperature_watch_threshold_c: '0.5',
  temperature_out_threshold_c: '1.5',
  can_edit: true,
};

function renderSection(language: 'fr' | 'en' = 'fr') {
  return renderWithLocale(language, (t) => (
    <InstitutionSettingsAdminSection language={language} t={t} />
  ));
}

const NORMAL_FR = 'Normal jusqu’à °C';
const WATCH_FR = 'À surveiller jusqu’à °C';

function levelRows() {
  return screen
    .getAllByRole('listitem')
    .map((row) => [row.getAttribute('data-level'), row.textContent]);
}

describe('InstitutionSettingsAdminSection', () => {
  beforeEach(() => {
    apiGet.mockReset().mockResolvedValue(SETTINGS);
    apiPut.mockReset();
  });

  it('shows both thresholds and the three fixed levels with their names', async () => {
    renderSection();
    expect(await screen.findByLabelText(NORMAL_FR)).toHaveProperty(
      'value',
      '0,5',
    );
    expect(screen.getByLabelText(WATCH_FR)).toHaveProperty('value', '1,5');
    expect(apiGet).toHaveBeenCalledWith('/api/institution/settings/');
    expect(levelRows()).toEqual([
      ['normal', 'Normaljusqu’à°C'],
      ['watch', 'À surveillerjusqu’à°C'],
      ['out', 'Hors limiteau-delà de 1,5 °C'],
    ]);
    expect(
      screen.getByRole('heading', { name: 'Écart à la consigne', level: 3 }),
    ).toBeTruthy();
    expect(screen.queryByText(/^Comparé à la moyenne/)).toBeNull();
    expect(screen.queryByText(/^Par défaut/)).toBeNull();
    expect(screen.getByRole('button', { name: 'Annuler' })).toHaveProperty(
      'disabled',
      true,
    );
    expect(screen.getByRole('button', { name: 'Enregistrer' })).toHaveProperty(
      'disabled',
      true,
    );
  });

  it('draws one decorative example curve per level', async () => {
    renderSection();
    await screen.findByLabelText(NORMAL_FR);
    for (const row of screen.getAllByRole('listitem')) {
      const curve = row.querySelector('svg[aria-hidden="true"]');
      expect(curve?.querySelectorAll('line')).toHaveLength(1);
      expect(curve?.querySelectorAll('path')).toHaveLength(1);
    }
  });

  it('cancels edits and clears field errors without saving', async () => {
    const user = userEvent.setup();
    renderSection();
    const normal = await screen.findByLabelText(NORMAL_FR);
    const watch = screen.getByLabelText(WATCH_FR);
    const cancel = screen.getByRole('button', { name: 'Annuler' });
    const save = screen.getByRole('button', { name: 'Enregistrer' });
    await user.clear(watch);
    await user.type(watch, '2,5');
    await user.clear(normal);
    await user.tab();
    expect(normal.getAttribute('aria-invalid')).toBe('true');
    expect(cancel).toHaveProperty('disabled', false);
    expect(save).toHaveProperty('disabled', true);

    await user.click(cancel);
    expect(normal).toHaveProperty('value', '0,5');
    expect(watch).toHaveProperty('value', '1,5');
    expect(screen.getByText('au-delà de 1,5 °C')).toBeTruthy();
    expect(normal.hasAttribute('aria-invalid')).toBe(false);
    expect(cancel).toHaveProperty('disabled', true);
    expect(save).toHaveProperty('disabled', true);
    expect(apiPut).not.toHaveBeenCalled();
  });

  it('updates the out limit live and explains invalid values under their field', async () => {
    const user = userEvent.setup();
    renderSection();
    const watch = await screen.findByLabelText(NORMAL_FR);
    const out = screen.getByLabelText(WATCH_FR);

    await user.clear(out);
    await user.type(out, '2.5');
    expect(levelRows()[2]).toEqual(['out', 'Hors limiteau-delà de 2,5 °C']);
    await user.clear(out);
    expect(levelRows()[2]).toEqual([
      'out',
      'Hors limiteau-delà du second seuil',
    ]);
    await user.type(out, '2,5');

    await user.clear(watch);
    await user.type(watch, '0');
    await user.tab();
    const error = screen.getByText('Saisir une valeur supérieure à 0.');
    expect(watch.getAttribute('aria-invalid')).toBe('true');
    expect(watch.getAttribute('aria-describedby')).toBe(error.id);
    expect(watch.closest('li')?.contains(error)).toBe(true);
    expect(levelRows()[2]).toEqual(['out', 'Hors limiteau-delà de 2,5 °C']);

    await user.clear(watch);
    await user.type(watch, '0.55');
    expect(screen.getByText('Saisir au plus une décimale.')).toBeTruthy();

    await user.clear(watch);
    await user.type(watch, '3');
    const save = screen.getByRole('button', { name: 'Enregistrer' });
    expect(save).toHaveProperty('disabled', true);
    await user.keyboard('{Enter}');
    await user.tab();
    const orderError = screen.getByText(
      'Saisir une valeur supérieure à celle du niveau Normal.',
    );
    expect(out.closest('li')?.contains(orderError)).toBe(true);
    expect(apiPut).not.toHaveBeenCalled();
  });

  it('submits valid changes with Enter and announces confirmation', async () => {
    const user = userEvent.setup();
    let resolve: (value: unknown) => void = () => {};
    apiPut.mockReturnValue(new Promise((done) => (resolve = done)));
    renderSection();
    const watch = await screen.findByLabelText(NORMAL_FR);
    await user.click(watch);
    await user.keyboard('{Enter}');
    expect(apiPut).not.toHaveBeenCalled();
    await user.clear(watch);
    await user.type(watch, '0,8');
    await user.keyboard('{Enter}');

    expect(apiPut).toHaveBeenCalledWith('/api/institution/settings/', {
      temperature_watch_threshold_c: '0.8',
      temperature_out_threshold_c: '1.5',
    });
    const saving = screen.getByRole('button', { name: 'Enregistrement...' });
    expect(saving).toHaveProperty('disabled', true);
    expect(watch.matches(':disabled')).toBe(true);

    resolve({ ...SETTINGS, temperature_watch_threshold_c: '0.8' });
    expect(await screen.findByText('Enregistré')).toBeTruthy();
    expect(screen.getByRole('status').textContent).toBe('Enregistré');
    expect(screen.getByRole('button', { name: 'Annuler' })).toHaveProperty(
      'disabled',
      true,
    );
    expect(watch).toHaveProperty('value', '0,8');
    expect(screen.getByRole('button', { name: 'Enregistrer' })).toHaveProperty(
      'disabled',
      true,
    );
    await user.clear(watch);
    await user.type(watch, '0,7');
    await user.click(screen.getByRole('button', { name: 'Annuler' }));
    expect(watch).toHaveProperty('value', '0,8');
    expect(screen.getByRole('status').textContent).toBe('');
    expect(apiPut).toHaveBeenCalledTimes(1);
  });

  it('keeps the values after a failed save and retries them', async () => {
    const user = userEvent.setup();
    apiPut
      .mockRejectedValueOnce(new ApiError(500, 'Server error'))
      .mockResolvedValueOnce({
        ...SETTINGS,
        temperature_out_threshold_c: '2.0',
      });
    renderSection();
    const out = await screen.findByLabelText(WATCH_FR);
    await user.clear(out);
    await user.type(out, '2');
    await user.click(screen.getByRole('button', { name: 'Enregistrer' }));

    const alert = await screen.findByRole('alert');
    expect(within(alert).getByText('Seuils non enregistrés')).toBeTruthy();
    expect(out).toHaveProperty('value', '2');
    await user.click(within(alert).getByRole('button', { name: 'Réessayer' }));

    expect(await screen.findByText('Enregistré')).toBeTruthy();
    expect(apiPut).toHaveBeenCalledTimes(2);
    expect(apiPut.mock.calls[1][1]).toEqual({
      temperature_watch_threshold_c: '0.5',
      temperature_out_threshold_c: '2.0',
    });
    expect(screen.queryByText('Seuils non enregistrés')).toBeNull();
  });

  it('shows the server field codes and the permission message', async () => {
    const user = userEvent.setup();
    apiPut
      .mockRejectedValueOnce(
        new ApiError(400, 'Bad request', {
          code: 'invalid_temperature_thresholds',
          errors: { temperature_out_threshold_c: 'too_large' },
        }),
      )
      .mockRejectedValueOnce(new ApiError(403, 'Forbidden'));
    renderSection();
    const out = await screen.findByLabelText(WATCH_FR);
    await user.clear(out);
    await user.type(out, '3');
    await user.click(screen.getByRole('button', { name: 'Enregistrer' }));
    expect(
      await screen.findByText('Saisir une valeur jusqu’à 99,9.'),
    ).toBeTruthy();

    await user.type(out, '1');
    await user.click(screen.getByRole('button', { name: 'Enregistrer' }));
    expect(
      await screen.findByText(
        'Seul un administrateur de la structure peut modifier ces seuils. Merci de contacter un administrateur.',
      ),
    ).toBeTruthy();
  });

  it('shows English decimals with a dot', async () => {
    renderSection('en');
    expect(await screen.findByLabelText('Normal up to °C')).toHaveProperty(
      'value',
      '0.5',
    );
  });

  it('is read-only when the server does not grant editing', async () => {
    apiGet.mockResolvedValue({ ...SETTINGS, can_edit: false });
    renderSection('en');
    const watch = await screen.findByLabelText('Normal up to °C');
    expect(watch.matches(':disabled')).toBe(true);
    expect(screen.getByRole('button', { name: 'Cancel' })).toHaveProperty(
      'disabled',
      true,
    );
    expect(screen.getByRole('button', { name: 'Save' })).toHaveProperty(
      'disabled',
      true,
    );
    expect(screen.getByRole('alert').textContent).toContain(
      'Only an institution administrator can change these thresholds.',
    );
  });

  it('offers a retry when the thresholds cannot be loaded', async () => {
    const user = userEvent.setup();
    apiGet.mockRejectedValueOnce(new ApiError(500, 'Server error'));
    renderSection();
    const alert = await screen.findByRole('alert');
    expect(within(alert).getByText('Seuils indisponibles')).toBeTruthy();
    await user.click(within(alert).getByRole('button', { name: 'Réessayer' }));
    await waitFor(() => expect(apiGet).toHaveBeenCalledTimes(2));
    expect(await screen.findByLabelText(NORMAL_FR)).toBeTruthy();
  });
});
