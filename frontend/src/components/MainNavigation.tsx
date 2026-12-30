import type { Translator } from '../i18n';
import {
  getNavigationGroups,
  NAVIGATION_ICONS,
  type NavigationTab,
} from '../utils/mainNavigation';
import {
  PHONE_NAVIGATION_ITEMS,
  type PhoneDestination,
} from '../utils/phoneNavigation';
import {
  formatReadableUserIdentity,
  getUserInitials,
  type ReadableUserIdentity,
} from '../utils/userIdentity';
import styles from './MainNavigation.module.css';
import PolypbaseIcon from './PolypbaseIcon';
import UserBadge from './UserBadge';

const PROFILE_NAME_ID = 'main-navigation-profile-name';

function classes(...names: Array<string | false | undefined>): string {
  return names.filter(Boolean).join(' ');
}

type SidebarNavigationProps = {
  /** Entries available to the current role and device, Profile included. */
  tabs: readonly NavigationTab[];
  activeTab: NavigationTab;
  /** `rail`: the icon-only tablet rail; `sidebar`: the desktop sidebar. */
  variant: 'sidebar' | 'rail';
  isCollapsed: boolean;
  identity: ReadableUserIdentity | null;
  profilePhotoUrl?: string | null;
  t: Translator;
  onSelectTab: (tab: NavigationTab) => void;
  /** Desktop only: shows the collapse button on its own row below Profile. */
  onToggleCollapsed?: () => void;
};

/**
 * Main navigation for the desktop sidebar and the tablet rail. The desktop
 * sidebar groups its entries under labelled headings; Profile sits apart at
 * the bottom with the user's badge.
 */
export function SidebarNavigation({
  tabs,
  activeTab,
  variant,
  isCollapsed,
  identity,
  profilePhotoUrl,
  t,
  onSelectTab,
  onToggleCollapsed,
}: SidebarNavigationProps) {
  const isRail = variant === 'rail';
  const areLabelsHidden = isRail || isCollapsed;
  const iconSize = isRail ? 22 : 19;
  const destinations = tabs.filter((tab) => tab !== 'profile');

  function renderEntry(tab: NavigationTab) {
    const label = t(tab);
    const isSelected = tab === activeTab;
    return (
      <button
        key={tab}
        className={classes(styles.entry, isSelected && styles.selected)}
        type="button"
        aria-current={isSelected ? 'page' : undefined}
        aria-label={areLabelsHidden ? label : undefined}
        title={areLabelsHidden ? label : undefined}
        onClick={() => onSelectTab(tab)}
      >
        <span className={styles.icon} aria-hidden="true">
          <PolypbaseIcon name={NAVIGATION_ICONS[tab]} size={iconSize} />
        </span>
        {areLabelsHidden ? null : <span className={styles.label}>{label}</span>}
      </button>
    );
  }

  function renderProfile() {
    const label = t('profile');
    const isSelected = activeTab === 'profile';
    const name = formatReadableUserIdentity(identity);
    const showsName = !areLabelsHidden && name !== '';
    return (
      <button
        className={classes(
          styles.entry,
          styles.profile,
          isSelected && styles.selected,
        )}
        type="button"
        aria-current={isSelected ? 'page' : undefined}
        aria-label={label}
        aria-describedby={showsName ? PROFILE_NAME_ID : undefined}
        title={areLabelsHidden ? label : name || undefined}
        onClick={() => onSelectTab('profile')}
      >
        <span className={styles.icon}>
          <UserBadge
            initials={getUserInitials(identity)}
            imageUrl={profilePhotoUrl}
          />
        </span>
        {areLabelsHidden ? null : (
          <span className={styles.identity}>
            {/* The name replaces the visible caption; Profil stays the
                accessible name and is shown when there is no name. */}
            {showsName ? (
              <span id={PROFILE_NAME_ID} className={styles.name}>
                {name}
              </span>
            ) : (
              <span className={styles.caption}>{label}</span>
            )}
          </span>
        )}
      </button>
    );
  }

  const hasProfile = tabs.includes('profile');
  return (
    <nav
      className={classes(
        styles.nav,
        isRail && styles.rail,
        isCollapsed && styles.collapsed,
      )}
      aria-label={t('mainNavigation')}
      data-navigation={variant}
    >
      <div className={styles.destinations}>
        {isRail
          ? destinations.map(renderEntry)
          : getNavigationGroups(destinations).map((group) => {
              const headingId = `main-navigation-group-${group.id}`;
              return (
                // biome-ignore lint/a11y/useSemanticElements: A named group of navigation buttons, not a set of form fields.
                <div
                  key={group.id}
                  className={styles.group}
                  role="group"
                  aria-labelledby={headingId}
                >
                  <span className={styles.groupLabel}>
                    <span
                      id={headingId}
                      className={isCollapsed ? 'sr-only' : undefined}
                    >
                      {t(group.labelKey)}
                    </span>
                  </span>
                  {group.tabs.map(renderEntry)}
                </div>
              );
            })}
      </div>
      {hasProfile || onToggleCollapsed ? (
        <div className={styles.footer}>
          {hasProfile ? renderProfile() : null}
          {onToggleCollapsed ? (
            <button
              className={styles.toggle}
              type="button"
              onClick={onToggleCollapsed}
              aria-label={
                isCollapsed ? t('sidebarExpand') : t('sidebarCollapse')
              }
              title={isCollapsed ? t('sidebarExpand') : t('sidebarCollapse')}
            >
              <PolypbaseIcon
                name={isCollapsed ? 'chevrons-right' : 'chevrons-left'}
                size={18}
              />
            </button>
          ) : null}
        </div>
      ) : null}
    </nav>
  );
}

type PhoneBottomNavigationProps = {
  activeTab: NavigationTab;
  identity: ReadableUserIdentity | null;
  profilePhotoUrl?: string | null;
  t: Translator;
  onOpenQr: () => void;
  onSelectTab: (tab: PhoneDestination) => void;
};

/** Phone bottom bar: four destinations around the raised QR action. */
export function PhoneBottomNavigation({
  activeTab,
  identity,
  profilePhotoUrl,
  t,
  onOpenQr,
  onSelectTab,
}: PhoneBottomNavigationProps) {
  return (
    <nav
      className={styles.phoneBar}
      aria-label={t('mainNavigation')}
      data-navigation="phone"
    >
      {PHONE_NAVIGATION_ITEMS.map((item) => {
        const label = t(item.labelKey);

        if (item.kind === 'action') {
          return (
            <button
              key={item.action}
              className={styles.phoneQr}
              type="button"
              aria-label={t('searchOrScan')}
              title={label}
              onClick={onOpenQr}
            >
              <span className={styles.phoneIcon} aria-hidden="true">
                <PolypbaseIcon name={item.icon} size={28} />
              </span>
            </button>
          );
        }

        const isSelected = item.tab === activeTab;
        return (
          <button
            key={item.tab}
            className={classes(
              styles.phoneEntry,
              item.tab === 'profile' && styles.profile,
              isSelected && styles.selected,
            )}
            type="button"
            aria-label={label}
            title={label}
            aria-current={isSelected ? 'page' : undefined}
            onClick={() => onSelectTab(item.tab)}
          >
            <span className={styles.phoneIcon} aria-hidden="true">
              {item.tab === 'profile' ? (
                <UserBadge
                  initials={getUserInitials(identity)}
                  imageUrl={profilePhotoUrl}
                />
              ) : (
                <PolypbaseIcon name={item.icon} size={24} />
              )}
            </span>
          </button>
        );
      })}
    </nav>
  );
}
