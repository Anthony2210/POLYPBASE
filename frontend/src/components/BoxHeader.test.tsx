import {
  cleanup,
  fireEvent,
  render,
  screen,
  within,
} from '@testing-library/react';
import { beforeAll, describe, expect, it, vi } from 'vitest';

import { createTranslator, type Language } from '../i18n';
import DnaValidationBadge from './DnaValidationBadge';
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
          ...(active
            ? [{ action: 'qr' as const, label: t('qrLabelTitle') }]
            : []),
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
    speciesHref: null,
    statusTone: active ? 'alive' : 'dead',
    statusLabel: active ? t('boxHeaderTrackingActive') : 'Inactive',
    qr:
      write && active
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
    date: { label: 'Début du suivi', value: '01/11/2026' },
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
  const field = screen.getByText(label).closest('div') as HTMLElement;
  return field.querySelector('dd')?.textContent;
}

function labels(container: HTMLElement) {
  return Array.from(container.querySelectorAll('dt'), (term) =>
    (term.querySelector('.sr-only') ?? term).textContent?.trim(),
  );
}

describe('BoxHeader fields', () => {
  for (const layout of layouts) {
    it(`shows every field on ${layout}`, () => {
      renderHeader({ layout });
      expect(fieldValue('Début du suivi')).toBe('01/11/2026');
      expect(fieldValue('Emplacement')).toBe('Demo rack 4');
      expect(fieldValue('Jour de relevé')).toBe('aucun jour');
      expect(fieldValue('Salinité (PSU)')).toBe('31.0');
      expect(fieldValue('Température (°C)')).toBe('24.5');
    });
  }

  it.each(layouts)(
    'starts the %s info row with location and no tracking field',
    (layout) => {
      const { container } = renderHeader({ layout });
      expect(labels(container)).toEqual([
        'Emplacement',
        'Jour de relevé',
        'Température (°C)',
        'Salinité (PSU)',
        'Début du suivi',
      ]);
      expect(screen.queryByText('Suivi actif')).toBeNull();
    },
  );

  it('uses the complete label above each phone value in grid order', () => {
    const { container } = renderHeader({ layout: 'phone' });
    const fields = container.querySelectorAll('.box-header-fields > div');
    expect(
      Array.from(fields, (field) => field.querySelector('dt')?.textContent),
    ).toEqual([
      'Emplacement',
      'Jour de relevé',
      'Température (°C)',
      'Salinité (PSU)',
      'Début du suivi',
    ]);
    expect(
      Array.from(
        fields,
        (field) => field.firstElementChild?.nextElementSibling?.tagName,
      ),
    ).toEqual(Array(5).fill('DD'));
  });

  it.each(layouts)(
    'renders the %s admin weekday value over a labeled native select',
    (layout) => {
      const { container } = renderHeader({
        layout,
        plannedWeekday: {
          label: 'Jour de relevé',
          value: 'mercredi',
          editor: { boxId: 7, value: 3, locale: 'fr-FR', onSave: vi.fn() },
        },
      });
      const select = screen.getByRole('combobox', { name: 'Jour de relevé' });
      expect(select.tagName).toBe('SELECT');
      expect(select.classList.contains('box-planned-weekday-select')).toBe(
        true,
      );
      const display = container.querySelector('.box-planned-weekday-value');
      expect(display?.textContent).toBe('mercredi');
      expect(display?.querySelector('svg')).not.toBeNull();
      expect(select.closest('dd')).toBe(display?.closest('dd'));
    },
  );

  it('shows no select or chevron to a reader', () => {
    const { container } = renderHeader();
    expect(screen.queryByRole('combobox')).toBeNull();
    expect(container.querySelector('.box-planned-weekday-value')).toBeNull();
    expect(fieldValue('Jour de relevé')).toBe('aucun jour');
  });

  it.each([
    ['alive', 'Actif'],
    ['warning', 'À vérifier'],
    ['dead', 'Inactive'],
  ] as const)(
    'marks the header border as %s and keeps a text alternative',
    (statusTone, statusLabel) => {
      const { container } = renderHeader({ statusTone, statusLabel });
      expect(container.querySelector('header')?.getAttribute('data-tone')).toBe(
        statusTone,
      );
      expect(container.querySelector('.box-tracking-rule')).toBeNull();
      expect(
        screen
          .getByText(`Suivi : ${statusLabel}`)
          .classList.contains('sr-only'),
      ).toBe(true);
    },
  );

  it('keeps recorded zero distinct from a missing reading', () => {
    renderHeader({ salinityPsu: 0, temperatureC: 0 });
    expect(fieldValue('Salinité (PSU)')).toBe('0.0');
    expect(fieldValue('Température (°C)')).toBe('0.0');
    cleanup();
    renderHeader({ salinityPsu: null, temperatureC: undefined });
    expect(fieldValue('Salinité (PSU)')).toBe('-');
    expect(fieldValue('Température (°C)')).toBe('-');
  });

  for (const [language, none] of [
    ['fr', 'aucun jour'],
    ['en', 'no day'],
    ['ja', '曜日なし'],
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

  it('applies the shared link style only to the zone name', () => {
    const openZone = vi.fn();
    renderHeader({
      location: {
        label: 'Emplacement',
        value: 'Rack',
        href: '/zones/4',
        onNavigate: openZone,
      },
    });
    const zone = screen.getByRole('link', { name: 'Rack' });
    expect(zone.getAttribute('href')).toBe('/zones/4');
    expect(zone.classList.contains('entity-link')).toBe(true);
    // A modified click keeps the browser behavior (new tab or window).
    expect(fireEvent.click(zone, { ctrlKey: true })).toBe(true);
    expect(openZone).not.toHaveBeenCalled();
    expect(fireEvent.click(zone)).toBe(false);
    expect(openZone).toHaveBeenCalledTimes(1);
    expect(screen.getByText('Emplacement').closest('a')).toBeNull();
  });

  it('keeps the code as a focusable heading without the old page label', () => {
    renderHeader();
    const heading = screen.getByRole('heading', { name: 'DEMO-AAU-1.001' });
    expect(heading.tabIndex).toBe(-1);
    expect(heading.hasAttribute('data-box-page-focus-target')).toBe(true);
    expect(screen.queryByText('Fiche de la boîte')).toBeNull();
  });

  it('draws no status band, dot or chip', () => {
    const { container } = renderHeader();
    expect(container.querySelector('header')?.hasAttribute('data-status')).toBe(
      false,
    );
    expect(container.querySelector('.box-life-status')).toBeNull();
  });
});

describe('BoxHeader species and DNA', () => {
  for (const layout of layouts) {
    it(`links the species on ${layout} only when a page is available`, () => {
      const openSpecies = vi.fn();
      renderHeader({ layout });
      expect(screen.queryByRole('link', { name: 'Aurelia aurita' })).toBeNull();
      expect(
        screen
          .getByText('Aurelia aurita')
          .classList.contains('box-species-name'),
      ).toBe(true);
      cleanup();
      renderHeader({
        layout,
        speciesHref: '/species/3',
        onOpenSpecies: openSpecies,
      });
      const link = screen.getByRole('link', { name: 'Aurelia aurita' });
      expect(link.getAttribute('href')).toBe('/species/3');
      expect(link.classList.contains('box-species-name')).toBe(true);
      expect(link.classList.contains('entity-link')).toBe(true);
      const codeLine = screen
        .getByRole('heading', { name: 'DEMO-AAU-1.001' })
        .closest('.box-code-line');
      expect(codeLine?.nextElementSibling).toBe(link.parentElement);
      expect(codeLine?.contains(link)).toBe(false);
      fireEvent.click(link);
      expect(openSpecies).toHaveBeenCalledTimes(1);
    });
  }

  for (const layout of layouts) {
    it(`keeps the DNA badge next to the code clickable on ${layout}`, () => {
      const t = createTranslator('fr');
      const { container } = renderHeader({
        layout,
        dnaBadge: (
          <DnaValidationBadge
            validation={null}
            canEdit
            onMutate={vi.fn()}
            onReload={vi.fn()}
            isOperationCurrent={() => true}
            confirmAction={vi.fn()}
            t={t}
          />
        ),
      });
      const badge = container.querySelector<HTMLButtonElement>(
        '.box-code-line .dna-validation-badge',
      );
      expect(badge?.tagName).toBe('BUTTON');
      expect(badge?.disabled).toBe(false);
      expect(badge?.classList.contains('entity-link')).toBe(true);
      expect(badge?.getAttribute('aria-label')).toBe(t('dnaMissing'));
      expect(badge?.textContent).toBe('');
      fireEvent.click(badge as HTMLButtonElement);
      expect(screen.getByRole('dialog')).toBeDefined();
    });
  }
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
          ? ['QR code label', 'Move', 'Transplanting', 'Deactivate tracking']
          : ['Move', 'Enable tracking'],
      );
    });
  }

  for (const layout of ['desktop', 'tablet'] as const) {
    it(`${layout} shows text buttons and puts deactivation in the more menu`, () => {
      const { container, onAction } = renderHeader({ layout });
      for (const name of ['Déplacer', 'Repiquer']) {
        const button = screen.getByRole('button', { name });
        expect(button.textContent).toBe(name);
        expect(button.querySelector('svg')).toBeNull();
      }
      expect(
        screen.queryByRole('button', { name: 'Désactiver le suivi' }),
      ).toBeNull();
      const more = screen.getByRole('button', {
        name: 'Plus d’actions DEMO-AAU-1.001',
      });
      expect(more.closest('.box-header-more')).not.toBeNull();
      expect(more.querySelector('.lucide-ellipsis')).not.toBeNull();
      fireEvent.click(more);
      const items = screen.getAllByRole('menuitem');
      expect(items.map((item) => item.textContent)).toEqual([
        'Désactiver le suivi',
      ]);
      expect(items[0].classList.contains('is-danger')).toBe(true);
      fireEvent.click(items[0]);
      expect(onAction).toHaveBeenCalledWith('tracking');
      expect(
        container.querySelector('.lucide-route, .lucide-git-fork'),
      ).toBeNull();
    });

    it(`${layout} shows reactivation as a plain button without a more menu`, () => {
      const { onAction } = renderHeader({ layout, active: false });
      const reactivate = screen.getByRole('button', {
        name: 'Réactiver le suivi',
      });
      expect(reactivate.querySelector('svg')).toBeNull();
      expect(reactivate.classList.contains('activate-box-trigger')).toBe(true);
      expect(
        screen.queryByRole('button', { name: /^Plus d’actions/ }),
      ).toBeNull();
      fireEvent.click(reactivate);
      expect(onAction).toHaveBeenCalledWith('tracking');
    });
  }

  it('desktop uses the shared secondary button style', () => {
    const { container } = renderHeader({ layout: 'desktop', active: false });
    for (const hook of ['.move-trigger', '.activate-box-trigger'])
      expect(
        container.querySelector(hook)?.classList.contains('secondary-button'),
      ).toBe(true);
  });

  it('tablet uses the desktop action buttons and a separate QR tile', () => {
    const { container } = renderHeader({ layout: 'tablet', language: 'en' });
    const buttons = container.querySelectorAll('.box-header-actions > button');
    expect(
      Array.from(buttons, (button) =>
        button.classList.contains('secondary-button'),
      ),
    ).toEqual([true, true]);
    expect(Array.from(buttons, (button) => button.textContent)).toEqual([
      'Move',
      'Transplanting',
    ]);
    expect(
      container.querySelector('.box-header-actions .box-header-more'),
    ).not.toBeNull();
  });

  it('desktop disables deactivation while saving and blocks its callback', () => {
    const { onAction } = renderHeader({ layout: 'desktop', busy: true });
    fireEvent.click(
      screen.getByRole('button', { name: 'Plus d’actions DEMO-AAU-1.001' }),
    );
    const item = screen.getByRole('menuitem', { name: 'Enregistrement...' });
    expect((item as HTMLButtonElement).disabled).toBe(true);
    fireEvent.click(item);
    expect(onAction).not.toHaveBeenCalledWith('tracking');
  });

  it('desktop disables reactivation while saving', () => {
    const { container } = renderHeader({
      layout: 'desktop',
      active: false,
      busy: true,
    });
    expect(
      container.querySelector<HTMLButtonElement>('.activate-box-trigger')
        ?.disabled,
    ).toBe(true);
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
    expect(container.querySelector('.box-header-actions')).toBeNull();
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
      expect(container.querySelectorAll('button')).toHaveLength(1);
      fireEvent.click(container.querySelector('button') as HTMLButtonElement);
      expect(
        screen.getAllByRole('menuitem').map((item) => item.textContent),
      ).toEqual(['Deactivate tracking']);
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

describe('BoxHeader note and tracking dates', () => {
  it.each(layouts)(
    'adds no element for a box without a note on %s',
    (layout) => {
      const { container } = renderHeader({ layout });
      expect(container.querySelector('.box-header-note')).toBeNull();
      expect(screen.queryByText('Note')).toBeNull();
      cleanup();
      const blank = renderHeader({ layout, note: '  \n ' });
      expect(blank.container.querySelector('.box-header-note')).toBeNull();
      cleanup();
    },
  );

  it.each(layouts)(
    'shows a short note under the fields without a toggle on %s',
    (layout) => {
      const { container } = renderHeader({
        layout,
        note: 'Demo note: keep away from the door.',
      });
      const row = container.querySelector('.box-header-note') as HTMLElement;
      expect(within(row).getByText('Note')).toBeDefined();
      expect(
        within(row).getByText('Demo note: keep away from the door.'),
      ).toBeDefined();
      expect(within(row).queryByRole('button')).toBeNull();
      // The note row follows every header field.
      const fields = container.querySelector('.box-header-fields');
      expect(
        fields?.compareDocumentPosition(row) ===
          Node.DOCUMENT_POSITION_FOLLOWING,
      ).toBe(true);
      cleanup();
    },
  );

  it('clamps a long note to two lines behind Voir plus and Voir moins', () => {
    const heights = vi
      .spyOn(HTMLElement.prototype, 'scrollHeight', 'get')
      .mockReturnValue(120);
    const clients = vi
      .spyOn(HTMLElement.prototype, 'clientHeight', 'get')
      .mockReturnValue(40);
    try {
      const { container } = renderHeader({
        note: 'Demo long note. '.repeat(40),
      });
      const row = container.querySelector('.box-header-note') as HTMLElement;
      const text = row.querySelector('p') as HTMLElement;
      expect(text.hasAttribute('data-expanded')).toBe(false);
      const more = within(row).getByRole('button', { name: 'Voir plus' });
      expect(more.getAttribute('aria-expanded')).toBe('false');
      expect(more.getAttribute('aria-controls')).toBe(text.id);
      fireEvent.click(more);
      expect(text.hasAttribute('data-expanded')).toBe(true);
      const less = within(row).getByRole('button', { name: 'Voir moins' });
      expect(less.getAttribute('aria-expanded')).toBe('true');
      fireEvent.click(less);
      expect(text.hasAttribute('data-expanded')).toBe(false);
    } finally {
      heights.mockRestore();
      clients.mockRestore();
      cleanup();
    }
  });

  it('shows the tracking end after the start for an inactive box', () => {
    const { container } = renderHeader({
      active: false,
      endDate: { label: 'Fin du suivi', value: '3 déc. 2026' },
    });
    expect(labels(container)).toEqual(['Début du suivi', 'Fin du suivi']);
    expect(fieldValue('Fin du suivi')).toBe('3 déc. 2026');
    cleanup();
  });

  it('puts the details edit in the more-actions menu before deactivation', () => {
    const t = createTranslator('fr');
    const { container, onAction } = renderHeader({
      actions: [
        { action: 'details', label: t('boxInfoEditAction') },
        ...actionsFor(t),
      ],
    });
    const actionsArea = container.querySelector(
      '.box-header-actions',
    ) as HTMLElement;
    expect(
      within(actionsArea).queryByRole('button', {
        name: 'Modifier les informations',
      }),
    ).toBeNull();
    fireEvent.click(
      within(actionsArea).getByRole('button', { name: /Plus d’actions/ }),
    );
    const items = screen.getAllByRole('menuitem');
    expect(items.map((item) => item.textContent)).toEqual([
      'Modifier les informations',
      'Désactiver le suivi',
    ]);
    fireEvent.click(items[0]);
    expect(onAction).toHaveBeenCalledWith('details');
    cleanup();
  });

  it('opens a more-actions menu on an inactive box only for the details edit', () => {
    const t = createTranslator('fr');
    const { container } = renderHeader({
      active: false,
      actions: [
        { action: 'details', label: t('boxInfoEditAction') },
        ...actionsFor(t, { active: false, write: false }),
      ],
    });
    const actionsArea = container.querySelector(
      '.box-header-actions',
    ) as HTMLElement;
    expect(
      within(actionsArea).getByRole('button', { name: 'Réactiver le suivi' }),
    ).toBeDefined();
    fireEvent.click(
      within(actionsArea).getByRole('button', { name: /Plus d’actions/ }),
    );
    expect(
      screen.getAllByRole('menuitem').map((item) => item.textContent),
    ).toEqual(['Modifier les informations']);
    cleanup();
  });
});
