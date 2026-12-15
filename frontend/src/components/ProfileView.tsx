import { useState } from 'react';

import type { Translator } from '../i18n';
import type {
  BoxSearchFilterPreference,
  OverviewGroupingPreference,
  UserPreferencePatch,
  UserProfile,
} from '../types';
import { getAccountMemberRoleLabel } from '../utils/accountMembers';
import { getErrorMessage } from '../utils/errors';
import { formatReadableUserIdentity } from '../utils/userIdentity';
import PageLoader from './PageLoader';
import PolypbaseIcon from './PolypbaseIcon';
import ProfileSecurity from './ProfileSecurity';
import SegmentedControl from './SegmentedControl';
import Tabs from './Tabs';

type ProfileTabId = 'preferences' | 'security';

type ProfileLabels = {
  account: string;
  logoutAction: string;
  logoutError: string;
  profileEmail: string;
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
  profile,
  t,
}: {
  isLoading: boolean;
  labels: ProfileLabels;
  onLogout: () => Promise<void>;
  onUpdatePreferences: (patch: UserPreferencePatch) => Promise<void>;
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

  const fullName = formatProfileName(profile);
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
      <header className="profile-identity-card">
        <div className="profile-identity-main">
          <p className="eyebrow">{labels.account}</p>
          <h2>{fullName}</h2>
          <div className="profile-identity-meta">
            <span className="profile-meta-item">
              <small>{labels.profileEmail}</small>
              {profile.email || labels.profileNoEmail}
            </span>
          </div>
        </div>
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
          className="profile-tab-panel"
          role="tabpanel"
          aria-labelledby="profile-tab-preferences"
        >
          <section className="profile-block profile-preferences-card">
            <div className="section-title">
              <h2>{labels.profilePreferences}</h2>
            </div>

            <div className="profile-preferences-grid">
              <label className="profile-preference-field">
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

              <label className="profile-preference-field">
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
                <label className="profile-preference-field">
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

            <div className="profile-search-defaults">
              <p className="profile-preference-group-label">
                {t('profileBoxSearchDefault')}
              </p>
              <div className="profile-search-device-list">
                {deviceSearchFilters.map((device) => (
                  <div key={device.key} className="profile-search-device-row">
                    <span className="profile-search-device-label">
                      {device.label}
                    </span>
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
                  </div>
                ))}
              </div>
            </div>

            {saveError ? (
              <p className="inline-error" role="alert">
                {saveError}
              </p>
            ) : null}
          </section>

          <section className="profile-block profile-memberships-card">
            <div className="section-title">
              <h2>{labels.profileMemberships}</h2>
            </div>
            {profile.memberships.length > 0 ? (
              <ul className="profile-memberships-list">
                {profile.memberships.map((membership) => (
                  <li
                    key={membership.organization.id}
                    className="profile-membership-item"
                  >
                    <strong>{membership.organization.name}</strong>
                    <span className="profile-membership-role">
                      {getAccountMemberRoleLabel(
                        membership,
                        labels.roleResponsable,
                      )}
                    </span>
                  </li>
                ))}
              </ul>
            ) : (
              <p className="profile-memberships-empty">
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
          className="profile-tab-panel"
          role="tabpanel"
          aria-labelledby="profile-tab-security"
        >
          <ProfileSecurity key={profile.id} email={profile.email} t={t} />
          <section className="profile-block profile-security-card">
            <div className="profile-logout-row">
              <button
                className="profile-sign-out"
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
          </section>
        </div>
      )}
    </section>
  );
}

function formatProfileName(profile: UserProfile): string {
  return formatReadableUserIdentity(profile) || '—';
}
