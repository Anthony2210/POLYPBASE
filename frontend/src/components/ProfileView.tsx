import { useState } from 'react';

import type { ProfilePhotoResource } from '../hooks/useProfilePhoto';
import type { Translator } from '../i18n';
import type {
  BoxSearchFilterPreference,
  OverviewGroupingPreference,
  UserPreferencePatch,
  UserProfile,
} from '../types';
import { getAccountMemberRoleLabel } from '../utils/accountMembers';
import { getErrorMessage } from '../utils/errors';
import {
  formatReadableUserIdentity,
  getUserInitials,
} from '../utils/userIdentity';
import PageLoader from './PageLoader';
import PolypbaseIcon from './PolypbaseIcon';
import ProfilePhotoControls from './ProfilePhotoControls';
import ProfileSecurity from './ProfileSecurity';
import { ProfileSettingRow, ProfileSettingsCard } from './ProfileSettings';
import styles from './ProfileView.module.css';
import SegmentedControl from './SegmentedControl';
import Tabs from './Tabs';
import UserBadge from './UserBadge';

type ProfileTabId = 'preferences' | 'security';

type ProfileLabels = {
  account: string;
  logoutAction: string;
  logoutError: string;
  profileLanguage: string;
  profileMemberships: string;
  profileNoEmail: string;
  profileNoMembership: string;
  profileAllOrganizationsAccess: string;
  profilePreferences: string;
  workingInstitution: string;
  profileDefaultOrganization: string;
  profileFullAccess: string;
  roleResponsable: string;
  roleDescAdmin: string;
  roleDescTechnician: string;
  roleDescViewer: string;
  saving: string;
};

export default function ProfileView({
  isLoading,
  labels,
  onLogout,
  onUpdatePreferences,
  photo,
  profile,
  t,
}: {
  isLoading: boolean;
  labels: ProfileLabels;
  onLogout: () => Promise<void>;
  onUpdatePreferences: (patch: UserPreferencePatch) => Promise<void>;
  photo: ProfilePhotoResource;
  profile: UserProfile | null;
  t: Translator;
}) {
  const [activeTab, setActiveTab] = useState<ProfileTabId>('preferences');
  const [isSaving, setIsSaving] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);
  const [isLoggingOut, setIsLoggingOut] = useState(false);
  const [logoutError, setLogoutError] = useState<string | null>(null);

  async function handlePreferenceChange(patch: UserPreferencePatch) {
    setIsSaving(true);
    setSaveError(null);
    try {
      await onUpdatePreferences(patch);
    } catch (requestError) {
      setSaveError(getErrorMessage(requestError));
    } finally {
      setIsSaving(false);
    }
  }

  async function handleLogout() {
    if (isLoggingOut) return;

    setIsLoggingOut(true);
    setLogoutError(null);
    try {
      await onLogout();
    } catch {
      setLogoutError(labels.logoutError);
      setIsLoggingOut(false);
    }
  }

  if (isLoading) {
    return <PageLoader variant="profile" label={labels.account} />;
  }

  if (!profile) return null;

  const fullName = formatReadableUserIdentity({ ...profile, email: '' });
  const email = profile.email.trim();
  const overviewGrouping: OverviewGroupingPreference =
    profile.overview_grouping ?? 'weekday';
  const searchFilterDesktop: BoxSearchFilterPreference =
    profile.box_search_filter_desktop ?? 'active';
  const searchFilterTablet: BoxSearchFilterPreference =
    profile.box_search_filter_tablet ?? 'active';
  const searchFilterPhone: BoxSearchFilterPreference =
    profile.box_search_filter_phone ?? 'active';
  const defaultOrganizationValue =
    profile.default_organization_id != null
      ? String(profile.default_organization_id)
      : '';

  const searchFilterOptions: readonly {
    value: BoxSearchFilterPreference;
    label: string;
  }[] = [
    { value: 'active', label: t('commonActiveBoxFilter') },
    { value: 'all', label: t('commonAllBoxStatuses') },
    { value: 'inactive', label: t('commonInactiveBoxFilter') },
  ];

  const deviceSearchFilters: readonly {
    key:
      | 'box_search_filter_desktop'
      | 'box_search_filter_tablet'
      | 'box_search_filter_phone';
    label: string;
    value: BoxSearchFilterPreference;
  }[] = [
    {
      key: 'box_search_filter_desktop',
      label: t('profileDeviceDesktop'),
      value: searchFilterDesktop,
    },
    {
      key: 'box_search_filter_tablet',
      label: t('profileDeviceTablet'),
      value: searchFilterTablet,
    },
    {
      key: 'box_search_filter_phone',
      label: t('profileDevicePhone'),
      value: searchFilterPhone,
    },
  ];

  return (
    <section className="profile-page">
      <header className={styles.identityCard}>
        <div className={styles.identityHeading}>
          <UserBadge
            className={styles.identityBadge}
            initials={getUserInitials(profile)}
            imageUrl={photo.url}
          />
          <div className={styles.identityMain}>
            <h2>{fullName || email || labels.profileNoEmail}</h2>
            {fullName && email && <span className="muted">{email}</span>}
          </div>
        </div>
        <ProfilePhotoControls key={profile.id} photo={photo} t={t} />
      </header>

      <Tabs<ProfileTabId>
        idPrefix="profile"
        label={t('profileSections')}
        options={[
          { value: 'preferences', label: labels.profilePreferences },
          { value: 'security', label: t('profileSecurity') },
        ]}
        value={activeTab}
        onChange={setActiveTab}
      />

      {activeTab === 'preferences' ? (
        <div
          id="profile-panel-preferences"
          className={styles.tabPanel}
          role="tabpanel"
          aria-labelledby="profile-tab-preferences"
        >
          <ProfileSettingsCard title={labels.profilePreferences}>
            <div className={styles.preferencesGrid}>
              <label className={styles.preferenceField}>
                <span>{labels.profileLanguage}</span>
                <select
                  value={profile.interface_language}
                  disabled={isSaving}
                  onChange={(event) =>
                    void handlePreferenceChange({
                      interface_language: event.target.value,
                    })
                  }
                >
                  {profile.available_languages.map((item) => (
                    <option key={item.code} value={item.code}>
                      {item.label}
                    </option>
                  ))}
                </select>
              </label>

              <label className={styles.preferenceField}>
                <span>{t('profileOverviewGrouping')}</span>
                <select
                  value={overviewGrouping}
                  disabled={isSaving}
                  onChange={(event) =>
                    void handlePreferenceChange({
                      overview_grouping: event.target
                        .value as OverviewGroupingPreference,
                    })
                  }
                >
                  <option value="weekday">{t('overviewByWeekday')}</option>
                  <option value="location">{t('overviewByZone')}</option>
                  <option value="species">{t('overviewBySpecies')}</option>
                  <option value="none">{t('overviewNoGrouping')}</option>
                </select>
              </label>

              {profile.memberships.length > 0 ? (
                <label className={styles.preferenceField}>
                  <span>{t('profileDefaultInstitution')}</span>
                  <select
                    value={defaultOrganizationValue}
                    disabled={isSaving}
                    onChange={(event) => {
                      const raw = event.target.value;
                      void handlePreferenceChange({
                        default_organization_id: raw ? Number(raw) : null,
                      });
                    }}
                  >
                    <option value="">
                      {t('profileDefaultInstitutionAsk')}
                    </option>
                    {profile.memberships.map((membership) => (
                      <option
                        key={membership.organization.id}
                        value={String(membership.organization.id)}
                      >
                        {membership.organization.name}
                      </option>
                    ))}
                  </select>
                </label>
              ) : null}
            </div>

            <div className={styles.searchDefaults}>
              <p className={styles.preferenceGroupLabel}>
                {t('profileBoxSearchDefault')}
              </p>
              <div className={styles.searchDeviceList}>
                {deviceSearchFilters.map((device) => (
                  <ProfileSettingRow
                    key={device.key}
                    label={
                      <span className={styles.searchDeviceLabel}>
                        {device.label}
                      </span>
                    }
                  >
                    <SegmentedControl<BoxSearchFilterPreference>
                      label={`${t('profileBoxSearchDefault')} ${device.label}`}
                      options={searchFilterOptions}
                      value={device.value}
                      disabled={isSaving}
                      onChange={(nextValue) =>
                        void handlePreferenceChange({
                          [device.key]: nextValue,
                        })
                      }
                    />
                  </ProfileSettingRow>
                ))}
              </div>
            </div>

            {saveError ? (
              <p className="inline-error" role="alert">
                {saveError}
              </p>
            ) : null}
          </ProfileSettingsCard>

          <section className={`profile-block ${styles.membershipsCard}`}>
            <div className="section-title">
              <h2>{labels.profileMemberships}</h2>
            </div>
            {profile.memberships.length > 0 ? (
              <ul className={styles.membershipsList}>
                {profile.memberships.map((membership) => (
                  <li
                    key={membership.organization.id}
                    className={styles.membershipItem}
                  >
                    <strong>{membership.organization.name}</strong>
                    <span className={styles.membershipRole}>
                      {getAccountMemberRoleLabel(
                        membership,
                        labels.roleResponsable,
                      )}
                    </span>
                  </li>
                ))}
              </ul>
            ) : (
              <p className={styles.membershipsEmpty}>
                {profile.is_superuser
                  ? labels.profileAllOrganizationsAccess
                  : labels.profileNoMembership}
              </p>
            )}
          </section>
        </div>
      ) : (
        <div
          id="profile-panel-security"
          className={styles.tabPanel}
          role="tabpanel"
          aria-labelledby="profile-tab-security"
        >
          <ProfileSecurity
            key={profile.id}
            email={profile.email}
            passwordResetTimeoutSeconds={profile.password_reset_timeout_seconds}
            t={t}
          />
          <div className={styles.logout}>
            <button
              className="danger-button"
              type="button"
              disabled={isLoggingOut}
              onClick={handleLogout}
            >
              <span className="button-icon-label">
                {!isLoggingOut ? (
                  <PolypbaseIcon name="logout" size={17} />
                ) : null}
                {isLoggingOut ? labels.saving : labels.logoutAction}
              </span>
            </button>
            {logoutError ? (
              <p className="inline-error" role="alert">
                {logoutError}
              </p>
            ) : null}
          </div>
        </div>
      )}
    </section>
  );
}
