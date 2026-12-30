import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';

import { createTranslator } from '../i18n';
import { NAVIGATION_ICONS, type NavigationTab } from '../utils/mainNavigation';
import { PHONE_NAVIGATION_ITEMS } from '../utils/phoneNavigation';
import { PhoneBottomNavigation, SidebarNavigation } from './MainNavigation';

const t = createTranslator('fr');

// The tab lists App passes for each role and device.
const DESKTOP_ADMIN_TABS: NavigationTab[] = [
  'pilotage',
  'overview',
  'zones',
  'exports',
  'labels',
  'admin',
  'profile',
];
const DESKTOP_MEMBER_TABS = DESKTOP_ADMIN_TABS.filter((tab) => tab !== 'admin');
const LAB_TABS: NavigationTab[] = [
  'pilotage',
  'overview',
  'zones',
  'labels',
  'profile',
];

const camille = {
  first_name: 'Camille',
  last_name: 'Durand',
  email: 'camille@example.test',
};
const hanako = { first_name: '花子', last_name: '山田', email: '' };

function renderSidebar(
  props: Partial<Parameters<typeof SidebarNavigation>[0]> = {},
) {
  const onSelectTab = vi.fn();
  const onToggleCollapsed = vi.fn();
  const view = render(
    <SidebarNavigation
      tabs={DESKTOP_ADMIN_TABS}
      activeTab="overview"
      variant="sidebar"
      isCollapsed={false}
      identity={camille}
      t={t}
      onSelectTab={onSelectTab}
      onToggleCollapsed={onToggleCollapsed}
      {...props}
    />,
  );
  return { ...view, onSelectTab, onToggleCollapsed };
}

function description(element: HTMLElement) {
  const id = element.getAttribute('aria-describedby');
  return id ? (document.getElementById(id)?.textContent ?? '') : '';
}

function entryNames(container: HTMLElement) {
  return within(container)
    .getAllByRole('button')
    .map((button) => button.getAttribute('aria-label') ?? button.textContent);
}

describe('SidebarNavigation on desktop', () => {
  it('groups an administrator’s entries under three labelled groups', () => {
    renderSidebar();
    const nav = screen.getByRole('navigation', { name: t('mainNavigation') });

    expect(
      within(nav)
        .getAllByRole('group')
        .map((group) => group.getAttribute('aria-labelledby')),
    ).toHaveLength(3);
    expect(
      entryNames(screen.getByRole('group', { name: 'Laboratoire' })),
    ).toEqual(['Suivi', 'Vue d’ensemble', 'Emplacements']);
    expect(entryNames(screen.getByRole('group', { name: 'Outils' }))).toEqual([
      'Étiquettes',
      'Exports',
    ]);
    expect(entryNames(screen.getByRole('group', { name: 'Gestion' }))).toEqual([
      'Administration',
    ]);
  });

  it('hides the Gestion group when the role has no Administration entry', () => {
    renderSidebar({ tabs: DESKTOP_MEMBER_TABS });

    expect(screen.queryByRole('group', { name: 'Gestion' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Administration' })).toBeNull();
    expect(screen.getAllByRole('group')).toHaveLength(2);
  });

  it('keeps Profile out of the groups, with the user’s name and initials', () => {
    renderSidebar();
    const profile = screen.getByRole('button', { name: 'Profil' });

    for (const group of screen.getAllByRole('group'))
      expect(group.contains(profile)).toBe(false);
    expect(description(profile)).toBe('Camille DURAND');
    expect(profile.textContent).toBe('CDCamille DURAND');
    expect(profile.getAttribute('title')).toBe('Camille DURAND');
  });

  it('shows the name in place of the Profil caption, and Profil without a name', () => {
    const { rerender, onSelectTab } = renderSidebar({
      identity: {
        first_name: 'Prodcopy',
        last_name: 'Administratrice-Longuenomdefamille',
        email: '',
      },
    });
    const profile = () => screen.getByRole('button', { name: 'Profil' });
    // The identity block follows the decorative badge.
    const visibleText = () =>
      Array.from(profile().lastElementChild?.children ?? []).map(
        (node) => node.textContent,
      );

    // The name is the only visible text; Profil stays the accessible name.
    expect(visibleText()).toEqual([
      'Prodcopy ADMINISTRATRICE-LONGUENOMDEFAMILLE',
    ]);
    expect(profile().getAttribute('aria-label')).toBe('Profil');
    expect(profile().getAttribute('title')).toBe(
      'Prodcopy ADMINISTRATRICE-LONGUENOMDEFAMILLE',
    );
    expect(description(profile())).toBe(
      'Prodcopy ADMINISTRATRICE-LONGUENOMDEFAMILLE',
    );

    rerender(
      <SidebarNavigation
        tabs={DESKTOP_ADMIN_TABS}
        activeTab="overview"
        variant="sidebar"
        isCollapsed={false}
        identity={{ first_name: ' ', last_name: '', email: '' }}
        t={t}
        onSelectTab={onSelectTab}
      />,
    );
    expect(visibleText()).toEqual(['Profil']);
    expect(profile().getAttribute('title')).toBeNull();
    expect(description(profile())).toBe('');
  });

  it('marks only the current entry, including Profile', () => {
    const { rerender, onSelectTab } = renderSidebar();
    const current = () =>
      screen
        .getAllByRole('button')
        .filter((button) => button.getAttribute('aria-current') === 'page');

    expect(current().map((button) => button.textContent)).toEqual([
      'Vue d’ensemble',
    ]);

    rerender(
      <SidebarNavigation
        tabs={DESKTOP_ADMIN_TABS}
        activeTab="profile"
        variant="sidebar"
        isCollapsed={false}
        identity={camille}
        t={t}
        onSelectTab={onSelectTab}
      />,
    );
    expect(current()).toEqual([screen.getByRole('button', { name: 'Profil' })]);
  });

  it('opens the chosen entry and keeps the keyboard order', async () => {
    const user = userEvent.setup();
    const { onSelectTab, onToggleCollapsed } = renderSidebar();

    await user.click(screen.getByRole('button', { name: 'Exports' }));
    await user.click(screen.getByRole('button', { name: 'Profil' }));
    expect(onSelectTab.mock.calls).toEqual([['exports'], ['profile']]);

    (document.activeElement as HTMLElement).blur();
    const order: string[] = [];
    for (let index = 0; index < 8; index++) {
      await user.tab();
      const focused = document.activeElement as HTMLElement;
      order.push(
        focused.getAttribute('aria-label') ?? focused.textContent ?? '',
      );
    }
    expect(order).toEqual([
      'Suivi',
      'Vue d’ensemble',
      'Emplacements',
      'Étiquettes',
      'Exports',
      'Administration',
      'Profil',
      'Réduire le menu',
    ]);

    await user.keyboard('{Enter}');
    expect(onToggleCollapsed).toHaveBeenCalledTimes(1);
  });

  it('shows icons only when collapsed, with names as tooltips and groups still named', () => {
    renderSidebar({ isCollapsed: true });

    for (const name of ['Laboratoire', 'Outils', 'Gestion'])
      expect(screen.getByRole('group', { name })).toBeTruthy();
    const overview = screen.getByRole('button', { name: 'Vue d’ensemble' });
    expect(overview.getAttribute('title')).toBe('Vue d’ensemble');
    expect(overview.textContent).toMatch(/^$/);

    const profile = screen.getByRole('button', { name: 'Profil' });
    expect(profile.textContent).toMatch(/^CD$/);
    expect(profile.getAttribute('title')).toBe('Profil');
    expect(description(profile)).toBe('');
    expect(
      screen.getByRole('button', { name: 'Agrandir le menu' }),
    ).toBeTruthy();
  });

  it('cuts nothing from a long name and exposes it whole', () => {
    const longName = {
      first_name: 'Marie-Christine Bérénice',
      last_name: 'de la Tour d’Auvergne-Lauraguais',
      email: '',
    };
    renderSidebar({ identity: longName });
    const profile = screen.getByRole('button', { name: 'Profil' });

    expect(description(profile)).toBe(
      'Marie-Christine Bérénice DE LA TOUR D’AUVERGNE-LAURAGUAIS',
    );
    expect(profile.getAttribute('title')).toBe(
      'Marie-Christine Bérénice DE LA TOUR D’AUVERGNE-LAURAGUAIS',
    );
    expect(profile.textContent).toMatch(/^MD/);
  });

  it('leaves no trace of the previous user after an account change or sign-out', () => {
    const { rerender, onSelectTab } = renderSidebar();
    const renderFor = (identity: typeof camille | null) =>
      rerender(
        <SidebarNavigation
          tabs={DESKTOP_ADMIN_TABS}
          activeTab="overview"
          variant="sidebar"
          isCollapsed={false}
          identity={identity}
          t={t}
          onSelectTab={onSelectTab}
        />,
      );

    renderFor(hanako);
    const nav = screen.getByRole('navigation');
    expect(nav.textContent).not.toMatch(/Camille|DURAND|CD/);
    expect(screen.getByRole('button', { name: 'Profil' }).textContent).toBe(
      '花山花子 山田',
    );

    renderFor(null);
    const profile = screen.getByRole('button', { name: 'Profil' });
    expect(nav.textContent).not.toMatch(/花|山/);
    expect(profile.textContent).toMatch(/^Profil$/);
    expect(description(profile)).toBe('');
  });
});

describe('SidebarNavigation on the tablet rail', () => {
  it('keeps the entries and order as a flat icon list with Profile last', () => {
    render(
      <SidebarNavigation
        tabs={LAB_TABS}
        activeTab="zones"
        variant="rail"
        isCollapsed={false}
        identity={camille}
        t={t}
        onSelectTab={vi.fn()}
      />,
    );

    expect(screen.queryAllByRole('group')).toHaveLength(0);
    expect(entryNames(screen.getByRole('navigation'))).toEqual([
      'Suivi',
      'Vue d’ensemble',
      'Emplacements',
      'Étiquettes',
      'Profil',
    ]);
    expect(
      screen.queryByRole('button', { name: /menu/ }),
      'no collapse button on the rail',
    ).toBeNull();
    expect(
      screen
        .getByRole('button', { name: 'Emplacements' })
        .getAttribute('aria-current'),
    ).toBe('page');
    expect(screen.getByRole('button', { name: 'Profil' }).textContent).toMatch(
      /^CD$/,
    );
  });
});

describe('PhoneBottomNavigation', () => {
  function renderPhone(
    activeTab: NavigationTab,
    identity: typeof camille | null = camille,
  ) {
    return render(
      <PhoneBottomNavigation
        activeTab={activeTab}
        identity={identity}
        t={t}
        onOpenQr={vi.fn()}
        onSelectTab={vi.fn()}
      />,
    );
  }

  it('keeps four destinations around the central QR action', () => {
    renderPhone('labels');

    expect(entryNames(screen.getByRole('navigation'))).toEqual([
      'Vue d’ensemble',
      'Emplacements',
      'Recherche ou scan',
      'Étiquettes',
      'Profil',
    ]);
    const current = screen
      .getAllByRole('button')
      .filter((button) => button.getAttribute('aria-current') === 'page');
    expect(current).toEqual([
      screen.getByRole('button', { name: 'Étiquettes' }),
    ]);
  });

  it('shows the current user’s initials on Profile and follows a user change', () => {
    const { rerender } = renderPhone('profile');
    const profile = () => screen.getByRole('button', { name: 'Profil' });
    expect(profile().textContent).toMatch(/^CD$/);
    expect(profile().getAttribute('aria-current')).toBe('page');

    rerender(
      <PhoneBottomNavigation
        activeTab="profile"
        identity={null}
        t={t}
        onOpenQr={vi.fn()}
        onSelectTab={vi.fn()}
      />,
    );
    expect(profile().textContent).toMatch(/^$/);
    expect(profile().querySelector('svg')).not.toBeNull();
  });
});

describe('Labels navigation icon', () => {
  it('uses label-sticker across desktop, tablet and phone while keeping qr-scan for scanning only', () => {
    expect(NAVIGATION_ICONS.labels).toBe('label-sticker');
    const phoneLabels = PHONE_NAVIGATION_ITEMS.find(
      (item) => item.kind === 'destination' && item.tab === 'labels',
    );
    const phoneQr = PHONE_NAVIGATION_ITEMS.find(
      (item) => item.kind === 'action' && item.action === 'qr',
    );
    expect(phoneLabels?.icon).toBe('label-sticker');
    expect(phoneQr?.icon).toBe('qr-scan');

    const { unmount: unmountDesktop } = renderSidebar({ activeTab: 'labels' });
    const desktopSvg = screen
      .getByRole('button', { name: 'Étiquettes' })
      .querySelector('svg');
    expect(desktopSvg?.getAttribute('width')).toBe('19');
    expect(desktopSvg?.getAttribute('height')).toBe('19');
    const desktopMarkup = desktopSvg?.innerHTML;
    unmountDesktop();

    const { unmount: unmountRail } = render(
      <SidebarNavigation
        tabs={LAB_TABS}
        activeTab="labels"
        variant="rail"
        isCollapsed={false}
        identity={camille}
        t={t}
        onSelectTab={vi.fn()}
      />,
    );
    const railSvg = screen
      .getByRole('button', { name: 'Étiquettes' })
      .querySelector('svg');
    expect(railSvg?.getAttribute('width')).toBe('22');
    expect(railSvg?.getAttribute('height')).toBe('22');
    expect(railSvg?.innerHTML).toBe(desktopMarkup);
    unmountRail();

    render(
      <PhoneBottomNavigation
        activeTab="labels"
        identity={camille}
        t={t}
        onOpenQr={vi.fn()}
        onSelectTab={vi.fn()}
      />,
    );
    const phoneLabelsSvg = screen
      .getByRole('button', { name: 'Étiquettes' })
      .querySelector('svg');
    const phoneScanSvg = screen
      .getByRole('button', { name: 'Recherche ou scan' })
      .querySelector('svg');
    expect(phoneLabelsSvg?.getAttribute('width')).toBe('24');
    expect(phoneLabelsSvg?.getAttribute('height')).toBe('24');
    expect(phoneLabelsSvg?.innerHTML).toBe(desktopMarkup);
    expect(phoneScanSvg?.innerHTML).not.toBe(desktopMarkup);
  });
});
