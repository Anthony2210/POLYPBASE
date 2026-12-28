import type { PolypbaseIconName } from '../components/PolypbaseIcon';
import type { TranslationKey } from '../i18n';

export type NavigationTab =
  | 'pilotage'
  | 'overview'
  | 'zones'
  | 'exports'
  | 'labels'
  | 'admin'
  | 'profile';

export const NAVIGATION_ICONS: Record<NavigationTab, PolypbaseIconName> = {
  pilotage: 'box-alt',
  overview: 'overview',
  zones: 'location',
  exports: 'export-data',
  labels: 'label-sticker',
  admin: 'settings',
  profile: 'user',
};

export type NavigationGroupId = 'laboratory' | 'tools' | 'management';

export type NavigationGroup = {
  id: NavigationGroupId;
  labelKey: TranslationKey;
  tabs: readonly NavigationTab[];
};

/** Labelled sidebar groups; Profile sits apart, at the bottom of the sidebar. */
export const NAVIGATION_GROUPS: readonly NavigationGroup[] = [
  {
    id: 'laboratory',
    labelKey: 'navGroupLaboratory',
    tabs: ['pilotage', 'overview', 'zones'],
  },
  { id: 'tools', labelKey: 'navGroupTools', tabs: ['labels', 'exports'] },
  { id: 'management', labelKey: 'navGroupManagement', tabs: ['admin'] },
];

/**
 * Keeps only the entries available to the current role and device, and drops
 * a group left without any entry.
 */
export function getNavigationGroups(
  availableTabs: readonly NavigationTab[],
): NavigationGroup[] {
  return NAVIGATION_GROUPS.map((group) => ({
    ...group,
    tabs: group.tabs.filter((tab) => availableTabs.includes(tab)),
  })).filter((group) => group.tabs.length > 0);
}
