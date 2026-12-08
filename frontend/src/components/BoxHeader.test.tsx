import {
  cleanup,
  fireEvent,
  render,
  screen,
  within,
} from '@testing-library/react';
import { beforeAll, describe, expect, it, vi } from 'vitest';

import { createTranslator, type Language } from '../i18n';
import BoxHeader, {
  type BoxHeaderAction,
  type BoxHeaderLayout,
  type BoxHeaderProps,
} from './BoxHeader';
import type { RowActionMenuItem } from './RowActionMenu';

// QrLabel resolves its image through the organization API; the header only
// needs to place it, so a marker stands in for the resource.
vi.mock('./QrLabel', () => ({
  default: ({ item }: { item: { qrImageUrl: string } }) => (
    <span data-testid="qr-label" data-src={item.qrImageUrl} />
  ),
}));

// jsdom lacks ResizeObserver, which the phone menu popover observes.
beforeAll(() => {
  globalThis.ResizeObserver ??= class {
    observe() {}
    unobserve() {}
    disconnect() {}
  } as unknown as typeof ResizeObserver;
});

const layouts: BoxHeaderLayout[] = ['desktop', 'tablet', 'phone'];

function actionsFor(
  t: ReturnType<typeof createTranslator>,
  { active = true, busy = false, write = true, status = true } = {},
): RowActionMenuItem<BoxHeaderAction>[] {
  return [
    ...(write
      ? [
          { action: 'qr' as const, label: t('qrLabelTitle') },
          { action: 'move' as const, label: t('moveAction') },
          ...(active
            ? [{ action: 'subculture' as const, label: t('subcultureAction') }]
            : []),
        ]
      : []),
    ...(status
      ? [
          {
            action: 'tracking' as const,
            label: busy
              ? t('saving')
              : t(active ? 'boxArchiveAction' : 'boxActivateAction'),
            disabled: busy,
          },
        ]
      : []),
  ];
}

function renderHeader({
  layout = 'desktop',
  language = 'fr',
  active = true,
  busy = false,
  write = true,
  status = true,
  ...overrides
}: Partial<BoxHeaderProps> & {
  language?: Language;
  active?: boolean;
  busy?: boolean;
  write?: boolean;
  status?: boolean;
} = {}) {
  const t = createTranslator(language);
  const onAction = vi.fn();
  const props: BoxHeaderProps = {
    layout,
    code: 'DEMO-AAU-1.001',
    speciesName: 'Aurelia aurita',
    statusTone: active ? 'alive' : 'dead',
    qr: write
      ? {
          item: {
            globalCode: 'DEMO-AAU-1.001',
            qrImageUrl: '/api/boxes/7/qr.svg',
          } as BoxHeaderProps['qr'] extends infer Q
            ? Q extends { item: infer I }
              ? I
              : never
            : never,
          scanUrl: '/bac/7',
        }
      : null,
    actions: actionsFor(t, { active, busy, write, status }),
    onAction,
    isBoxActive: active,
    isChangingBoxStatus: busy,
    date: { label: 'Créée le', value: '01/11/2026' },
    location: { label: t('zoneLabel'), value: 'Demo rack 4' },
    plannedWeekday: {
      label: t('plannedWeekdayLabel'),
      value: t('plannedWeekdayValueNone'),
    },
    salinityPsu: '31.0',
    temperatureC: 24.5,
    t,
    ...overrides,
  };
  const view = render(<BoxHeader {...props} />);
  return { ...view, onAction, t };
}

function fieldValue(label: string) {
  const field = screen.getByText(label).parentElement as HTMLElement;
  return field.querySelector('strong')?.textContent;
}

describe('BoxHeader fields', () => {
  for (const layout of layouts) {
    it(`shows every field on ${layout}`, () => {
      renderHeader({ layout });
      expect(fieldValue('Créée le')).toBe('01/11/2026');
      expect(fieldValue('Emplacement')).toBe('Demo rack 4');
      expect(fieldValue('Jour de relevé')).toBe('Aucun');
      expect(fieldValue('Salinité')).toBe('31.0');
      expect(fieldValue('Température')).toBe('24.5°C');
    });
  }

  it('keeps recorded zero distinct from a missing reading', () => {
    renderHeader({ salinityPsu: 0, temperatureC: 0 });
    expect(fieldValue('Salinité')).toBe('0.0');
    expect(fieldValue('Température')).toBe('0.0°C');
    cleanup();
    renderHeader({ salinityPsu: null, temperatureC: undefined });
    expect(fieldValue('Salinité')).toBe('-');
    expect(fieldValue('Température')).toBe('-');
  });

  for (const [language, none] of [
    ['fr', 'Aucun'],
    ['en', 'None'],
    ['ja', 'なし'],
  ] as const) {
    it(`labels the empty record day "${none}" in ${language}`, () => {
      const t = createTranslator(language);
      renderHeader({
        language,
        plannedWeekday: {
          label: t('plannedWeekdayLabel'),
          value: t('plannedWeekdayValueNone'),
        },
      });
      expect(fieldValue(t('plannedWeekdayLabel'))).toBe(none);
    });
  }

  it('opens the location and record day only when they are actionable', () => {
    const openZone = vi.fn();
    const editDay = vi.fn();
    renderHeader({
      location: { label: 'Emplacement', value: 'Rack', onActivate: openZone },
      plannedWeekday: {
        label: 'Jour de relevé',
        value: 'mercredi',
        onActivate: editDay,
      },
    });
    fireEvent.click(screen.getByRole('button', { name: /Rack/ }));
    fireEvent.click(screen.getByRole('button', { name: /mercredi/ }));
    expect(openZone).toHaveBeenCalledTimes(1);
    expect(editDay).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole('button', { name: /Salinité/ })).toBeNull();
  });

  it('keeps the code as an upright heading without the old page label', () => {
    renderHeader();
    const heading = screen.getByRole('heading', { name: 'DEMO-AAU-1.001' });
    expect(heading.tabIndex).toBe(-1);
    expect(heading.hasAttribute('data-box-page-focus-target')).toBe(true);
    expect(screen.queryByText('Fiche de la boîte')).toBeNull();
  });

  it('links the species name to the member species page with the shared box-link class', () => {
    const onOpenSpecies = vi.fn();
    renderHeader({ speciesId: 7, onOpenSpecies });
    const link = screen.getByRole('link', { name: 'Aurelia aurita' });
    expect(link.getAttribute('href')).toBe('/species/7');
    expect(link.classList.contains('box-tracking-preview-link')).toBe(true);
    fireEvent.click(link);
    expect(onOpenSpecies).toHaveBeenCalledWith(7);
  });

  it('keeps the species name as plain text without a species id', () => {
    renderHeader();
    expect(screen.queryByRole('link', { name: 'Aurelia aurita' })).toBeNull();
    expect(screen.getByText('Aurelia aurita')).toBeTruthy();
  });
});

describe('BoxHeader QR and actions', () => {
  for (const layout of ['desktop', 'tablet'] as const) {
    it(`opens the QR from the header button on ${layout}`, () => {
      const { onAction } = renderHeader({ layout });
      const qr = screen.getByRole('button', {
        name: `${createTranslator('fr')('qrLabelTitle')} DEMO-AAU-1.001`,
      });
      expect(within(qr).getByTestId('qr-label').dataset.src).toBe(
        '/api/boxes/7/qr.svg',
      );
      fireEvent.click(qr);
      expect(onAction).toHaveBeenCalledWith('qr');
    });
  }

  it('opens the QR from the phone menu', () => {
    const { onAction } = renderHeader({ layout: 'phone' });
    expect(screen.queryByTestId('qr-label')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: /DEMO-AAU-1\.001$/ }));
    fireEvent.click(
      screen.getByRole('menuitem', {
        name: createTranslator('fr')('qrLabelTitle'),
      }),
    );
    expect(onAction).toHaveBeenCalledWith('qr');
  });

  for (const active of [true, false]) {
    it(`phone menu lists every action (${active ? 'active' : 'inactive'})`, () => {
      renderHeader({ layout: 'phone', active, language: 'en' });
      fireEvent.click(screen.getByRole('button', { name: /DEMO-AAU-1\.001$/ }));
      expect(
        screen.getAllByRole('menuitem').map((item) => item.textContent),
      ).toEqual(
        active
          ? ['QR code label', 'Move', 'Transplanting', 'Disable tracking']
          : ['QR code label', 'Move', 'Enable tracking'],
      );
    });
  }

  for (const active of [true, false]) {
    it(`tablet uses labeled move and subculture, icon-only tracking (${active ? 'active' : 'inactive'})`, () => {
      const { onAction, container } = renderHeader({
        layout: 'tablet',
        active,
        language: 'en',
      });
      const move = screen.getByRole('button', { name: 'Move' });
      expect(move.title).toBe('Move');
      expect(within(move).getByText('Move')).toBeDefined();
      expect(container.querySelector('.lucide-route')).not.toBeNull();
      const tracking = screen.getByRole('button', {
        name: active ? 'Disable tracking' : 'Enable tracking',
      });
      expect(tracking.textContent).toBe('');
      expect(
        tracking.querySelector(
          active ? '.lucide-circle-pause' : '.lucide-circle-play',
        ),
      ).not.toBeNull();
      if (active) {
        fireEvent.click(screen.getByRole('button', { name: 'Transplanting' }));
        expect(onAction).toHaveBeenCalledWith('subculture');
      } else {
        expect(
          screen.queryByRole('button', { name: 'Transplanting' }),
        ).toBeNull();
      }
      fireEvent.click(move);
      fireEvent.click(tracking);
      expect(onAction).toHaveBeenCalledWith('move');
      expect(onAction).toHaveBeenCalledWith('tracking');
      expect(screen.queryByRole('button', { name: /^Actions / })).toBeNull();
    });
  }

  it('tablet labels move and subculture in French with 20 px glyphs and a 36 px tracking glyph', () => {
    const { container } = renderHeader({ layout: 'tablet' });
    for (const name of ['Déplacer', 'Repiquer']) {
      const button = screen.getByRole('button', { name });
      expect(button.title).toBe(name);
      expect(button.getAttribute('type')).toBe('button');
      expect(button.querySelector('svg')?.getAttribute('width')).toBe('20');
      expect(button.querySelector('svg')?.getAttribute('aria-hidden')).toBe(
        'true',
      );
    }
    const tracking = screen.getByRole('button', {
      name: 'Désactiver le suivi',
    });
    expect(tracking.querySelector('svg')?.getAttribute('width')).toBe('36');
    expect(
      container.querySelectorAll('.lucide-git-fork, .lucide-route'),
    ).toHaveLength(2);
  });

  it('tablet keeps tracking visible but disabled while saving', () => {
    renderHeader({ layout: 'tablet', busy: true, language: 'en' });
    const tracking = screen.getByRole('button', { name: 'Saving...' });
    expect((tracking as HTMLButtonElement).disabled).toBe(true);
    expect(
      (screen.getByRole('button', { name: 'Move' }) as HTMLButtonElement)
        .disabled,
    ).toBe(false);
  });

  it('desktop keeps labeled buttons and the distinct tracking treatment', () => {
    const { container, onAction } = renderHeader({ layout: 'desktop' });
    expect(container.querySelector('.move-trigger')?.textContent).toBe(
      'Déplacer',
    );
    expect(container.querySelector('.subculture-trigger')).not.toBeNull();
    const tracking = container.querySelector<HTMLButtonElement>(
      '.archive-box-trigger',
    );
    expect(tracking?.disabled).toBe(false);
    fireEvent.click(tracking as HTMLButtonElement);
    expect(onAction).toHaveBeenCalledWith('tracking');
    expect(container.querySelector('.row-action-menu-trigger')).toBeNull();
  });

  it('desktop shows the reactivate treatment and the busy state', () => {
    const { container } = renderHeader({
      layout: 'desktop',
      active: false,
      busy: true,
    });
    const tracking = container.querySelector<HTMLButtonElement>(
      '.activate-box-trigger',
    );
    expect(tracking?.disabled).toBe(true);
  });

  for (const layout of layouts) {
    it(`read-only ${layout} exposes no QR or mutation control`, () => {
      const { container } = renderHeader({
        layout,
        write: false,
        status: false,
      });
      expect(container.querySelectorAll('button')).toHaveLength(0);
    });
  }
});

describe('BoxHeader permission and busy variants', () => {
  it('phone menu disables tracking while saving and blocks its callback', () => {
    const { onAction, container } = renderHeader({
      layout: 'phone',
      busy: true,
      language: 'en',
    });
    expect(container.querySelector('.box-tablet-actions')).toBeNull();
    expect(container.querySelector('.move-trigger')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: /DEMO-AAU-1\.001$/ }));
    const tracking = screen.getByRole('menuitem', { name: 'Saving...' });
    expect((tracking as HTMLButtonElement).disabled).toBe(true);
    fireEvent.click(tracking);
    expect(onAction).not.toHaveBeenCalledWith('tracking');
    fireEvent.click(screen.getByRole('menuitem', { name: 'Move' }));
    expect(onAction).toHaveBeenCalledWith('move');
  });

  for (const layout of layouts) {
    it(`status-only access on ${layout} exposes tracking alone`, () => {
      const { container } = renderHeader({
        layout,
        write: false,
        language: 'en',
      });
      expect(screen.queryByTestId('qr-label')).toBeNull();
      if (layout === 'phone') {
        fireEvent.click(
          screen.getByRole('button', { name: /DEMO-AAU-1\.001$/ }),
        );
        expect(
          screen.getAllByRole('menuitem').map((item) => item.textContent),
        ).toEqual(['Disable tracking']);
      } else {
        expect(
          screen.getByRole('button', { name: 'Disable tracking' }),
        ).toBeDefined();
        expect(container.querySelectorAll('button')).toHaveLength(1);
      }
    });

    it(`no QR on ${layout} keeps move and subculture without a QR control`, () => {
      const t = createTranslator('en');
      renderHeader({
        layout,
        language: 'en',
        status: false,
        qr: null,
        actions: actionsFor(t, { status: false }).filter(
          (item) => item.action !== 'qr',
        ),
      });
      expect(
        screen.queryByRole('button', { name: /QR code label/ }),
      ).toBeNull();
      if (layout === 'phone') {
        fireEvent.click(
          screen.getByRole('button', { name: /DEMO-AAU-1\.001$/ }),
        );
        expect(
          screen.getAllByRole('menuitem').map((item) => item.textContent),
        ).toEqual(['Move', 'Transplanting']);
      } else {
        expect(screen.getByRole('button', { name: 'Move' })).toBeDefined();
        expect(
          screen.getByRole('button', { name: 'Transplanting' }),
        ).toBeDefined();
      }
    });
  }

  it('desktop busy tracking does not disable the QR or move', () => {
    const { onAction } = renderHeader({ layout: 'desktop', busy: true });
    const qr = screen.getByRole('button', {
      name: `${createTranslator('fr')('qrLabelTitle')} DEMO-AAU-1.001`,
    }) as HTMLButtonElement;
    const move = screen.getByRole('button', {
      name: 'Déplacer',
    }) as HTMLButtonElement;
    expect(qr.disabled).toBe(false);
    expect(move.disabled).toBe(false);
    fireEvent.click(qr);
    fireEvent.click(move);
    expect(onAction.mock.calls).toEqual([['qr'], ['move']]);
  });
});
