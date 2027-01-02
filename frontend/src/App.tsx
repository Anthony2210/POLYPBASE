import {
  lazy,
  Suspense,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from 'react';

import {
  ApiError,
  ApiResourceCancelledError,
  apiDelete,
  apiGet,
  apiPatch,
  apiPut,
  apiPost,
  getStoredActiveOrganizationId,
  invalidateInFlightGet,
  setActiveOrganizationContext,
} from './api/client';

import {
  createTranslator,
  getStoredInterfaceLanguage,
  resolveLanguage,
  setStoredInterfaceLanguage,
  type Language,
  type Translator,
} from './i18n';
import type { AdminSectionKey } from './components/AdminView';
import {
  adminSpeciesPath,
  legacySpeciesAdminRedirect,
  type AdminSpeciesTarget,
} from './utils/speciesCatalog';
import {
  memberSpeciesPath,
  memberSpeciesStrainBoxesPath,
  parseMemberSpeciesPath,
} from './utils/memberSpecies';

import type {
  DnaValidationMutation,
  MeasurementCorrectionHandle,
} from './types';
import { decodeOverviewPageResponse } from './api/overview';
import {
  mergeOverviewPlanning,
  settleOverviewPlanningWrites,
  type OverviewPlanningPayload,
  type OverviewPlanningWrites,
} from './utils/overviewPlanningWrites';
import BoxPage, { type BoxPageSessionRecovery } from './components/BoxPage';
import DetailBackButton from './components/DetailBackButton';

import { useConfirmAction } from './components/ConfirmActionModal';
import {
  PageError,
  RouteErrorBoundary,
  SessionExpiredScreen,
} from './components/states';
import styles from './App.module.css';
import CreateBoxPanel from './components/CreateBoxPanel';
import createBoxStyles from './components/CreateBoxPanel.module.css';
import DemoModeBanner from './components/DemoModeBanner';
import PilotageView from './components/PilotageView';
import LoginPage from './components/LoginPage';
import PasswordResetPage from './components/PasswordResetPage';
import PageLoader from './components/PageLoader';
import PolypbaseIcon from './components/PolypbaseIcon';
import {
  PhoneBottomNavigation,
  SidebarNavigation,
} from './components/MainNavigation';
import ProfileView from './components/ProfileView';
import QrSearchModal from './components/QrSearchModal';
import TabletQrScannerModal from './components/TabletQrScannerModal';
import { useIsDesktopApp } from './hooks/useIsDesktopApp';
import { useIsPhoneLayout } from './hooks/useIsPhoneLayout';
import { useIsTabletLayout } from './hooks/useIsTabletLayout';
import { useProfilePhoto } from './hooks/useProfilePhoto';
import { useRecentBoxLimit } from './hooks/useRecentBoxLimit';
import type {
  BiologicalMeasurement,
  BoxActivatePayload,
  BoxCreationIntent,
  BoxCreationIntentResult,
  BoxCreationResolution,
  BoxDeactivatePayload,
  BoxDetail,
  BoxInitialLocationPayload,
  BoxInventoryBatchQualifyPayload,
  BoxInventoryBatchResult,
  BoxItem,
  BoxMovePayload,
  BoxMovementCorrectionPayload,
  BoxMovementInsertionPayload,
  BoxQualifyPayload,
  Dashboard,
  CurrentPolypState,
  ExportOptions,
  LineageGraph,
  LabelBoxItem,
  Organization,
  OverviewResponse,
  OverviewChartBatchResponse,
  OverviewPageResponse,
  PaginatedResponse,
  PlannedWeekday,
  SubculturePayload,
  SubcultureResult,
  ThermalZone,
  UserPreferencePatch,
  UserProfile,
  ZoneSalinityMeasurement,
} from './types';
import { resolveDeviceClass } from './hooks/useDeviceClass';
import {
  getDefaultBoxSearchFilter,
  getDefaultOverviewGrouping,
  getLinkOrganizationId,
  resolveStartupOrganizationId,
} from './utils/profilePreferences';
import type {
  LocationBlock,
  LocationBlockPayload,
  LocationBlockLocationsPayload,
  LocationBlockUpdatePayload,
  ManualSalinityPayload,
  ManualSalinityUpdatePayload,
  ManualTemperaturePayload,
  ThermalZoneDeletionEligibility,
  ThermalZonePayload,
  ThermalZoneUpdatePayload,
} from './types/admin';
import { getAccountMemberRoleLabel } from './utils/accountMembers';
import {
  userCanAccessAdministration,
  userCanCreateBoxes,
  userCanWriteLabData,
  userHasAdminRole,
} from './utils/profilePermissions';
import {
  IDLE_BOX_COLLECTION,
  getRecentBoxIds,
  mergeLoadedBoxes,
  needsFullBoxCollection,
  readBoxCollection,
  shouldLoadBoxCollection,
  upsertBoxes,
  type BoxCollectionState,
} from './utils/boxCollection';
import { type BoxSearchSnapshot, filterBoxes } from './utils/boxLookup';
import {
  isMeasurementEditWindowExpired,
  isMeasurementWeekConflict,
  type MeasurementPayloadValues as MeasurementPayload,
} from './utils/boxMeasurement';
import { getErrorMessage } from './utils/errors';
import { calendarDayNumber } from './utils/dateFormat';
import {
  getPasswordResetRoute,
  isPublicAuthPath,
  requiresSignInRecovery,
  shouldRedirectToLogin,
} from './utils/authRouting';
import { createInAppHistory } from './utils/inAppHistory';
import type { NavigationTab } from './utils/mainNavigation';
import {
  getLabelsViewLabels,
  getProfileLabels,
} from './utils/presentationLabels';
import type { QrLabelItem } from './utils/qrLabels';
import type { SpeciesCodeChangeApplied } from './utils/speciesCodeChange';
import type { BoxDetailsPayload } from './utils/boxDetailsEdit';
import { isBoxLocationChangedError } from './utils/boxErrors';
import type {
  InactiveStatusRepairApplyPayload,
  InactiveStatusRepairReceipt,
} from './utils/inactiveStatusRepair';
import {
  removalPath,
  type MovementRemovalPayload,
  type MovementRemovalReceipt,
} from './utils/movementRemoval';
import { isRouteRequestCurrent } from './utils/routeSafety';
import { isSharedPath, navigateShared } from './utils/boxSharing';

const AdminView = lazy(() => import('./components/AdminView'));
const ExportsView = lazy(() => import('./components/ExportsView'));
const LabelsView = lazy(() => import('./components/LabelsView'));
const OverviewView = lazy(() => import('./components/OverviewView'));
const SpeciesPage = lazy(() => import('./components/SpeciesPage'));
const ZoneDetailPage = lazy(() =>
  import('./components/ZonesView').then((module) => ({
    default: module.ZoneDetailPage,
  })),
);
const ZoneBoxesPage = lazy(() =>
  import('./components/ZonesView').then((module) => ({
    default: module.ZoneBoxesPage,
  })),
);
const ZoneMovementHistoryPage = lazy(
  () => import('./components/ZoneMovementHistory'),
);
const ZonesView = lazy(() =>
  import('./components/LocationsDirectory').then((module) => ({
    default: module.ZonesView,
  })),
);

// Vite provides its exact development proxy origin; production accepts only the app origin.
declare const __API_PROXY_ORIGIN__: string | null;

// The full box list is filtered client-side and loaded on demand; exhaust pages rather than assuming a total limit.
const BOX_LIST_LIMIT = 100;

type TabId = NavigationTab;

const SIDEBAR_COLLAPSED_STORAGE_KEY = 'polypbase.sidebarCollapsed';

function getStoredSidebarCollapsed(): boolean {
  try {
    return (
      window.localStorage.getItem(SIDEBAR_COLLAPSED_STORAGE_KEY) === 'true'
    );
  } catch {
    return false;
  }
}

function setStoredSidebarCollapsed(collapsed: boolean): void {
  try {
    window.localStorage.setItem(
      SIDEBAR_COLLAPSED_STORAGE_KEY,
      String(collapsed),
    );
  } catch {
    // Local storage unavailable
  }
}

class BoxDetailSupersededError extends Error {}

type MutationRefreshRecovery = (() => Promise<void>) & {
  isFresh?: () => boolean;
};

type ZoneOccupancy = Record<number, { active: number; total: number }>;
type RouteCollection =
  | { kind: 'labels'; boxes: LabelBoxItem[] }
  | { kind: 'occupancy'; counts: ZoneOccupancy }
  | { kind: 'locations'; zones: ThermalZone[]; blocks: LocationBlock[] }
  | { kind: 'error' };

type AppData = {
  boxes: BoxItem[];
  boxDetails: Record<number, BoxDetail>;
  zones: ThermalZone[];
  dashboard: Dashboard | null;
  overview: OverviewResponse | null;
  exportOptions: ExportOptions | null;
  profile: UserProfile | null;
};

const OVERVIEW_PATH =
  '/api/overview/active-boxes/?months=3&history=full&planning_only=1&projection=page';
const OVERVIEW_PLANNING_PATH = '/api/overview/active-boxes/?planning_only=1';
// One planning refresh per burst of weekday saves, after the last save settles.
const OVERVIEW_PLANNING_REFRESH_DELAY_MS = 250;
const OVERVIEW_PLANNING_SAVED_MS = 1500;
const OVERVIEW_CHART_BATCH_PATH =
  '/api/overview/active-boxes/?months=3&history=full&temperature_format=shared&projection=charts&chart_batch=1';

type ApplicationError = {
  message: string;
  requiresAuthentication: boolean;
};

type SearchDeparture = BoxSearchSnapshot & { surface: 'pilotage' | 'qr' };

type RouteState = {
  tab: TabId;
  boxCode: string | null;
  boxId: number | null;
  scanBoxId?: number;
  scanGlobalBoxId?: string;
  // Permanent Box Global ID (UUID), resolved in the active institution only.
  globalBoxId?: string;
  zoneId?: number | null;
  zoneBoxes?: boolean;
  zoneHistory?: boolean;
  zoneHistoryDirection?: 'arrival' | 'departure';
  adminSection?: AdminSectionKey;
  adminSpecies?: AdminSpeciesTarget | null;
  // Member-facing species page (/species/<id>), outside /administration.
  speciesId?: number | null;
};

const ADMIN_SECTION_PATHS: Record<AdminSectionKey, string> = {
  accounts: '/administration/team',
  inventory: '/administration/box-inventory',
  species: '/administration/species',
  environment: '/administration/laboratory',
  transfers: '/administration/transfers',
  history: '/administration/history',
  institution: '/administration/settings',
};

// Species detail pages: an institutional profile, or a historical reference
// used by the institution without a profile (read-only).
function parseAdminSpeciesPath(pathname: string): AdminSpeciesTarget | null {
  const match = pathname.match(
    /^\/administration\/species\/(?:(historical)\/)?(\d+)\/?$/,
  );
  if (!match) return null;
  const id = Number(match[2]);
  if (!Number.isSafeInteger(id) || id <= 0) return null;
  return { kind: match[1] ? 'historical' : 'profile', id };
}

type TFunction = Translator;

const labTabs: TabId[] = ['pilotage', 'overview', 'zones', 'labels', 'profile'];
const desktopTabs: TabId[] = [
  'pilotage',
  'overview',
  'zones',
  'exports',
  'labels',
  'admin',
  'profile',
];

export default function App() {
  const [demoMode, setDemoMode] = useState(false);
  useEffect(() => {
    const controller = new AbortController();
    void apiGet<{ demo_mode?: boolean }>('/api/auth/session/', {
      skipOrganizationContext: true,
      cache: 'no-store',
      signal: controller.signal,
    })
      .then((session) => {
        if (!controller.signal.aborted) setDemoMode(session.demo_mode === true);
      })
      .catch(() => undefined);
    return () => controller.abort();
  }, []);

  const [route, setRoute] = useState<RouteState>(() => getCurrentRoute());
  const [isLoginRoute, setIsLoginRoute] = useState(
    () => window.location.pathname === '/login',
  );
  // Reached from the link emailed by the "forgot password" flow, so it has to
  // render before any authentication check.
  const [passwordReset, setPasswordReset] = useState(() =>
    getPasswordResetRoute(window.location.pathname),
  );
  const [search, setSearch] = useState('');
  const [restoredSearch, setRestoredSearch] = useState<SearchDeparture>();
  const [recentBoxIds, setRecentBoxIds] = useState<number[]>([]);
  const [failedRecentBoxIds, setFailedRecentBoxIds] = useState<number[]>([]);
  const [qrLabelSelection, setQrLabelSelection] = useState<QrLabelItem[]>([]);
  const [routeCollection, setRouteCollection] = useState<{
    key: string;
    value: RouteCollection;
  } | null>(null);
  const [routeCollectionAttempt, setRouteCollectionAttempt] = useState(0);
  const [isPhoneQrOpen, setIsPhoneQrOpen] = useState(false);
  const [isCreateBoxOpen, setIsCreateBoxOpen] = useState(false);
  // New Box form opened from an Administration Strain context.
  const [adminBoxStrainId, setAdminBoxStrainId] = useState<number | null>(null);
  const [adminSpeciesBoxVersion, setAdminSpeciesBoxVersion] = useState(0);
  // New Box form opened from a member-facing species page Strain context.
  const [speciesBoxStrainId, setSpeciesBoxStrainId] = useState<number | null>(
    null,
  );
  // Record reference carried from Administration History to select the
  // measurement in its box sheet; consumed once, then cleared.
  const [measurementPrefill, setMeasurementPrefill] =
    useState<MeasurementCorrectionHandle | null>(null);
  const [activeOrganizationId, setActiveOrganizationId] = useState<
    number | null
  >(() => getStoredActiveOrganizationId());
  const [needsOrganizationChoice, setNeedsOrganizationChoice] = useState(false);
  const [isOrganizationMenuOpen, setIsOrganizationMenuOpen] = useState(false);
  const lastRecordedBoxIdRef = useRef<number | null>(null);
  const navigationGenerationRef = useRef(0);
  const inAppHistoryRef = useRef<ReturnType<
    typeof createInAppHistory<SearchDeparture>
  > | null>(null);
  const navigationOrganizationRef = useRef(activeOrganizationId);
  const organizationRequestGenerationRef = useRef(0);
  const openBoxRequestGenerationRef = useRef(0);
  const boxDetailRevisionsRef = useRef(new Map<string, number>());
  const zoneCollectionRevisionRef = useRef(0);
  const zoneCollectionReadRef = useRef(0);
  const zoneRevisionsRef = useRef(new Map<string, number>());
  const [data, setData] = useState<AppData>({
    boxes: [],
    boxDetails: {},
    zones: [],
    dashboard: null,
    overview: null,
    exportOptions: null,
    profile: null,
  });
  const [isLoading, setIsLoading] = useState(true);
  const [isBoxLoading, setIsBoxLoading] = useState(false);
  // data.boxes holds the boxes known so far. It is complete only while
  // boxCollection.status is 'ready'; routes that need every box wait for that.
  const [boxCollection, setBoxCollection] =
    useState<BoxCollectionState>(IDLE_BOX_COLLECTION);
  const boxCollectionRef = useRef<BoxCollectionState>(IDLE_BOX_COLLECTION);
  const boxCollectionRequestRef = useRef<{
    generation: number;
    controller: AbortController;
    promise: Promise<void>;
  } | null>(null);
  const boxCollectionRevisionRef = useRef(0);
  const requestedRecentBoxIdsRef = useRef(new Set<number>());
  // One scoped resolution of the current Box route: a Local ID code, or a
  // Global ID (code null) whose UUID URL is kept after resolution.
  const [resolvedBoxCode, setResolvedBoxCode] = useState<{
    organizationId: number | null;
    code: string | null;
    globalId?: string;
    boxId: number | null;
  } | null>(null);
  const [exportOptionsRequested, setExportOptionsRequested] = useState(false);
  const [error, setError] = useState<ApplicationError | null>(null);
  const [bootstrapRetryVersion, setBootstrapRetryVersion] = useState(0);
  const [routeRetryVersion, setRouteRetryVersion] = useState(0);
  const [refreshRecovery, setRefreshRecovery] =
    useState<MutationRefreshRecovery | null>(null);
  const [isRecoveringRefresh, setIsRecoveringRefresh] = useState(false);
  const [overviewPlanningWrites, setOverviewPlanningWritesState] =
    useState<OverviewPlanningWrites>({});
  const overviewPlanningWritesRef = useRef<OverviewPlanningWrites>({});
  const overviewPlanningRequestRef = useRef(new Map<number, number>());
  const overviewPlanningSequenceRef = useRef(0);
  const overviewPlanningNeedsRefreshRef = useRef(false);
  const overviewPlanningRefreshRef = useRef<ReturnType<
    typeof setTimeout
  > | null>(null);
  // Local day number of the Overview currently in memory. A tablet left open
  // across midnight must not keep showing the previous day's planning counters
  // and box statuses, so the loaded day decides when to refresh in the
  // background.
  const overviewLoadedDayRef = useRef<number | null>(null);
  const overviewRefreshRef = useRef(false);

  function setOverviewPlanningWrites(
    update: (current: OverviewPlanningWrites) => OverviewPlanningWrites,
  ) {
    const next = update(overviewPlanningWritesRef.current);
    overviewPlanningWritesRef.current = next;
    setOverviewPlanningWritesState(next);
  }

  // biome-ignore lint/correctness/useExhaustiveDependencies: Planning writes and their refresh are scoped to the organization; any other change must not discard them.
  useEffect(() => {
    setRefreshRecovery(null);
    setIsRecoveringRefresh(false);
    overviewPlanningRequestRef.current.clear();
    overviewPlanningNeedsRefreshRef.current = false;
    overviewPlanningWritesRef.current = {};
    setOverviewPlanningWritesState({});
    return () => {
      if (overviewPlanningRefreshRef.current != null) {
        clearTimeout(overviewPlanningRefreshRef.current);
        overviewPlanningRefreshRef.current = null;
      }
    };
  }, [activeOrganizationId]);

  const activeTab = route.tab;
  const isBoxRoute =
    route.boxCode != null || route.boxId != null || route.globalBoxId != null;
  const isSpeciesRoute = route.speciesId != null;
  const isZoneRoute = activeTab === 'zones' && route.zoneId != null;
  const profilePhoto = useProfilePhoto(data.profile?.id ?? null);
  const language = getLanguage(data.profile);
  const t = useMemo(() => createTranslator(language), [language]);
  const { confirmAction, confirmActionModal } = useConfirmAction();
  const settingsDraftPathRef = useRef<string | null>(null);
  const onSettingsDirtyChange = useCallback((dirty: boolean) => {
    settingsDraftPathRef.current = dirty ? getCurrentAppPath() : null;
  }, []);
  const confirmSettingsLeave = () =>
    confirmAction({
      title: t('institutionSettingsUnsavedTitle'),
      confirmLabel: t('institutionSettingsUnsavedLeave'),
      cancelLabel: t('cancel'),
      variant: 'warning',
    });
  const confirmSettingsLeaveRef = useRef(confirmSettingsLeave);
  confirmSettingsLeaveRef.current = confirmSettingsLeave;
  const isDesktopApp = useIsDesktopApp();
  const isPhoneLayout = useIsPhoneLayout();
  const isTabletLayout = useIsTabletLayout();
  const deviceClass = resolveDeviceClass({
    isDesktop: isDesktopApp,
    isTablet: isTabletLayout,
    isPhone: isPhoneLayout,
  });
  const defaultOverviewGrouping = getDefaultOverviewGrouping(data.profile);
  const defaultBoxSearchFilter = getDefaultBoxSearchFilter(
    data.profile,
    deviceClass,
  );
  const mobileRecentBoxLimit = useRecentBoxLimit();
  const recentBoxLimit = isPhoneLayout ? mobileRecentBoxLimit : 3;
  const [isSidebarCollapsed, setIsSidebarCollapsed] = useState(() =>
    getStoredSidebarCollapsed(),
  );
  const [isTabletScannerOpen, setIsTabletScannerOpen] = useState(false);

  function toggleSidebar() {
    setIsSidebarCollapsed((collapsed) => {
      const next = !collapsed;
      setStoredSidebarCollapsed(next);
      return next;
    });
  }

  const isEffectiveCollapsed = isDesktopApp && isSidebarCollapsed;
  const hasAdminRole = userHasAdminRole(data.profile, activeOrganizationId);
  const canUseAdmin = userCanAccessAdministration(
    data.profile,
    activeOrganizationId,
  );
  const isAdministrationPath =
    window.location.pathname.startsWith('/administration');
  const canCreateBox = userCanCreateBoxes(data.profile);

  useEffect(() => {
    document.documentElement.lang = language;
  }, [language]);

  useEffect(() => {
    if (activeTab !== 'pilotage' || isBoxRoute || isPhoneLayout)
      setIsCreateBoxOpen(false);
    if (activeTab !== 'admin' || isBoxRoute || !isDesktopApp)
      setAdminBoxStrainId(null);
  }, [activeTab, isBoxRoute, isPhoneLayout, isDesktopApp]);

  const navigationPolicyRef = useRef({ isDesktopApp, canUseAdmin });
  navigationPolicyRef.current = { isDesktopApp, canUseAdmin };

  // biome-ignore lint/correctness/useExhaustiveDependencies: The in-app history is a mount-time singleton; later renders reuse it without re-creating it.
  useLayoutEffect(() => {
    getInAppHistory();
  }, []);
  const isExportOptionsLoading =
    (activeTab === 'exports' || exportOptionsRequested) &&
    data.exportOptions === null;
  const isOverviewLoading = activeTab === 'overview' && data.overview === null;
  const zonePageKey = route.zoneHistory
    ? 'history'
    : route.zoneBoxes
      ? 'boxes'
      : 'detail';
  const routeSubject =
    route.boxCode ??
    route.boxId ??
    route.globalBoxId ??
    (route.speciesId != null ? `species-${route.speciesId}` : 'list');
  const workspacePageKey = `${activeOrganizationId ?? 'none'}-${activeTab}-${routeSubject}-${route.zoneId ?? 'list'}-${zonePageKey}-${route.adminSection ?? 'default'}-${routeRetryVersion}`;
  const brandOrganizationName = getBrandOrganizationName(data.profile, t);
  const selectableOrganizations = useMemo(
    () => getSelectableOrganizations(data.profile),
    [data.profile],
  );
  const canChooseAdminOrganization =
    needsOrganizationChoice &&
    selectableOrganizations.some(({ id }) =>
      userCanAccessAdministration(data.profile, id),
    );
  const activeOrganization = useMemo(
    () => getOrganizationById(data.profile, activeOrganizationId),
    [activeOrganizationId, data.profile],
  );
  const availableTabs = useMemo(() => {
    if (!isDesktopApp) return labTabs;
    return canUseAdmin
      ? desktopTabs
      : desktopTabs.filter((tab) => tab !== 'admin');
  }, [canUseAdmin, isDesktopApp]);

  const operationGeneration = organizationRequestGenerationRef.current;

  function invalidateBoxDetail(
    boxId: number,
    generation = organizationRequestGenerationRef.current,
  ) {
    const key = `${generation}:${boxId}`;
    // Allocate client boundary tokens within this organization lifetime, not server commit order.
    const sequenceKey = `${generation}:sequence`;
    const revision = (boxDetailRevisionsRef.current.get(sequenceKey) ?? 0) + 1;
    boxDetailRevisionsRef.current.set(sequenceKey, revision);
    boxDetailRevisionsRef.current.set(key, revision);
    invalidateInFlightGet(`/api/boxes/${boxId}/`, activeOrganizationId);
    setRefreshRecovery((current) =>
      current?.isFresh && !current.isFresh() ? null : current,
    );
    return revision;
  }

  function beginBoxMutation(affectsZones = false) {
    const generation = operationGeneration;
    // A scalar watermark also covers IDs learned from creation/subculture responses.
    const startedRevision =
      boxDetailRevisionsRef.current.get(`${generation}:sequence`) ?? 0;
    return (boxId: number) => {
      const key = `${generation}:${boxId}`;
      const safe =
        (boxDetailRevisionsRef.current.get(key) ?? 0) <= startedRevision;
      // Success invalidates reads even when response ordering cannot establish freshness.
      const revision = invalidateBoxDetail(boxId, generation);
      if (affectsZones) zoneCollectionRevisionRef.current += 1;
      const { setData, assertCurrent } = getOperationRequests(generation);
      const isCurrent = () =>
        generation === organizationRequestGenerationRef.current &&
        revision === boxDetailRevisionsRef.current.get(key);
      return {
        isCurrent,
        setData: (update: (current: AppData) => AppData) =>
          setData((current) =>
            safe && isCurrent() ? update(current) : current,
          ),
        reconcile: (afterRead?: () => Promise<unknown>) =>
          safe && !afterRead
            ? Promise.resolve()
            : refreshAfterMutation(
                async () => {
                  if (!safe && isCurrent()) {
                    try {
                      await refreshBoxAfterMeasurement(boxId);
                    } catch (requestError) {
                      if (
                        !(requestError instanceof BoxDetailSupersededError) &&
                        isCurrent()
                      )
                        throw requestError;
                    }
                  }
                  if (afterRead) await afterRead();
                },
                assertCurrent,
                afterRead
                  ? // Side-resource recovery remains needed even after this Box is superseded.
                    () =>
                      generation === organizationRequestGenerationRef.current
                  : isCurrent,
              ),
      };
    };
  }

  function getOperationRequests(
    generation = organizationRequestGenerationRef.current,
  ) {
    const detailReads = new Map<string, number>();
    const areDetailsCurrent = (reads = detailReads) =>
      [...reads].every(
        ([key, revision]) =>
          revision === (boxDetailRevisionsRef.current.get(key) ?? 0),
      );
    const assertCurrent = () => {
      if (generation !== organizationRequestGenerationRef.current) {
        throw new ApiResourceCancelledError();
      }
      if (!areDetailsCurrent()) throw new BoxDetailSupersededError();
    };
    async function run<T>(request: () => Promise<T>): Promise<T> {
      assertCurrent();
      try {
        const result = await request();
        assertCurrent();
        return result;
      } catch (requestError) {
        assertCurrent();
        throw requestError;
      }
    }
    return {
      apiGet: <T,>(path: string, fresh = false) => {
        const match = /^\/api\/boxes\/(\d+)\/$/.exec(path);
        if (match) {
          const key = `${generation}:${Number(match[1])}`;
          detailReads.set(key, boxDetailRevisionsRef.current.get(key) ?? 0);
        }
        // Zone snapshots must not join pages or histories captured before a boundary.
        return run(() =>
          apiGet<T>(
            path,
            fresh || path.startsWith('/api/thermal-zones/')
              ? { cache: 'no-store' }
              : {},
          ),
        );
      },
      apiPost: <T,>(path: string, payload: unknown) =>
        run(() => apiPost<T>(path, payload)),
      apiPatch: <T,>(path: string, payload: unknown) =>
        run(() => apiPatch<T>(path, payload)),
      apiPut: <T,>(path: string, payload: unknown) =>
        run(() => apiPut<T>(path, payload)),
      apiDelete: <T,>(path: string) => run(() => apiDelete<T>(path)),
      assertCurrent,
      isCurrent: () =>
        generation === organizationRequestGenerationRef.current &&
        areDetailsCurrent(),
      setData: (update: (current: AppData) => AppData) => {
        // React may apply this updater after another mutation has committed.
        const reads = new Map(detailReads);
        setData((current) =>
          generation === organizationRequestGenerationRef.current &&
          areDetailsCurrent(reads)
            ? update(current)
            : current,
        );
      },
    };
  }

  async function fetchAllPages<T extends { id: number }>(
    path: string,
    stopWhen?: (pageItems: T[]) => boolean,
    fresh = false,
  ): Promise<T[]> {
    const { apiGet } = getOperationRequests();
    const results: T[] = [];
    const seenIds = new Set<number>();
    const visited = new Set<string>();
    const collectionPath = new URL(path, window.location.origin).pathname;
    let next: string | null = path;
    while (next) {
      const url = new URL(next, window.location.origin);
      const requestPath = `${url.pathname}${url.search}`;
      const isTrustedOrigin =
        url.origin === window.location.origin ||
        (__API_PROXY_ORIGIN__ !== null && url.origin === __API_PROXY_ORIGIN__);
      if (
        !isTrustedOrigin ||
        !['http:', 'https:'].includes(url.protocol) ||
        url.username ||
        url.password ||
        url.hash ||
        !url.pathname.startsWith('/api/') ||
        url.pathname !== collectionPath ||
        visited.has(requestPath)
      ) {
        throw new Error('Invalid pagination link.');
      }
      // Normalize DRF proxy-origin links to same-origin requests and cycle keys.
      visited.add(requestPath);
      const page: PaginatedResponse<T> = await apiGet<PaginatedResponse<T>>(
        requestPath,
        fresh,
      );
      for (const item of page.results) {
        if (!Number.isSafeInteger(item.id))
          throw new Error('Invalid pagination item ID.');
        if (seenIds.has(item.id)) continue;
        seenIds.add(item.id);
        results.push(item);
      }
      next = stopWhen?.(page.results) ? null : page.next;
    }
    return results;
  }

  function publishZoneUpdate(zoneId: number) {
    // Client response boundaries, not server transaction commit ordering.
    zoneCollectionRevisionRef.current += 1;
    const key = String(zoneId);
    const revision = (zoneRevisionsRef.current.get(key) ?? 0) + 1;
    zoneRevisionsRef.current.set(key, revision);
    const { setData } = getOperationRequests(operationGeneration);
    return (update: (current: AppData) => AppData) =>
      setData((current) =>
        zoneRevisionsRef.current.get(key) === revision
          ? update(current)
          : current,
      );
  }

  function beginZoneMutation(zoneId: number) {
    const generation = operationGeneration;
    const key = String(zoneId);
    const startedRevision = zoneRevisionsRef.current.get(key) ?? 0;
    const capabilityKey = `capability:${zoneId}`;
    const startedCapability = zoneRevisionsRef.current.get(capabilityKey) ?? 0;
    const { assertCurrent } = getOperationRequests(operationGeneration);
    return () => {
      assertCurrent();
      // Overlapping full snapshots cannot establish server commit order, even for different fields.
      const safe =
        startedRevision === (zoneRevisionsRef.current.get(key) ?? 0) &&
        startedCapability ===
          (zoneRevisionsRef.current.get(capabilityKey) ?? 0);
      const publish = publishZoneUpdate(zoneId);
      const revision = zoneRevisionsRef.current.get(key);
      const isFresh = () =>
        generation === organizationRequestGenerationRef.current &&
        revision === zoneRevisionsRef.current.get(key);
      return {
        setData: (update: (current: AppData) => AppData) =>
          publish((current) => (safe ? update(current) : current)),
        reconcile: () =>
          safe
            ? Promise.resolve()
            : refreshAfterMutation(
                async () => {
                  const collectionRead = zoneCollectionReadRef.current;
                  const capability =
                    zoneRevisionsRef.current.get(capabilityKey) ?? 0;
                  const isReadCurrent = () =>
                    collectionRead === zoneCollectionReadRef.current &&
                    capability ===
                      (zoneRevisionsRef.current.get(capabilityKey) ?? 0);
                  // Detail GET uses the write serializer. Find this zone's complete summary instead.
                  const zones = await fetchAllPages<ThermalZone>(
                    '/api/thermal-zones/?limit=80',
                    (items) => items.some((zone) => zone.id === zoneId),
                  );
                  assertCurrent();
                  if (!isFresh() || !isReadCurrent()) return;
                  const zone = zones.find((item) => item.id === zoneId);
                  if (!zone) throw new Error('Zone summary not found.');
                  publish((current) =>
                    isReadCurrent()
                      ? {
                          ...current,
                          zones: upsertThermalZones(current.zones, [zone]),
                        }
                      : current,
                  );
                },
                assertCurrent,
                isFresh,
              ),
      };
    };
  }

  async function readZoneCollection(path = '/api/thermal-zones/?limit=80') {
    const generation = organizationRequestGenerationRef.current;
    const revision = ++zoneCollectionRevisionRef.current;
    zoneCollectionReadRef.current += 1;
    const { assertCurrent } = getOperationRequests(generation);
    const isCurrent = () =>
      generation === organizationRequestGenerationRef.current &&
      revision === zoneCollectionRevisionRef.current;
    try {
      const zones = await fetchAllPages<ThermalZone>(path);
      return { zones, isCurrent };
    } catch (requestError) {
      assertCurrent();
      if (isCurrent()) throw requestError;
      // Superseded collection work is a safe no-op, not a recovery failure.
      return { zones: [] as ThermalZone[], isCurrent };
    }
  }

  async function refreshZones(path = '/api/thermal-zones/?limit=80') {
    const { setData, assertCurrent } =
      getOperationRequests(operationGeneration);
    assertCurrent();
    const read = await readZoneCollection(path);
    setData((current) =>
      read.isCurrent() ? { ...current, zones: read.zones } : current,
    );
  }

  async function fetchScopedData(profile: UserProfile, organizationId: number) {
    setActiveOrganizationContext(organizationId);
    const scopedProfile = setProfileActiveOrganization(profile, organizationId);
    // The complete Box list is not part of the bootstrap: see requestBoxCollection.
    const [zoneRead, dashboard] = await Promise.all([
      readZoneCollection(),
      apiGet<Dashboard>('/api/dashboard/'),
    ]);

    return {
      boxes: [] as BoxItem[],
      boxDetails: {},
      zones: zoneRead.zones,
      zoneRead,
      dashboard,
      overview: null,
      exportOptions: null,
      profile: scopedProfile,
    };
  }

  function writeBoxCollection(next: BoxCollectionState) {
    boxCollectionRef.current = next;
    setBoxCollection(next);
  }

  // Box data belongs to one organization session: forget it on every replacement.
  function resetBoxCollection() {
    boxCollectionRequestRef.current?.controller.abort();
    boxCollectionRequestRef.current = null;
    boxCollectionRevisionRef.current += 1;
    requestedRecentBoxIdsRef.current = new Set();
    writeBoxCollection(IDLE_BOX_COLLECTION);
    setResolvedBoxCode(null);
  }

  /**
   * Load every box of the active organization, only when a route needs it.
   * Concurrent callers share one request; a loaded list is refreshed in the
   * background once it is old. A failure stays local to the routes that need
   * the list and never replaces the whole application with an error.
   */
  function requestBoxCollection(
    options: { retry?: boolean; force?: boolean } = {},
  ): Promise<void> {
    const generation = organizationRequestGenerationRef.current;
    const pending = boxCollectionRequestRef.current;
    if (!options.force && pending && pending.generation === generation)
      return pending.promise;

    const current = boxCollectionRef.current;
    const isRetry = options.retry === true && current.status === 'error';
    if (
      !options.force &&
      !isRetry &&
      !shouldLoadBoxCollection(current, Date.now())
    )
      return Promise.resolve();

    const baselineBoxes = data.boxes;
    const revision = ++boxCollectionRevisionRef.current;
    const { setData: publishCollectionData } = getOperationRequests(generation);
    if (options.force || current.status !== 'ready')
      writeBoxCollection({ status: 'loading', loadedAt: null });

    pending?.controller.abort();
    const controller = new AbortController();
    const isCurrent = () =>
      generation === organizationRequestGenerationRef.current &&
      boxCollectionRequestRef.current?.controller === controller;
    const request = readBoxCollection(
      (offset) =>
        apiGet<PaginatedResponse<BoxItem>>(
          `/api/boxes/?limit=${BOX_LIST_LIMIT}${offset ? `&offset=${offset}` : ''}`,
          { cache: 'no-store', signal: controller.signal },
        ),
      BOX_LIST_LIMIT,
      controller.signal,
      (page) => {
        const state = boxCollectionRef.current;
        if (isCurrent() && state.status === 'loading')
          writeBoxCollection({
            ...state,
            partialBoxes: upsertBoxes(state.partialBoxes ?? [], page),
          });
      },
    )
      .then((boxes) => {
        if (!isCurrent()) return;
        publishCollectionData((latest) =>
          revision === boxCollectionRevisionRef.current
            ? {
                ...latest,
                boxes: mergeLoadedBoxes(latest.boxes, boxes, baselineBoxes),
              }
            : latest,
        );
        writeBoxCollection({ status: 'ready', loadedAt: Date.now() });
      })
      .catch(async (requestError: unknown) => {
        controller.abort();
        if (!isCurrent()) return;
        if (
          requestError instanceof ApiError &&
          [401, 403].includes(requestError.status)
        ) {
          const applicationError = await getApplicationError(requestError);
          if (!isCurrent()) return;
          if (applicationError.requiresAuthentication) {
            organizationRequestGenerationRef.current += 1;
            resetBoxCollection();
            setData((latest) => ({ ...latest, boxes: [], boxDetails: {} }));
            setIsPhoneQrOpen(false);
            setError(applicationError);
            return;
          }
        }
        // A failed background refresh keeps the list that was already loaded.
        if (boxCollectionRef.current.status === 'loading')
          writeBoxCollection({ status: 'error', loadedAt: null });
      })
      .finally(() => {
        if (boxCollectionRequestRef.current?.promise === request)
          boxCollectionRequestRef.current = null;
      });
    boxCollectionRequestRef.current = {
      generation,
      controller,
      promise: request,
    };
    return request;
  }

  // Resolve one box through the organization-scoped search, without the full list.
  async function findBoxBySearch(
    code: string,
    matches: (box: BoxItem) => boolean,
  ): Promise<BoxItem | null> {
    const query = code.trim();
    if (!query) return null;
    const results = await fetchAllPages<BoxItem>(
      `/api/boxes/?limit=${BOX_LIST_LIMIT}&q=${encodeURIComponent(query)}`,
      (page) => page.some(matches),
    );
    return results.find(matches) ?? null;
  }

  async function findBoxIdByCode(code: string): Promise<number | null> {
    const needle = code.trim().toLowerCase();
    const box = await findBoxBySearch(
      code,
      (item) =>
        item.global_code.toLowerCase() === needle ||
        item.local_code.toLowerCase() === needle ||
        item.previous_global_code?.toLowerCase() === needle,
    );
    return box?.id ?? null;
  }

  function updateProfileMembershipResponsable(
    organizationId: number,
    isResponsable: boolean,
  ) {
    setData((current) =>
      current.profile
        ? {
            ...current,
            profile: {
              ...current.profile,
              memberships: current.profile.memberships.map((membership) =>
                membership.organization.id === organizationId
                  ? { ...membership, is_responsable: isResponsable }
                  : membership,
              ),
            },
          }
        : current,
    );
  }

  async function chooseOrganization(organizationId: number) {
    if (!data.profile) return;

    if (!needsOrganizationChoice && organizationId === activeOrganizationId) {
      setIsOrganizationMenuOpen(false);
      return;
    }
    if (settingsDraftPathRef.current && !(await confirmSettingsLeave())) return;

    const requestGeneration = ++organizationRequestGenerationRef.current;
    boxDetailRevisionsRef.current.clear();
    zoneRevisionsRef.current.clear();
    openBoxRequestGenerationRef.current += 1;
    resetBoxCollection();
    setIsBoxLoading(false);
    setIsOrganizationMenuOpen(false);
    setNeedsOrganizationChoice(false);
    setIsCreateBoxOpen(false);
    setAdminBoxStrainId(null);
    const organizationPath =
      isBoxRoute || isZoneRoute
        ? activeTab === 'zones'
          ? '/zones'
          : '/'
        : getCurrentAppPath();
    resetNavigation(organizationPath, organizationId);
    setActiveOrganizationId(organizationId);
    setIsLoading(true);
    setError(null);
    setRecentBoxIds([]);
    setQrLabelSelection([]);
    setMeasurementPrefill(null);
    setExportOptionsRequested(false);
    setData({
      boxes: [],
      boxDetails: {},
      zones: [],
      dashboard: null,
      overview: null,
      exportOptions: null,
      profile: setProfileActiveOrganization(data.profile, organizationId),
    });

    if (isBoxRoute || isZoneRoute) {
      setRoute(getCurrentRoute());
    }

    try {
      const { zoneRead, ...nextData } = await fetchScopedData(
        data.profile,
        organizationId,
      );
      if (requestGeneration !== organizationRequestGenerationRef.current)
        return;
      // This switch reset `overview` to null when it started, and only the
      // overview effect can set it again, gated by this same request
      // generation. So any non-null value here belongs to the organization
      // just selected: keep it instead of restoring the fresh-read template's
      // null, which would discard a concurrent load and strand the loader.
      setData((current) =>
        requestGeneration === organizationRequestGenerationRef.current
          ? {
              ...nextData,
              overview: current.overview,
              zones: zoneRead.isCurrent() ? nextData.zones : current.zones,
            }
          : current,
      );
      setRecentBoxIds(getRecentBoxIds(nextData.dashboard));
    } catch (requestError) {
      if (requestGeneration !== organizationRequestGenerationRef.current)
        return;
      const applicationError = await getApplicationError(requestError);
      if (requestGeneration === organizationRequestGenerationRef.current)
        setError(applicationError);
    } finally {
      if (requestGeneration === organizationRequestGenerationRef.current)
        setIsLoading(false);
    }
  }

  // biome-ignore lint/correctness/useExhaustiveDependencies: The popstate handler reads refs and stable setters only, so it is registered once on mount.
  useEffect(() => {
    function syncRoute() {
      const path = getCurrentAppPath();
      if (isPublicAuthPath(window.location.pathname)) {
        resetNavigation(path, null);
      } else {
        const departure = getInAppHistory().sync({
          path,
          organization: navigationOrganizationRef.current,
        });
        setRestoredSearch(departure);
        setSearch(departure?.surface === 'pilotage' ? departure.query : '');
        setIsPhoneQrOpen(departure?.surface === 'qr');
        navigationGenerationRef.current += 1;
      }
      setIsTabletScannerOpen(false);
      setError(null);
      setRoute(getCurrentRoute());
      setIsLoginRoute(window.location.pathname === '/login');
      setPasswordReset(getPasswordResetRoute(window.location.pathname));
    }

    let leavePending = false;
    async function handlePopState() {
      if (leavePending) return;
      const draftPath = settingsDraftPathRef.current;
      if (draftPath && draftPath !== getCurrentAppPath()) {
        leavePending = true;
        const leave = await confirmSettingsLeaveRef.current();
        leavePending = false;
        if (!leave && settingsDraftPathRef.current === draftPath) {
          const path = getCurrentAppPath();
          if (path === draftPath) return;
          const organization = navigationOrganizationRef.current;
          getInAppHistory().restoreCurrentEntry(
            { path, organization },
            draftPath,
          );
          return;
        }
      }
      syncRoute();
    }

    window.addEventListener('popstate', handlePopState);
    return () => window.removeEventListener('popstate', handlePopState);
  }, []);

  useEffect(() => {
    if (!isTabletLayout) setIsTabletScannerOpen(false);
  }, [isTabletLayout]);

  // biome-ignore lint/correctness/useExhaustiveDependencies: Organization switches close transient scanner overlays; other state changes must leave them alone.
  useEffect(() => {
    setIsPhoneQrOpen(false);
    setIsTabletScannerOpen(false);
  }, [activeOrganizationId]);

  // biome-ignore lint/correctness/useExhaustiveDependencies: The loader reads the auth path from the URL and guards organization switches with the request-generation ref.
  useEffect(() => {
    if (isPublicAuthPath(window.location.pathname)) {
      setError(null);
      setIsLoading(false);
      return;
    }

    let isActive = true;
    const requestGeneration = ++organizationRequestGenerationRef.current;
    boxDetailRevisionsRef.current.clear();
    zoneRevisionsRef.current.clear();
    const isCurrentRequest = () =>
      isActive &&
      requestGeneration === organizationRequestGenerationRef.current;

    async function loadData() {
      let profileLoaded = false;

      try {
        setIsLoading(true);
        setError(null);
        resetBoxCollection();

        const profile = await apiGet<UserProfile>('/api/profile/', {
          skipOrganizationContext: true,
        });
        profileLoaded = true;

        if (!isCurrentRequest()) return;

        setStoredInterfaceLanguage(profile.interface_language);

        const organizations = getSelectableOrganizations(profile);
        const preferredOrganizationId =
          activeOrganizationId ?? getStoredActiveOrganizationId();
        const resolvedOrganizationId = resolveActiveOrganizationId(
          profile,
          preferredOrganizationId,
        );

        if (organizations.length > 1 && resolvedOrganizationId == null) {
          setActiveOrganizationContext(null);
          setActiveOrganizationId(null);
          updateNavigationOrganization(null);
          setNeedsOrganizationChoice(true);
          setData({
            boxes: [],
            boxDetails: {},
            zones: [],
            dashboard: null,
            overview: null,
            exportOptions: null,
            profile,
          });
          setRecentBoxIds([]);
          return;
        }

        if (resolvedOrganizationId == null) {
          setActiveOrganizationId(null);
          updateNavigationOrganization(null);
          setData({
            boxes: [],
            boxDetails: {},
            zones: [],
            dashboard: null,
            overview: null,
            exportOptions: null,
            profile,
          });
          setRecentBoxIds([]);
          setNeedsOrganizationChoice(false);
          return;
        }

        setActiveOrganizationId(resolvedOrganizationId);
        updateNavigationOrganization(resolvedOrganizationId);
        setNeedsOrganizationChoice(false);
        // Publish the scoped profile before slower workspace reads so the
        // first desktop menu already reflects the institution's permissions.
        setData((current) => ({
          ...current,
          profile: setProfileActiveOrganization(
            profile,
            resolvedOrganizationId,
          ),
        }));

        const { zoneRead, ...nextData } = await fetchScopedData(
          profile,
          resolvedOrganizationId,
        );
        if (!isCurrentRequest()) return;

        // `overview` starts null on a first load (initial state or logout), and
        // only the overview effect sets it, gated by this same request
        // generation. So any non-null value belongs to the organization just
        // resolved: keep it rather than restoring the template's null, which
        // would discard the concurrent load and strand the loader.
        setData((current) =>
          isCurrentRequest()
            ? {
                ...nextData,
                overview: current.overview,
                zones: zoneRead.isCurrent() ? nextData.zones : current.zones,
              }
            : current,
        );
        setRecentBoxIds(getRecentBoxIds(nextData.dashboard));
      } catch (requestError) {
        if (!isCurrentRequest()) return;

        const status =
          requestError instanceof ApiError ? requestError.status : null;
        if (shouldRedirectToLogin(profileLoaded, status)) {
          const requestedPath = `${window.location.pathname}${window.location.search}`;
          const loginPath = `/login?next=${encodeURIComponent(requestedPath)}`;
          resetNavigation(loginPath, null);
          setIsLoginRoute(true);
          setError(null);
          return;
        }

        const applicationError = await getApplicationError(requestError);
        if (!isCurrentRequest()) return;
        setError(applicationError);
      } finally {
        if (isCurrentRequest()) {
          setIsLoading(false);
        }
      }
    }

    loadData();

    return () => {
      isActive = false;
    };
  }, [isLoginRoute, passwordReset, bootstrapRetryVersion]);

  const isScanReady =
    !isLoginRoute &&
    !passwordReset &&
    !isLoading &&
    !needsOrganizationChoice &&
    activeOrganizationId != null &&
    data.profile != null &&
    error == null;

  // biome-ignore lint/correctness/useExhaustiveDependencies: A scan handoff runs once per scanned box; stale results are discarded via the generation refs inside.
  useEffect(() => {
    if (!isScanReady || (route.scanBoxId == null && !route.scanGlobalBoxId))
      return;
    const scanGlobalBoxId = route.scanGlobalBoxId;
    const scanTarget = scanGlobalBoxId
      ? `global/${scanGlobalBoxId}`
      : route.scanBoxId;

    let isActive = true;
    const organizationGeneration = organizationRequestGenerationRef.current;
    const requestGeneration = ++openBoxRequestGenerationRef.current;
    const navigationGeneration = navigationGenerationRef.current;
    const isCurrentRequest = () =>
      isActive &&
      organizationGeneration === organizationRequestGenerationRef.current &&
      isRouteRequestCurrent(
        requestGeneration,
        openBoxRequestGenerationRef.current,
        navigationGeneration,
        navigationGenerationRef.current,
      );

    async function handoffScan() {
      setIsBoxLoading(true);
      try {
        const result = await apiPost<{ id: number; global_code: string }>(
          `/api/boxes/${scanTarget}/scan/`,
          {},
        );
        if (!isCurrentRequest()) return;
        if (scanGlobalBoxId) {
          setResolvedBoxCode({
            organizationId: activeOrganizationId,
            code: null,
            globalId: scanGlobalBoxId,
            boxId: result.id,
          });
          replaceRoute(
            {
              tab: 'pilotage',
              boxCode: null,
              boxId: null,
              globalBoxId: scanGlobalBoxId,
            },
            `/boxes/global/${scanGlobalBoxId}`,
          );
        } else {
          replaceRoute(
            { tab: 'pilotage', boxCode: result.global_code, boxId: result.id },
            `/boxes/${encodeURIComponent(result.global_code)}`,
          );
        }
      } catch (requestError) {
        if (!isCurrentRequest()) return;
        const applicationError = await getApplicationError(requestError);
        if (!isCurrentRequest()) return;
        setError(applicationError);
      } finally {
        if (
          organizationGeneration === organizationRequestGenerationRef.current &&
          requestGeneration === openBoxRequestGenerationRef.current
        )
          setIsBoxLoading(false);
      }
    }

    void handoffScan();
    return () => {
      isActive = false;
    };
  }, [
    activeOrganizationId,
    isScanReady,
    route.scanBoxId,
    route.scanGlobalBoxId,
  ]);

  // biome-ignore lint/correctness/useExhaustiveDependencies: The overview loader is bound to the organization lifetime and operation generation; the box id is an argument.
  const loadOverviewHistory = useCallback(
    async (boxId: number) => {
      const { apiGet, assertCurrent } =
        getOperationRequests(operationGeneration);
      const detail = await apiGet<BoxDetail>(`/api/boxes/${boxId}/`);
      assertCurrent();
      return detail;
    },
    [activeOrganizationId, operationGeneration],
  );

  const loadOverviewChartBatch = useCallback(
    async (
      boxIds: number[],
      signal: AbortSignal,
      knownZoneIds: number[],
      referenceDate: string,
    ) => {
      const query = new URLSearchParams({
        box_ids: boxIds.join(','),
        known_zone_ids: knownZoneIds.join(','),
        reference_date: referenceDate,
      });
      const isCurrent = () =>
        !signal.aborted &&
        operationGeneration === organizationRequestGenerationRef.current;
      try {
        const response = await apiGet<OverviewChartBatchResponse>(
          `${OVERVIEW_CHART_BATCH_PATH}&${query}`,
          { signal },
        );
        if (!isCurrent()) throw new Error('Overview request was superseded.');
        return response;
      } catch (requestError) {
        if (
          isCurrent() &&
          requestError instanceof ApiError &&
          requestError.status === 400 &&
          requestError.data != null &&
          typeof requestError.data === 'object' &&
          'reference_date' in requestError.data
        ) {
          const planning = await apiGet<OverviewPageResponse>(OVERVIEW_PATH, {
            cache: 'no-store',
            signal,
          });
          if (planning.history_end_date !== referenceDate) {
            setData((current) =>
              isCurrent() &&
              current.overview?.history_end_date === referenceDate
                ? { ...current, overview: decodeOverviewPageResponse(planning) }
                : current,
            );
          }
        }
        throw requestError;
      }
    },
    [operationGeneration],
  );

  // The Overview counters and box statuses depend on the server's current day.
  // Load it once, then keep it fresh in the background whenever the local day
  // changed since it was loaded: on return to the tab, when the app becomes
  // visible again, and at local midnight while the page stays open. The
  // full-page loader is reserved for the first load.
  useEffect(() => {
    if (
      isLoginRoute ||
      needsOrganizationChoice ||
      activeOrganizationId == null ||
      activeTab !== 'overview'
    )
      return;

    let isActive = true;
    const requestGeneration = organizationRequestGenerationRef.current;
    const isCurrentRequest = () =>
      isActive &&
      requestGeneration === organizationRequestGenerationRef.current;

    async function loadOverview({ background }: { background: boolean }) {
      try {
        const overview = await apiGet<OverviewPageResponse>(OVERVIEW_PATH);
        if (!isCurrentRequest()) return;
        overviewLoadedDayRef.current = calendarDayNumber(new Date());
        setData((current) => ({
          ...current,
          overview: decodeOverviewPageResponse(overview),
        }));
      } catch (requestError) {
        // A failed background refresh keeps the current content on screen.
        if (!isCurrentRequest() || background) return;
        const applicationError = await getApplicationError(requestError);
        if (!isCurrentRequest()) return;
        setError(applicationError);
      }
    }

    if (data.overview === null) {
      void loadOverview({ background: false });
      return () => {
        isActive = false;
      };
    }

    const refreshIfDayChanged = () => {
      if (overviewRefreshRef.current) return;
      if (overviewLoadedDayRef.current === calendarDayNumber(new Date()))
        return;
      overviewRefreshRef.current = true;
      void loadOverview({ background: true }).finally(() => {
        overviewRefreshRef.current = false;
      });
    };

    // Returning to the Overview is a trigger, like a tablet waking up.
    refreshIfDayChanged();

    const handleVisibility = () => {
      if (document.visibilityState === 'visible') refreshIfDayChanged();
    };
    document.addEventListener('visibilitychange', handleVisibility);
    window.addEventListener('focus', refreshIfDayChanged);

    // Wake up just after each local midnight so a page left open still rolls
    // over to the new day.
    let midnightTimer: number;
    const scheduleMidnight = () => {
      const now = new Date();
      const nextMidnight = new Date(
        now.getFullYear(),
        now.getMonth(),
        now.getDate() + 1,
      );
      midnightTimer = window.setTimeout(
        () => {
          refreshIfDayChanged();
          scheduleMidnight();
        },
        nextMidnight.getTime() - now.getTime() + 1000,
      );
    };
    scheduleMidnight();

    return () => {
      isActive = false;
      document.removeEventListener('visibilitychange', handleVisibility);
      window.removeEventListener('focus', refreshIfDayChanged);
      window.clearTimeout(midnightTimer);
    };
  }, [
    activeOrganizationId,
    activeTab,
    data.overview,
    isLoginRoute,
    needsOrganizationChoice,
  ]);

  const routeCollectionKind =
    activeTab === 'labels'
      ? 'labels'
      : activeTab === 'zones' && !route.zoneBoxes && !route.zoneHistory
        ? route.zoneId == null
          ? 'locations'
          : 'occupancy'
        : null;
  const routeCollectionKey =
    !isLoginRoute &&
    !isLoading &&
    !needsOrganizationChoice &&
    activeOrganizationId != null &&
    data.profile &&
    routeCollectionKind
      ? `${operationGeneration}:${activeOrganizationId}:${routeCollectionKind}:${routeCollectionKind === 'labels' ? language : ''}`
      : null;
  const currentRouteCollection =
    routeCollection?.key === routeCollectionKey ? routeCollection.value : null;

  // biome-ignore lint/correctness/useExhaustiveDependencies: The key encodes collection scope; attempts and known-box revisions trigger a background refresh without invalidating the visible collection.
  useEffect(() => {
    if (!routeCollectionKey) return;
    let current = true;
    const generation = organizationRequestGenerationRef.current;
    const publish = (value: RouteCollection) => {
      if (current && generation === organizationRequestGenerationRef.current)
        setRouteCollection({ key: routeCollectionKey, value });
    };
    if (routeCollectionKind === 'labels') {
      void fetchAllPages<LabelBoxItem>(
        `/api/boxes/?view=labels&limit=${BOX_LIST_LIMIT}`,
        undefined,
        true,
      ).then(
        (boxes) => publish({ kind: 'labels', boxes }),
        () => publish({ kind: 'error' }),
      );
    } else if (routeCollectionKind === 'locations') {
      void Promise.all([
        fetchAllPages<ThermalZone>(
          '/api/thermal-zones/?limit=80&include_thermal_monitoring=1&include_box_codes=1',
          undefined,
          true,
        ),
        fetchAllPages<LocationBlock>('/api/location-blocks/', undefined, true),
      ]).then(
        ([zones, blocks]) => publish({ kind: 'locations', zones, blocks }),
        () => publish({ kind: 'error' }),
      );
    } else {
      void getOperationRequests(generation)
        .apiGet<ZoneOccupancy>('/api/boxes/?view=occupancy', true)
        .then(
          (counts) => publish({ kind: 'occupancy', counts }),
          () => publish({ kind: 'error' }),
        );
    }
    return () => {
      current = false;
    };
  }, [routeCollectionAttempt, routeCollectionKey, data.boxes]);

  const isBoxCollectionReady = boxCollection.status === 'ready';
  const needsBoxCollection =
    (isPhoneLayout && isPhoneQrOpen) ||
    needsFullBoxCollection({
      activeTab,
      isBoxRoute,
      isSpeciesRoute,
      zoneBoxes: route.zoneBoxes,
      adminSection: route.adminSection,
      isAdminSpeciesDetail: route.adminSpecies != null,
      isAdminAvailable: canUseAdmin && isDesktopApp,
    });

  // biome-ignore lint/correctness/useExhaustiveDependencies: The collection request is gated on readiness flags; requestBoxCollection deduplicates in-flight reads itself.
  useEffect(() => {
    if (error?.requiresAuthentication) {
      if (boxCollectionRef.current.status !== 'idle') resetBoxCollection();
      return;
    }
    if (!needsBoxCollection) {
      // Leaving the routes that need the list lets the next visit try again.
      if (boxCollectionRef.current.status === 'error')
        writeBoxCollection(IDLE_BOX_COLLECTION);
      return;
    }
    if (
      isLoginRoute ||
      isLoading ||
      needsOrganizationChoice ||
      activeOrganizationId == null ||
      !data.profile
    )
      return;
    void requestBoxCollection();
  }, [
    activeOrganizationId,
    boxCollection.loadedAt,
    boxCollection.status,
    data.profile,
    error?.requiresAuthentication,
    isLoading,
    isLoginRoute,
    needsBoxCollection,
    needsOrganizationChoice,
  ]);

  // Only typed search can use incremental rows; counts still require data.boxes.
  const searchableBoxes = useMemo(
    () =>
      boxCollection.partialBoxes
        ? upsertBoxes(boxCollection.partialBoxes, data.boxes)
        : data.boxes,
    [data.boxes, boxCollection.partialBoxes],
  );
  const filteredBoxes = useMemo(
    () => (search.trim() ? filterBoxes(searchableBoxes, search) : []),
    [searchableBoxes, search],
  );

  const isBoxCodeResolved =
    resolvedBoxCode != null &&
    resolvedBoxCode.organizationId === activeOrganizationId &&
    resolvedBoxCode.code != null &&
    resolvedBoxCode.code === route.boxCode;

  // Direct Local ID URLs must revalidate every claim on the server, even if
  // the collection already contains a Box with that current code.
  const selectedBoxId = useMemo(() => {
    if (route.boxId != null) return route.boxId;
    if (route.globalBoxId != null) {
      return resolvedBoxCode?.organizationId === activeOrganizationId &&
        resolvedBoxCode.globalId === route.globalBoxId
        ? resolvedBoxCode.boxId
        : null;
    }
    if (route.boxCode) {
      return isBoxCodeResolved ? (resolvedBoxCode?.boxId ?? null) : null;
    }
    return null;
  }, [
    activeOrganizationId,
    isBoxCodeResolved,
    resolvedBoxCode,
    route.boxCode,
    route.boxId,
    route.globalBoxId,
  ]);

  const selectedBox = useMemo(() => {
    if (selectedBoxId == null) return null;
    return data.boxes.find((box) => box.id === selectedBoxId) ?? null;
  }, [data.boxes, selectedBoxId]);
  const isBoxCodePending =
    isBoxRoute &&
    route.boxCode != null &&
    route.boxId == null &&
    selectedBoxId == null &&
    !isBoxCodeResolved;

  // biome-ignore lint/correctness/useExhaustiveDependencies: A code resolution runs once per entered code; stale resolutions are discarded via the generation refs inside.
  useEffect(() => {
    if (!isBoxCodePending || route.boxCode == null) return;
    if (
      isLoginRoute ||
      isLoading ||
      needsOrganizationChoice ||
      activeOrganizationId == null
    )
      return;

    const code = route.boxCode;
    const organizationId = activeOrganizationId;
    let isActive = true;
    const requestGeneration = organizationRequestGenerationRef.current;
    const navigationGeneration = navigationGenerationRef.current;
    const isCurrentRequest = () =>
      isActive &&
      requestGeneration === organizationRequestGenerationRef.current &&
      navigationGeneration === navigationGenerationRef.current;

    async function resolveBoxCode() {
      try {
        const box = await apiGet<BoxDetail>(
          `/api/boxes/by-code/${encodeURIComponent(code)}/`,
        ).catch((requestError: unknown) => {
          // Older numeric page links still work, without taking precedence over a Local ID.
          if (
            isCurrentRequest() &&
            requestError instanceof ApiError &&
            requestError.status === 404 &&
            /^\d+$/.test(code) &&
            Number.isSafeInteger(Number(code)) &&
            Number(code) > 0
          ) {
            return apiGet<BoxDetail>(`/api/boxes/${code}/`);
          }
          throw requestError;
        });
        if (!isCurrentRequest()) return;
        setData((current) => mergeBoxDetail(current, box));
        setResolvedBoxCode({ organizationId, code, boxId: box.id });
        if (box.global_code !== code) {
          replaceRoute(
            { tab: 'pilotage', boxCode: box.global_code, boxId: box.id },
            `/boxes/${encodeURIComponent(box.global_code)}`,
          );
        }
      } catch (requestError) {
        if (!isCurrentRequest()) return;
        if (requestError instanceof ApiError && requestError.status === 404) {
          setResolvedBoxCode({ organizationId, code, boxId: null });
          return;
        }
        const applicationError = await getApplicationError(requestError);
        if (!isCurrentRequest()) return;
        setError(applicationError);
      }
    }

    void resolveBoxCode();
    return () => {
      isActive = false;
    };
  }, [
    activeOrganizationId,
    isBoxCodePending,
    isLoading,
    isLoginRoute,
    needsOrganizationChoice,
    route.boxCode,
  ]);

  const isGlobalBoxResolved =
    resolvedBoxCode != null &&
    resolvedBoxCode.organizationId === activeOrganizationId &&
    resolvedBoxCode.globalId === route.globalBoxId;
  const isGlobalBoxPending = route.globalBoxId != null && !isGlobalBoxResolved;

  // A Global ID resolves only within the active institution. The UUID URL is
  // kept: refresh and history reopen the same physical Box, never a Local ID.
  useEffect(() => {
    if (!isGlobalBoxPending || route.globalBoxId == null) return;
    if (
      isLoginRoute ||
      isLoading ||
      needsOrganizationChoice ||
      activeOrganizationId == null
    )
      return;

    const globalId = route.globalBoxId;
    const organizationId = activeOrganizationId;
    let isActive = true;
    const requestGeneration = organizationRequestGenerationRef.current;
    const navigationGeneration = navigationGenerationRef.current;
    const isCurrentRequest = () =>
      isActive &&
      requestGeneration === organizationRequestGenerationRef.current &&
      navigationGeneration === navigationGenerationRef.current;

    async function resolveGlobalBoxId() {
      try {
        const result = await apiGet<{
          id: number;
          global_id: string;
          global_code: string;
        }>(`/api/boxes/global/${encodeURIComponent(globalId)}/`);
        if (!isCurrentRequest()) return;
        setResolvedBoxCode({
          organizationId,
          code: null,
          globalId,
          boxId: result.id,
        });
      } catch (requestError) {
        if (!isCurrentRequest()) return;
        // Unknown, uninitialized and foreign identities share one not-found state.
        if (requestError instanceof ApiError && requestError.status === 404) {
          setResolvedBoxCode({
            organizationId,
            code: null,
            globalId,
            boxId: null,
          });
          return;
        }
        const applicationError = await getApplicationError(requestError);
        if (!isCurrentRequest()) return;
        setError(applicationError);
      }
    }

    void resolveGlobalBoxId();
    return () => {
      isActive = false;
    };
  }, [
    activeOrganizationId,
    isGlobalBoxPending,
    isLoading,
    isLoginRoute,
    needsOrganizationChoice,
    route.globalBoxId,
  ]);
  const selectedZone = useMemo(() => {
    if (route.zoneId == null) return null;
    return data.zones.find((zone) => zone.id === route.zoneId) ?? null;
  }, [data.zones, route.zoneId]);

  const selectedBoxDetail =
    selectedBoxId != null ? (data.boxDetails[selectedBoxId] ?? null) : null;
  // The detail request starts after the first render of a box reached by id or code.
  const isBoxDetailPending =
    selectedBoxId != null && !selectedBoxDetail && !selectedBox;

  const selectedGlobalId = selectedBoxDetail?.global_id;
  // biome-ignore lint/correctness/useExhaustiveDependencies: Promote the current page in place once its scoped detail is available.
  useEffect(() => {
    if (!selectedGlobalId || selectedBoxId == null || route.globalBoxId != null)
      return;
    setResolvedBoxCode({
      organizationId: activeOrganizationId,
      code: null,
      globalId: selectedGlobalId,
      boxId: selectedBoxId,
    });
    replaceRoute(
      {
        tab: 'pilotage',
        boxCode: null,
        boxId: null,
        globalBoxId: selectedGlobalId,
      },
      `/boxes/global/${selectedGlobalId}`,
    );
  }, [
    activeOrganizationId,
    route.globalBoxId,
    selectedBoxId,
    selectedGlobalId,
  ]);

  // biome-ignore lint/correctness/useExhaustiveDependencies: The detail load keys on the selected box; the presence flag avoids refetching an already loaded detail.
  useEffect(() => {
    let isActive = true;
    const requestGeneration = organizationRequestGenerationRef.current;
    const isCurrentRequest = () =>
      isActive &&
      requestGeneration === organizationRequestGenerationRef.current;

    async function loadBoxDetail(boxId: number) {
      const {
        apiGet,
        setData,
        isCurrent: isDetailCurrent,
      } = getOperationRequests(requestGeneration);
      try {
        setIsBoxLoading(true);
        const detail = await apiGet<BoxDetail>(`/api/boxes/${boxId}/`);
        if (!isCurrentRequest()) return;
        setData((current) => mergeBoxDetail(current, detail));
      } catch (requestError) {
        if (!isCurrentRequest() || !isDetailCurrent()) return;
        const applicationError = await getApplicationError(requestError);
        if (!isCurrentRequest() || !isDetailCurrent()) return;
        setError(applicationError);
      } finally {
        if (isCurrentRequest()) setIsBoxLoading(false);
      }
    }

    if (selectedBoxId != null && !selectedBoxDetail) {
      loadBoxDetail(selectedBoxId);
    }

    return () => {
      isActive = false;
    };
  }, [activeOrganizationId, selectedBoxId, Boolean(selectedBoxDetail)]);

  useEffect(() => {
    if (selectedBoxId == null) {
      lastRecordedBoxIdRef.current = null;
      return;
    }

    setRecentBoxIds((currentIds) =>
      [
        selectedBoxId,
        ...currentIds.filter((currentId) => currentId !== selectedBoxId),
      ].slice(0, 6),
    );

    if (lastRecordedBoxIdRef.current === selectedBoxId) return;
    lastRecordedBoxIdRef.current = selectedBoxId;

    // Access tracking must never prevent someone from opening a box.
    const generation = organizationRequestGenerationRef.current;
    void apiPost<void>(`/api/boxes/${selectedBoxId}/access/`, {}).catch(() => {
      if (
        generation === organizationRequestGenerationRef.current &&
        lastRecordedBoxIdRef.current === selectedBoxId
      ) {
        lastRecordedBoxIdRef.current = null;
      }
    });
  }, [selectedBoxId]);

  const recentBoxes = useMemo(() => {
    return recentBoxIds
      .map((boxId) => data.boxes.find((box) => box.id === boxId))
      .filter((box): box is BoxItem => Boolean(box))
      .slice(0, recentBoxLimit);
  }, [data.boxes, recentBoxIds, recentBoxLimit]);

  // biome-ignore lint/correctness/useExhaustiveDependencies: Reset failed recent box IDs when the active organization or recent list changes.
  useEffect(() => {
    setFailedRecentBoxIds([]);
  }, [activeOrganizationId, recentBoxIds]);

  const pendingRecentBoxCount = useMemo(() => {
    const failed = new Set(failedRecentBoxIds);
    return [...new Set(recentBoxIds.slice(0, recentBoxLimit))].filter(
      (boxId) =>
        !failed.has(boxId) && !data.boxes.some((box) => box.id === boxId),
    ).length;
  }, [data.boxes, failedRecentBoxIds, recentBoxIds, recentBoxLimit]);

  // Recent boxes come from the dashboard's recent accesses. Only the few that
  // are displayed are fetched, one by one, instead of downloading every box.
  // biome-ignore lint/correctness/useExhaustiveDependencies: Recent-box details load once per recent list; already requested ids are tracked in a ref, so re-runs are no-ops.
  useEffect(() => {
    if (
      activeTab !== 'pilotage' ||
      isBoxRoute ||
      isLoading ||
      needsOrganizationChoice
    )
      return;
    if (activeOrganizationId == null || !data.profile) return;

    const requestedIds = requestedRecentBoxIdsRef.current;
    const missingIds = [
      ...new Set(recentBoxIds.slice(0, recentBoxLimit)),
    ].filter(
      (boxId) =>
        !requestedIds.has(boxId) && !data.boxes.some((box) => box.id === boxId),
    );
    if (!missingIds.length) return;

    missingIds.forEach((boxId) => {
      requestedIds.add(boxId);
    });
    missingIds.forEach((boxId) => {
      // Keep each publication independent: one changed Box must not discard its siblings.
      const { apiGet, setData } = getOperationRequests();
      void apiGet<BoxDetail>(`/api/boxes/${boxId}/`)
        .then((detail) => {
          setData((current) => ({
            ...current,
            boxes: upsertBoxes(current.boxes, [detail]),
          }));
        })
        .catch(() => {
          // A failed recent box is only left out; it is retried on a later visit.
          requestedIds.delete(boxId);
          if (typeof setFailedRecentBoxIds === 'function') {
            setFailedRecentBoxIds((current) =>
              current.includes(boxId) ? current : [...current, boxId],
            );
          }
        });
    });
  }, [
    activeOrganizationId,
    activeTab,
    data.boxes,
    data.profile,
    isBoxRoute,
    isLoading,
    needsOrganizationChoice,
    recentBoxIds,
    recentBoxLimit,
  ]);

  function editMeasurementFromHistory(
    measurement: MeasurementCorrectionHandle,
  ) {
    setMeasurementPrefill(measurement);
    openBox(measurement.box_id, measurement.box_code, () =>
      setMeasurementPrefill(null),
    );
  }

  function openBoxByCode(code: string) {
    const knownBox = data.boxes.find((box) => box.global_code === code);
    if (knownBox) {
      openBox(knownBox.id, knownBox.global_code);
      return;
    }
    navigateTo(
      { tab: 'pilotage', boxCode: code, boxId: null },
      `/boxes/${encodeURIComponent(code)}`,
    );
  }

  function openBox(
    boxId: number,
    _fallbackCode?: string,
    onFailure?: () => void,
    searchDeparture?: SearchDeparture,
  ) {
    const organizationGeneration = organizationRequestGenerationRef.current;
    const requestGeneration = ++openBoxRequestGenerationRef.current;
    // Cached codes can belong to a retired identity. Resolve before selecting action targets.
    const navigationGeneration = navigationGenerationRef.current;
    const {
      apiGet,
      setData,
      isCurrent: isDetailCurrent,
    } = getOperationRequests(organizationGeneration);
    setIsBoxLoading(true);
    void apiGet<BoxDetail>(`/api/boxes/${boxId}/`)
      .then((detail) => {
        if (organizationGeneration !== organizationRequestGenerationRef.current)
          return;
        if (
          !isRouteRequestCurrent(
            requestGeneration,
            openBoxRequestGenerationRef.current,
            navigationGeneration,
            navigationGenerationRef.current,
          )
        )
          return;
        setData((current) => mergeBoxDetail(current, detail));
        navigateTo(
          { tab: 'pilotage', boxCode: detail.global_code, boxId: detail.id },
          `/boxes/${encodeURIComponent(detail.global_code)}`,
          searchDeparture,
        );
      })
      .catch(async (requestError) => {
        if (!isDetailCurrent()) return;
        if (
          !isRouteRequestCurrent(
            requestGeneration,
            openBoxRequestGenerationRef.current,
            navigationGeneration,
            navigationGenerationRef.current,
          )
        )
          return;
        onFailure?.();
        const applicationError = await getApplicationError(requestError);
        if (
          isDetailCurrent() &&
          isRouteRequestCurrent(
            requestGeneration,
            openBoxRequestGenerationRef.current,
            navigationGeneration,
            navigationGenerationRef.current,
          )
        )
          setError(applicationError);
      })
      .finally(() => {
        if (
          organizationGeneration === organizationRequestGenerationRef.current &&
          requestGeneration === openBoxRequestGenerationRef.current
        )
          setIsBoxLoading(false);
      });
  }

  function openZone(zoneId: number) {
    navigateTo(
      { tab: 'zones', boxCode: null, boxId: null, zoneId },
      `/zones/${zoneId}`,
    );
  }

  function openZoneBoxes(zoneId: number) {
    navigateTo(
      { tab: 'zones', boxCode: null, boxId: null, zoneId, zoneBoxes: true },
      `/zones/${zoneId}/boxes`,
    );
  }

  function openZoneHistory(
    zoneId: number,
    direction: 'arrival' | 'departure' = 'arrival',
  ) {
    const currentRoute = getCurrentRoute();
    const navigate =
      currentRoute.zoneHistory && currentRoute.zoneId === zoneId
        ? replaceRoute
        : navigateTo;
    navigate(
      {
        tab: 'zones',
        boxCode: null,
        boxId: null,
        zoneId,
        zoneHistory: true,
        zoneHistoryDirection: direction,
      },
      `/zones/${zoneId}/history?direction=${direction}`,
    );
  }

  function openTab(tab: TabId) {
    if (tab === 'pilotage') setSearch('');
    if (tab === 'admin') {
      openAdminSection('accounts');
      return;
    }
    const paths: Record<TabId, string> = {
      pilotage: '/',
      overview: '/overview',
      zones: '/zones',
      exports: '/exports',
      labels: '/labels',
      admin: ADMIN_SECTION_PATHS.accounts,
      profile: '/profile',
    };
    navigateTo({ tab, boxCode: null, boxId: null }, paths[tab]);
  }

  function openScannedBox(boxId: number) {
    setIsTabletScannerOpen(false);
    openBox(boxId);
  }

  function openAdminSection(section: AdminSectionKey) {
    navigateTo(
      { tab: 'admin', boxCode: null, boxId: null, adminSection: section },
      ADMIN_SECTION_PATHS[section],
    );
  }

  function openAdminSpecies(target: AdminSpeciesTarget) {
    navigateTo(
      {
        tab: 'admin',
        boxCode: null,
        boxId: null,
        adminSection: 'species',
        adminSpecies: target,
      },
      adminSpeciesPath(target),
    );
  }

  // Member-facing species page (/species/<id>): every active member, every device.
  function openSpecies(speciesId: number) {
    navigateTo(
      { tab: 'pilotage', boxCode: null, boxId: null, speciesId },
      memberSpeciesPath(speciesId),
    );
  }

  function closeSpeciesPage() {
    goBack('/');
  }

  function closeAdminSpecies() {
    goBack(ADMIN_SECTION_PATHS.species);
  }

  function handleSpeciesCodeChanged(applied: SpeciesCodeChangeApplied) {
    const generation = organizationRequestGenerationRef.current;
    const renamedBoxes = new Map(
      applied.boxes.map((box) => [box.id, box.new_local_id]),
    );
    for (const boxId of renamedBoxes.keys()) {
      invalidateBoxDetail(boxId, generation);
    }
    invalidateInFlightGet('/api/export-options/', activeOrganizationId);
    invalidateInFlightGet(OVERVIEW_PATH, activeOrganizationId);
    setData((current) => {
      const nextBoxDetails = { ...current.boxDetails };
      for (const boxId of renamedBoxes.keys()) {
        delete nextBoxDetails[boxId];
      }
      return {
        ...current,
        boxes: [],
        boxDetails: nextBoxDetails,
        overview: null,
        exportOptions: null,
      };
    });
    setQrLabelSelection((current) =>
      current.map((item) => {
        const nextCode = renamedBoxes.get(item.id);
        return nextCode ? { ...item, globalCode: nextCode } : item;
      }),
    );
    setRouteCollection(null);
    setRouteCollectionAttempt((attempt) => attempt + 1);
    setAdminSpeciesBoxVersion((version) => version + 1);
    resetBoxCollection();
    void requestBoxCollection({ force: true });
  }

  async function confirmQrLabelsPrinted(boxIds: number[], requestId: string) {
    try {
      await apiPost('/api/boxes/labels/printed/', {
        request_id: requestId,
        box_ids: boxIds,
      });
      setRouteCollectionAttempt((attempt) => attempt + 1);
      return true;
    } catch {
      return false;
    }
  }

  function addQrLabelToSelection(label: QrLabelItem) {
    setQrLabelSelection((current) =>
      current.some((item) => item.id === label.id)
        ? current
        : [...current, label],
    );
  }

  function clearQrLabelSelection() {
    setQrLabelSelection([]);
  }

  function removeQrLabelFromSelection(labelId: number) {
    setQrLabelSelection((current) =>
      current.filter((label) => label.id !== labelId),
    );
  }

  function openQrLabelSelection() {
    openTab('labels');
  }

  useEffect(() => {
    if (!isPhoneLayout) setIsPhoneQrOpen(false);
  }, [isPhoneLayout]);

  // biome-ignore lint/correctness/useExhaustiveDependencies: Run the navigation guard for route and device changes before the view paints.
  useLayoutEffect(() => {
    if (
      isAdministrationPath &&
      (!isDesktopApp ||
        (data.profile
          ? !canUseAdmin && !canChooseAdminOrganization
          : error !== null))
    ) {
      replaceRoute({ tab: 'pilotage', boxCode: null, boxId: null }, '/', true);
      return;
    }
    const legacySpeciesPath = legacySpeciesAdminRedirect(
      window.location.pathname,
    );
    if (route.tab === 'admin' && canUseAdmin && legacySpeciesPath) {
      replaceRoute(
        { tab: 'admin', boxCode: null, boxId: null, adminSection: 'species' },
        legacySpeciesPath,
        true,
      );
      return;
    }
    if (isLoading || !data.profile) return;
    if (availableTabs.includes(activeTab)) return;

    replaceRoute({ tab: 'pilotage', boxCode: null, boxId: null }, '/', true);
  }, [
    activeTab,
    availableTabs,
    canUseAdmin,
    canChooseAdminOrganization,
    data.profile,
    error,
    isAdministrationPath,
    isDesktopApp,
    isLoading,
    route,
  ]);

  useEffect(() => {
    const shouldLoadExportOptions =
      activeTab === 'exports' || exportOptionsRequested;
    if (
      isLoginRoute ||
      needsOrganizationChoice ||
      activeOrganizationId == null ||
      data.exportOptions ||
      !shouldLoadExportOptions
    )
      return;

    let isActive = true;
    const requestGeneration = organizationRequestGenerationRef.current;
    const isCurrentRequest = () =>
      isActive &&
      requestGeneration === organizationRequestGenerationRef.current;

    async function loadExportOptions() {
      try {
        const exportOptions = await apiGet<ExportOptions>(
          '/api/exports/options/',
        );
        if (!isCurrentRequest()) return;
        setData((current) => ({ ...current, exportOptions }));
        setExportOptionsRequested(false);
      } catch (requestError) {
        if (!isCurrentRequest()) return;
        const applicationError = await getApplicationError(requestError);
        if (!isCurrentRequest()) return;
        setError(applicationError);
        setExportOptionsRequested(false);
      }
    }

    void loadExportOptions();

    return () => {
      isActive = false;
    };
  }, [
    activeOrganizationId,
    activeTab,
    data.exportOptions,
    exportOptionsRequested,
    isLoginRoute,
    needsOrganizationChoice,
  ]);

  function getInAppHistory() {
    if (!inAppHistoryRef.current) {
      inAppHistoryRef.current = createInAppHistory<SearchDeparture>(
        window.history,
        {
          path: getCurrentAppPath(),
          organization: navigationOrganizationRef.current,
        },
        (path) => {
          const { isDesktopApp, canUseAdmin } = navigationPolicyRef.current;
          return isRecognizedAppPath(path, isDesktopApp, canUseAdmin);
        },
      );
    }
    return inAppHistoryRef.current;
  }

  function resetNavigation(
    path: string,
    organization = navigationOrganizationRef.current,
  ) {
    getInAppHistory().reset({ path, organization });
    setSearch('');
    setRestoredSearch(undefined);
    setIsPhoneQrOpen(false);
    navigationOrganizationRef.current = organization;
    navigationGenerationRef.current += 1;
  }

  function updateNavigationOrganization(organization: number | null) {
    if (navigationOrganizationRef.current !== organization) {
      resetNavigation(getCurrentAppPath(), organization);
    }
    setActiveOrganizationId(organization);
  }

  function goBack(fallbackPath: string) {
    const result = getInAppHistory().back(
      {
        path: getCurrentAppPath(),
        organization: navigationOrganizationRef.current,
      },
      fallbackPath,
    );
    if (result === 'pending') return;
    // Invalidate async box enrichment immediately, not only when popstate arrives.
    navigationGenerationRef.current += 1;
    if (result === 'fallback') {
      setError(null);
      setSearch('');
      setRestoredSearch(undefined);
      setIsPhoneQrOpen(false);
      setRoute(getCurrentRoute());
    }
  }

  function closeBoxPage() {
    goBack('/');
  }

  function closeZoneSubview(zoneId: number) {
    goBack(`/zones/${zoneId}`);
  }

  function navigateTo(
    nextRoute: RouteState,
    path: string,
    searchDeparture?: SearchDeparture,
  ) {
    const draftPath = settingsDraftPathRef.current;
    if (draftPath && draftPath !== path) {
      void confirmSettingsLeave().then((leave) => {
        if (leave && settingsDraftPathRef.current === draftPath) {
          commitNavigation(nextRoute, path, searchDeparture);
        }
      });
      return;
    }
    commitNavigation(nextRoute, path, searchDeparture);
  }

  function commitNavigation(
    nextRoute: RouteState,
    path: string,
    searchDeparture?: SearchDeparture,
  ) {
    const { isDesktopApp, canUseAdmin } = navigationPolicyRef.current;
    if (!isRecognizedAppPath(path, isDesktopApp, canUseAdmin)) {
      replaceRoute({ tab: 'pilotage', boxCode: null, boxId: null }, '/', true);
      return;
    }
    const result = getInAppHistory().push(
      { path, organization: navigationOrganizationRef.current },
      searchDeparture,
    );
    if (result === 'pending') return;
    if (result !== 'noop') {
      setSearch('');
      setRestoredSearch(undefined);
    }
    navigationGenerationRef.current += 1;
    setError(null);
    // A same-path noop can still refresh the resolved box identity.
    setRoute(nextRoute);
  }

  function replaceRoute(
    nextRoute: RouteState,
    path: string,
    invalidate = false,
  ) {
    if (invalidate) {
      resetNavigation(path);
    } else {
      const result = getInAppHistory().replace({
        path,
        organization: navigationOrganizationRef.current,
      });
      if (result === 'pending') return;
      navigationGenerationRef.current += 1;
    }
    setError(null);
    setRoute(nextRoute);
  }

  function handleGoHome() {
    navigateTo({ tab: 'pilotage', boxCode: null, boxId: null }, '/');
  }

  function handleRetryPageError() {
    setError(null);
    if (!data.profile || activeOrganizationId == null) {
      setBootstrapRetryVersion((version) => version + 1);
    } else {
      setRouteRetryVersion((version) => version + 1);
    }
  }

  function handleSessionReconnect() {
    const requestedPath = getCurrentAppPath();
    const loginPath = `/login?next=${encodeURIComponent(requestedPath)}`;
    resetNavigation(loginPath, null);
    setError(null);
    setIsLoginRoute(true);
  }

  // A refused box save keeps its form: the page reports the ended session in
  // place, with the same check as a page load, instead of unmounting.
  const boxPageSessionRecovery: BoxPageSessionRecovery = {
    isSessionExpired: async (requestError) =>
      (await getApplicationError(requestError)).requiresAuthentication,
    signInAgain: handleSessionReconnect,
  };

  async function updateProfilePreferences(patch: UserPreferencePatch) {
    const { setData, assertCurrent } =
      getOperationRequests(operationGeneration);
    const previousLanguage = getLanguage(data.profile);
    const previousPatch: UserPreferencePatch = {};
    if (data.profile) {
      for (const key of Object.keys(patch) as Array<
        keyof UserPreferencePatch
      >) {
        (previousPatch as Record<string, unknown>)[key] = data.profile[key];
      }
    }
    const normalizedPatch: UserPreferencePatch = { ...patch };
    if (patch.interface_language !== undefined) {
      normalizedPatch.interface_language = setStoredInterfaceLanguage(
        patch.interface_language,
      );
    }

    setData((current) => ({
      ...current,
      profile: current.profile
        ? { ...current.profile, ...normalizedPatch }
        : null,
    }));

    try {
      const profile = await apiPatch<UserProfile>(
        '/api/profile/',
        normalizedPatch,
        { skipOrganizationContext: true },
      );
      assertCurrent();

      setStoredInterfaceLanguage(profile.interface_language);
      setData((current) => ({
        ...current,
        profile:
          activeOrganizationId != null
            ? setProfileActiveOrganization(profile, activeOrganizationId)
            : { ...profile, active_organization: null },
      }));
    } catch (requestError) {
      if (requestError instanceof ApiResourceCancelledError) throw requestError;
      if (patch.interface_language !== undefined) {
        setStoredInterfaceLanguage(previousLanguage);
      }
      setData((current) => ({
        ...current,
        profile: current.profile
          ? { ...current.profile, ...previousPatch }
          : null,
      }));
      throw requestError;
    }
  }

  async function logoutCurrentUser() {
    await apiPost<void>('/api/auth/logout/', {});
    setActiveOrganizationContext(null);
    organizationRequestGenerationRef.current += 1;
    resetBoxCollection();
    boxDetailRevisionsRef.current.clear();
    zoneRevisionsRef.current.clear();
    openBoxRequestGenerationRef.current += 1;
    setRefreshRecovery(null);

    setData({
      boxes: [],
      boxDetails: {},
      zones: [],
      dashboard: null,
      overview: null,
      exportOptions: null,
      profile: null,
    });
    setRecentBoxIds([]);
    setActiveOrganizationId(null);
    setNeedsOrganizationChoice(false);
    setIsOrganizationMenuOpen(false);
    resetNavigation('/login', null);
    setRoute(getCurrentRoute());
    setError(null);
    setIsLoginRoute(true);
  }

  async function refreshAfterMutation(
    refresh: () => Promise<unknown>,
    assertCurrent: () => void,
    isFresh = () => true,
  ) {
    const generation = organizationRequestGenerationRef.current;
    assertCurrent();
    if (!isFresh()) return;
    try {
      await refresh();
      assertCurrent();
    } catch (requestError) {
      assertCurrent();
      // A later committed Box mutation owns the refresh now; this is not a read failure.
      if (requestError instanceof BoxDetailSupersededError || !isFresh())
        return;
      setRefreshRecovery((current) => {
        if (
          generation !== organizationRequestGenerationRef.current ||
          !isFresh()
        )
          return current;
        const recovery = async () => {
          assertCurrent();
          if (isFresh()) {
            try {
              await refresh();
              assertCurrent();
            } catch (requestError) {
              assertCurrent();
              if (
                !(requestError instanceof BoxDetailSupersededError) &&
                isFresh()
              )
                throw requestError;
            }
          }
          setRefreshRecovery((pending) =>
            pending === recovery ? null : pending,
          );
        };
        recovery.isFresh = isFresh;
        return recovery;
      });
    }
  }

  async function recoverMutationRefresh() {
    if (!refreshRecovery || isRecoveringRefresh) return;
    const generation = organizationRequestGenerationRef.current;
    setIsRecoveringRefresh(true);
    try {
      await refreshRecovery();
    } catch {
      // Keep the read-only recovery available; never repeat the mutation.
    } finally {
      if (generation === organizationRequestGenerationRef.current)
        setIsRecoveringRefresh(false);
    }
  }

  function applyMeasurementResult(
    boxId: number,
    measurement: BiologicalMeasurement,
    setData: (update: (current: AppData) => AppData) => void,
  ) {
    setData((current) => {
      const detail = current.boxDetails[boxId];
      if (!detail) return current;
      const measurements = [
        measurement,
        ...detail.biological_measurements.filter(
          (item) => item.id !== measurement.id,
        ),
      ].sort((left, right) =>
        right.measured_on.localeCompare(left.measured_on),
      );
      return {
        ...mergeBoxDetail(current, {
          ...detail,
          biological_measurements: measurements,
          latest_measurement: measurements[0] ?? null,
          current_polyp_state: {
            polyp_count: null,
            revision: '',
            source: null,
          },
          latest_salinity_psu:
            measurements.find((item) => item.salinity_psu != null)
              ?.salinity_psu ?? null,
        }),
        overview: null,
      };
    });
  }

  async function refreshBoxAfterMeasurement(boxId: number) {
    const { apiGet, setData, assertCurrent } =
      getOperationRequests(operationGeneration);
    const detail = await apiGet<BoxDetail>(`/api/boxes/${boxId}/`);
    assertCurrent();
    setData((current) => ({
      ...mergeBoxDetail(current, detail),
      overview: null,
    }));
    assertCurrent();
    return detail;
  }

  async function mutateDnaValidation(
    boxId: number,
    mutation: DnaValidationMutation,
  ) {
    const { apiPost, apiPatch, assertCurrent } =
      getOperationRequests(operationGeneration);
    const commit = beginBoxMutation();
    const path = `/api/boxes/${boxId}/dna-validation/`;
    if (mutation.operation === 'add') {
      await apiPost(path, { evidence_url: mutation.evidence_url });
    } else if (mutation.operation === 'update') {
      await apiPatch(path, {
        evidence_url: mutation.evidence_url,
        expected_revision: mutation.expected_revision,
      });
    } else {
      await apiPost(`${path}revoke/`, {
        expected_revision: mutation.expected_revision,
      });
    }
    assertCurrent();
    const publication = commit(boxId);
    await refreshAfterMutation(
      () => refreshBoxAfterMeasurement(boxId),
      assertCurrent,
      publication.isCurrent,
    );
    assertCurrent();
  }

  async function refreshDnaValidation(boxId: number) {
    invalidateBoxDetail(boxId, operationGeneration);
    return refreshBoxAfterMeasurement(boxId);
  }

  // Admin-only write; Django stays the authority and a 403 surfaces to the caller.
  async function updatePlannedWeekday(
    boxId: number,
    plannedWeekday: PlannedWeekday | null,
  ) {
    const { apiPatch, assertCurrent } =
      getOperationRequests(operationGeneration);
    const commit = beginBoxMutation();
    const detail = await apiPatch<BoxDetail>(
      `/api/boxes/${boxId}/planned-weekday/`,
      { planned_weekday: plannedWeekday },
    );
    assertCurrent();
    const publication = commit(boxId);
    publication.setData((current) => {
      const cached = current.boxDetails[boxId];
      const planned_weekday = detail.planned_weekday;
      return {
        ...current,
        boxes: current.boxes.map((box) =>
          box.id === boxId ? { ...box, planned_weekday } : box,
        ),
        boxDetails: cached
          ? { ...current.boxDetails, [boxId]: { ...cached, planned_weekday } }
          : current.boxDetails,
        overview: null,
      };
    });
  }

  // Admin-only write; Django decides and its refusals surface to the dialog.
  async function updateBoxDetails(boxId: number, payload: BoxDetailsPayload) {
    const { apiPatch, assertCurrent } =
      getOperationRequests(operationGeneration);
    const commit = beginBoxMutation();
    const detail = await apiPatch<BoxDetail>(
      `/api/boxes/${boxId}/details/`,
      payload,
    );
    assertCurrent();
    const publication = commit(boxId);
    publication.setData((current) => ({
      ...mergeBoxDetail(current, detail),
      overview: null,
    }));
    await publication.reconcile();
    assertCurrent();
  }

  function scheduleOverviewPlanningRefresh() {
    if (overviewPlanningRefreshRef.current != null) {
      clearTimeout(overviewPlanningRefreshRef.current);
    }
    overviewPlanningRefreshRef.current = setTimeout(() => {
      overviewPlanningRefreshRef.current = null;
      void refreshOverviewPlanning();
    }, OVERVIEW_PLANNING_REFRESH_DELAY_MS);
  }

  async function refreshOverviewPlanning() {
    if (
      !overviewPlanningNeedsRefreshRef.current ||
      Object.values(overviewPlanningWritesRef.current).some(
        (write) => write.saving,
      )
    )
      return;
    const { apiGet, assertCurrent, setData } =
      getOperationRequests(operationGeneration);
    const requestedAt = new Map(overviewPlanningRequestRef.current);
    const revision = overviewPlanningSequenceRef.current;
    // Discard the whole snapshot when a new burst starts: even another row's
    // result could move a group while the admin is still editing.
    const isFresh = () => revision === overviewPlanningSequenceRef.current;
    try {
      await refreshAfterMutation(
        async () => {
          const update = await apiGet<OverviewPlanningPayload>(
            OVERVIEW_PLANNING_PATH,
            true,
          );
          if (!isFresh()) return;
          overviewPlanningNeedsRefreshRef.current = false;
          setData((current) => {
            if (!current.overview || !isFresh()) return current;
            return {
              ...current,
              overview: mergeOverviewPlanning(
                current.overview,
                update,
                overviewPlanningWritesRef.current,
                requestedAt,
                overviewPlanningRequestRef.current,
              ),
            };
          });
          setOverviewPlanningWrites((current) =>
            settleOverviewPlanningWrites(
              current,
              requestedAt,
              overviewPlanningRequestRef.current,
            ),
          );
        },
        assertCurrent,
        isFresh,
      );
    } catch (requestError) {
      // A cancelled or superseded refresh is obsolete; nothing to recover.
      if (
        !(requestError instanceof ApiResourceCancelledError) &&
        !(requestError instanceof BoxDetailSupersededError)
      )
        throw requestError;
    }
  }

  async function updateOverviewPlanning(
    boxId: number,
    plannedWeekday: PlannedWeekday | null,
  ) {
    const { apiPatch, assertCurrent, setData } =
      getOperationRequests(operationGeneration);
    if (operationGeneration !== organizationRequestGenerationRef.current)
      return;
    const previous = overviewPlanningWritesRef.current[boxId];
    if (previous?.target === plannedWeekday) return;
    overviewPlanningSequenceRef.current += 1;
    overviewPlanningRequestRef.current.set(
      boxId,
      overviewPlanningSequenceRef.current,
    );
    setOverviewPlanningWrites((current) => ({
      ...current,
      [boxId]: { target: plannedWeekday, saving: true },
    }));
    if (previous?.saving) return;

    // Serialize writes for this box without blocking other rows. Intermediate
    // clicks only replace the desired day, not the request already on the wire.
    let target = plannedWeekday;
    let confirmed = previous?.target;
    for (;;) {
      let feedback: NonNullable<OverviewPlanningWrites[number]['feedback']> =
        'saved';
      try {
        await apiPatch<void>(
          `/api/boxes/${boxId}/planned-weekday/?return=minimal`,
          { planned_weekday: target },
        );
        assertCurrent();
        const savedDay = target;
        confirmed = savedDay;
        overviewPlanningNeedsRefreshRef.current = true;
        invalidateBoxDetail(boxId, operationGeneration);
        setData((current) => {
          const boxDetails = { ...current.boxDetails };
          delete boxDetails[boxId];
          return {
            ...current,
            boxDetails,
            boxes: current.boxes.map((box) =>
              box.id === boxId ? { ...box, planned_weekday: savedDay } : box,
            ),
          };
        });
      } catch (requestError) {
        if (requestError instanceof ApiResourceCancelledError) return;
        feedback =
          requestError instanceof ApiError && requestError.status === 403
            ? 'forbidden'
            : 'error';
      }
      const desired = overviewPlanningWritesRef.current[boxId]?.target;
      if (
        desired !== undefined &&
        desired !== target &&
        desired !== confirmed
      ) {
        target = desired;
        continue;
      }
      if (desired !== target && desired === confirmed) feedback = 'saved';
      const requestId = overviewPlanningRequestRef.current.get(boxId);
      setOverviewPlanningWrites((current) => ({
        ...current,
        [boxId]: { target: confirmed, saving: false, feedback },
      }));
      if (feedback === 'saved') {
        setTimeout(() => {
          if (
            operationGeneration !== organizationRequestGenerationRef.current ||
            overviewPlanningRequestRef.current.get(boxId) !== requestId
          )
            return;
          setOverviewPlanningWrites((current) => {
            const write = current[boxId];
            if (write?.feedback !== 'saved') return current;
            const next = { ...current };
            if (write.target !== undefined)
              next[boxId] = { target: write.target, saving: false };
            else delete next[boxId];
            return next;
          });
        }, OVERVIEW_PLANNING_SAVED_MS);
      }
      if (overviewPlanningNeedsRefreshRef.current)
        scheduleOverviewPlanningRefresh();
      return;
    }
  }

  async function correctMovement(
    boxId: number,
    movementId: number,
    payload: BoxMovementCorrectionPayload,
  ) {
    const { apiPatch, assertCurrent } =
      getOperationRequests(operationGeneration);
    const commit = beginBoxMutation(true);
    const detail = await apiPatch<BoxDetail>(
      `/api/boxes/${boxId}/movements/${movementId}/`,
      payload,
    );
    assertCurrent();
    const publication = commit(boxId);
    // The component owns the subsequent guarded detail and movement refresh.
    publication.setData((current) => ({
      ...mergeBoxDetail(current, detail),
      overview: null,
      exportOptions: null,
    }));
  }

  /** Records a past movement; the server rejects a stale revision token. */
  async function insertMovement(
    boxId: number,
    payload: BoxMovementInsertionPayload,
  ) {
    const { apiPost, assertCurrent } =
      getOperationRequests(operationGeneration);
    const commit = beginBoxMutation(true);
    const detail = await apiPost<BoxDetail>(
      `/api/boxes/${boxId}/movements/`,
      payload,
    );
    assertCurrent();
    const publication = commit(boxId);
    publication.setData((current) => ({
      ...mergeBoxDetail(current, detail),
      overview: null,
      exportOptions: null,
    }));
    await publication.reconcile(async () => {
      assertCurrent();
      await refreshZones();
      assertCurrent();
    });
    assertCurrent();
    return detail;
  }

  async function refreshMovementState(boxId: number) {
    const { apiGet, setData, assertCurrent } =
      getOperationRequests(operationGeneration);
    const [detail] = await Promise.all([
      apiGet<BoxDetail>(`/api/boxes/${boxId}/`),
      refreshZones('/api/thermal-zones/'),
    ]);
    assertCurrent();
    setData((current) => ({
      ...mergeBoxDetail(current, detail),
      overview: null,
      exportOptions: null,
    }));
    return detail;
  }

  /**
   * Reads the box again after a removal whose result is unknown. The box is
   * published and returned as soon as it is read, since it alone tells whether
   * the movement is gone; a failed locations read never holds it back and
   * recovers on its own, as after a removal.
   */
  async function readBoxAfterRemoval(boxId: number) {
    const { apiGet, setData, assertCurrent } =
      getOperationRequests(operationGeneration);
    let zones: Promise<void> | null = refreshZones('/api/thermal-zones/');
    zones.catch(() => {});
    const detail = await apiGet<BoxDetail>(`/api/boxes/${boxId}/`);
    assertCurrent();
    setData((current) => ({
      ...mergeBoxDetail(current, detail),
      overview: null,
      exportOptions: null,
    }));
    refreshAfterMutation(() => {
      const read = zones ?? refreshZones('/api/thermal-zones/');
      zones = null;
      return read;
    }, assertCurrent).catch(() => {});
    return detail;
  }

  async function createMeasurement(boxId: number, payload: MeasurementPayload) {
    const { apiPost, assertCurrent } =
      getOperationRequests(operationGeneration);
    const commit = beginBoxMutation();
    try {
      const created = await apiPost<BiologicalMeasurement>(
        `/api/boxes/${boxId}/measurements/`,
        payload,
      );
      assertCurrent();
      const publication = commit(boxId);
      applyMeasurementResult(boxId, created, publication.setData);
      await refreshAfterMutation(
        () => refreshBoxAfterMeasurement(boxId),
        assertCurrent,
        publication.isCurrent,
      );
      assertCurrent();
      return created;
    } catch (requestError) {
      if (
        isMeasurementWeekConflict(requestError) ||
        isMeasurementEditWindowExpired(requestError)
      ) {
        try {
          await refreshBoxAfterMeasurement(boxId);
          assertCurrent();
        } catch {
          assertCurrent();
        }
      }
      throw requestError;
    }
  }

  async function createBox(payload: BoxCreationIntent) {
    const { apiPost, assertCurrent } =
      getOperationRequests(operationGeneration);
    const commit = beginBoxMutation(true);
    let result = await apiPost<BoxCreationIntentResult>(
      '/api/boxes/automatic/intents/',
      payload,
    );
    assertCurrent();
    if (result.status === 'pending') {
      result = await apiPost<BoxCreationIntentResult>(
        '/api/boxes/automatic/intents/execute/',
        {
          request_id: payload.request_id,
          resume_token: payload.resume_token,
        },
      );
      assertCurrent();
    }
    if (result.status === 'rejected' || result.status === 'cancelled') {
      const errors = result.status === 'rejected' ? result.errors : {};
      const message =
        Object.values(errors)
          .flat()
          .find((value): value is string => typeof value === 'string') ?? '';
      throw new ApiError(422, message, {
        ...errors,
        code: 'box_creation_intent_settled',
      });
    }
    if (result.status !== 'created')
      throw new TypeError('Unexpected box creation outcome');
    const detail = result.box;
    const publication = commit(detail.id);

    publication.setData((current) => ({
      ...mergeBoxDetail(current, detail),
      boxes: upsertBoxes(current.boxes, [detail]),
      overview: null,
      exportOptions: null,
    }));
    await publication.reconcile();
    assertCurrent();
    return detail;
  }

  // Box creation from a member-facing species page ("Nouvelle boîte" on a
  // strain): member-level write path scoped to the species and strain, with
  // the server-side role check. It reuses the ordinary creation service, so
  // the request_id stays idempotent and the automatic resolve keeps working.
  async function createBoxFromStrain(
    speciesId: number,
    strainId: number,
    payload: BoxCreationIntent,
  ) {
    const { apiPost, assertCurrent } =
      getOperationRequests(operationGeneration);
    const commit = beginBoxMutation(true);
    // The strain-scoped endpoint takes the plain creation payload; the
    // recovery token belongs to the intents flow, not to this route.
    const { resume_token: _resumeToken, ...body } = payload;
    const detail = await apiPost<BoxDetail>(
      memberSpeciesStrainBoxesPath(speciesId, strainId),
      body,
    );
    assertCurrent();
    const publication = commit(detail.id);
    publication.setData((current) => ({
      ...mergeBoxDetail(current, detail),
      boxes: upsertBoxes(current.boxes, [detail]),
      overview: null,
      exportOptions: null,
    }));
    await publication.reconcile();
    assertCurrent();
    return detail;
  }

  async function resolveBoxCreation(
    requestId: string,
  ): Promise<BoxCreationResolution> {
    const { apiPost, assertCurrent } =
      getOperationRequests(operationGeneration);
    const commit = beginBoxMutation(true);
    const result = await apiPost<BoxCreationResolution>(
      '/api/boxes/automatic/resolve/',
      { request_id: requestId },
    );
    assertCurrent();
    if (result.status === 'created') {
      const detail = result.box;
      const publication = commit(detail.id);
      publication.setData((current) => ({
        ...mergeBoxDetail(current, detail),
        boxes: upsertBoxes(current.boxes, [detail]),
        overview: null,
        exportOptions: null,
      }));
      await publication.reconcile();
      assertCurrent();
    }
    return result;
  }

  async function updateMeasurement(
    boxId: number,
    measurementId: number,
    payload: MeasurementPayload,
  ) {
    const { apiPatch, assertCurrent } =
      getOperationRequests(operationGeneration);
    const commit = beginBoxMutation();
    try {
      const updated = await apiPatch<BiologicalMeasurement>(
        `/api/boxes/${boxId}/measurements/${measurementId}/`,
        payload,
      );
      assertCurrent();
      const publication = commit(boxId);
      applyMeasurementResult(boxId, updated, publication.setData);
      await refreshAfterMutation(
        () => refreshBoxAfterMeasurement(boxId),
        assertCurrent,
        publication.isCurrent,
      );
      assertCurrent();
      return updated;
    } catch (requestError) {
      if (
        isMeasurementWeekConflict(requestError) ||
        isMeasurementEditWindowExpired(requestError)
      ) {
        try {
          await refreshBoxAfterMeasurement(boxId);
          assertCurrent();
        } catch {
          assertCurrent();
        }
      }
      throw requestError;
    }
  }

  async function createSubculture(boxId: number, payload: SubculturePayload) {
    const { apiPost, setData, assertCurrent } =
      getOperationRequests(operationGeneration);
    const commit = beginBoxMutation(true);
    const conflictRevision =
      boxDetailRevisionsRef.current.get(`${operationGeneration}:${boxId}`) ?? 0;
    let result: SubcultureResult;
    try {
      result = await apiPost<SubcultureResult>(
        `/api/boxes/${boxId}/subcultures/`,
        payload,
      );
    } catch (requestError) {
      assertCurrent();
      if (
        requestError instanceof ApiError &&
        requestError.status === 409 &&
        requestError.data &&
        typeof requestError.data === 'object' &&
        'code' in requestError.data &&
        requestError.data.code === 'subculture_current_state_changed'
      ) {
        if ('current_polyp_state' in requestError.data) {
          const state = requestError.data
            .current_polyp_state as CurrentPolypState;
          setData((current) => {
            const detail = current.boxDetails[boxId];
            return detail &&
              conflictRevision ===
                (boxDetailRevisionsRef.current.get(
                  `${operationGeneration}:${boxId}`,
                ) ?? 0)
              ? mergeBoxDetail(current, {
                  ...detail,
                  current_polyp_state: state,
                })
              : current;
          });
        }
        try {
          await refreshBoxAfterMeasurement(boxId);
        } catch {
          assertCurrent();
        }
      }
      throw requestError;
    }
    assertCurrent();
    const publication = commit(boxId);
    const children = result.children.map((child) => ({
      child,
      publication: commit(child.id),
    }));
    publication.setData((current) => {
      const detail = current.boxDetails[boxId];
      const updated = detail
        ? mergeBoxDetail(current, {
            ...detail,
            current_polyp_state: {
              ...(typeof result.allocated_polyp_count === 'number' &&
              typeof result.parent_polyp_count_after === 'number' &&
              result.allocations.length > 0 &&
              result.allocations.every(
                (allocation) => allocation.allocated_polyps !== null,
              )
                ? { polyp_count: result.parent_polyp_count_after, source: null }
                : detail.current_polyp_state),
              // Every committed event invalidates the intent, even without a quantitative transition.
              revision: '',
            },
          })
        : current;
      return {
        ...updated,
        overview: null,
        exportOptions: null,
      };
    });
    children.forEach(({ child, publication: childPublication }) => {
      childPublication.setData((current) => ({
        ...current,
        boxes: upsertBoxes(current.boxes, [child]),
      }));
    });
    await Promise.all([
      refreshAfterMutation(
        () => refreshBoxAfterMeasurement(boxId),
        assertCurrent,
        publication.isCurrent,
      ),
      ...children.map(({ publication: childPublication }) =>
        childPublication.reconcile(),
      ),
    ]);
    assertCurrent();
    return result;
  }

  async function moveBox(boxId: number, payload: BoxMovePayload) {
    const { apiGet, apiPost, setData, assertCurrent } =
      getOperationRequests(operationGeneration);
    const commit = beginBoxMutation(true);
    try {
      const detail = await apiPost<BoxDetail>(
        `/api/boxes/${boxId}/move/`,
        payload,
      );
      assertCurrent();
      const publication = commit(boxId);
      publication.setData((current) => ({
        ...mergeBoxDetail(current, detail),
        overview: null,
        exportOptions: null,
      }));
      await publication.reconcile(async () => {
        assertCurrent();
        await refreshZones();
        assertCurrent();
      });
      assertCurrent();
      return detail;
    } catch (requestError) {
      if (isBoxLocationChangedError(requestError)) {
        try {
          const [detail] = await Promise.all([
            apiGet<BoxDetail>(`/api/boxes/${boxId}/`),
            refreshZones(),
          ]);
          assertCurrent();
          setData((current) => ({
            ...mergeBoxDetail(current, detail),
            overview: null,
            exportOptions: null,
          }));
        } catch {
          assertCurrent();
          // Keep the original conflict visible if the targeted refresh also fails.
        }
      }
      throw requestError;
    }
  }

  async function deactivateBox(boxId: number, payload: BoxDeactivatePayload) {
    const { apiPost, assertCurrent } =
      getOperationRequests(operationGeneration);
    const commit = beginBoxMutation(true);
    const detail = await apiPost<BoxDetail>(
      `/api/boxes/${boxId}/deactivate/`,
      payload,
    );
    assertCurrent();
    const publication = commit(boxId);

    publication.setData((current) => ({
      ...mergeBoxDetail(current, detail),
      boxes: upsertBoxes(current.boxes, [detail]),
      overview: null,
      exportOptions: null,
    }));
    await publication.reconcile();
    assertCurrent();
  }

  async function reactivateBox(boxId: number, payload: BoxActivatePayload) {
    const { apiPost, assertCurrent } =
      getOperationRequests(operationGeneration);
    const commit = beginBoxMutation(true);
    const detail = await apiPost<BoxDetail>(
      `/api/boxes/${boxId}/activate/`,
      payload,
    );
    assertCurrent();
    const publication = commit(boxId);

    publication.setData((current) => ({
      ...mergeBoxDetail(current, detail),
      boxes: upsertBoxes(current.boxes, [detail]),
      overview: null,
      exportOptions: null,
    }));
    await publication.reconcile();
    assertCurrent();
  }

  /**
   * Apply a previewed inactive-status repair, then refresh the box, its lists
   * and location counts. The route returns a receipt, not the box, and a
   * replayed request returns the original receipt without writing again.
   */
  async function repairInactiveStatus(
    boxId: number,
    payload: InactiveStatusRepairApplyPayload,
  ) {
    const { apiPost, assertCurrent } =
      getOperationRequests(operationGeneration);
    const commit = beginBoxMutation(true);
    const receipt = await apiPost<InactiveStatusRepairReceipt>(
      `/api/boxes/${boxId}/inactive-status-repairs/apply/`,
      payload,
    );
    assertCurrent();
    const publication = commit(boxId);
    await refreshAfterMutation(
      async () => {
        const {
          apiGet,
          setData,
          assertCurrent: assertReadCurrent,
        } = getOperationRequests(operationGeneration);
        const [detail] = await Promise.all([
          apiGet<BoxDetail>(`/api/boxes/${boxId}/`),
          refreshZones('/api/thermal-zones/'),
        ]);
        assertReadCurrent();
        setData((current) => ({
          ...mergeBoxDetail(current, detail),
          overview: null,
          exportOptions: null,
        }));
      },
      assertCurrent,
      publication.isCurrent,
    );
    assertCurrent();
    return receipt;
  }

  /**
   * Apply a previewed movement removal, then refresh the box, its lists and
   * location counts. The route returns receipts, not the box, and a replayed
   * request returns the original receipts without writing again.
   */
  async function removeMovement(
    boxId: number,
    movementId: number,
    payload: MovementRemovalPayload,
  ) {
    const { apiPost, assertCurrent } =
      getOperationRequests(operationGeneration);
    const commit = beginBoxMutation(true);
    const receipt = await apiPost<MovementRemovalReceipt>(
      `${removalPath(boxId, movementId)}apply/`,
      payload,
    );
    assertCurrent();
    const publication = commit(boxId);
    // The box is published as soon as it is read: a failed locations read
    // never holds it back, and its recovery reads the locations alone.
    let detailPublished = false;
    await refreshAfterMutation(
      async () => {
        const {
          apiGet,
          setData,
          assertCurrent: assertReadCurrent,
        } = getOperationRequests(operationGeneration);
        const zones = refreshZones('/api/thermal-zones/');
        zones.catch(() => {});
        if (!detailPublished) {
          const detail = await apiGet<BoxDetail>(`/api/boxes/${boxId}/`);
          assertReadCurrent();
          setData((current) => ({
            ...mergeBoxDetail(current, detail),
            overview: null,
            exportOptions: null,
          }));
          detailPublished = true;
        }
        await zones;
      },
      assertCurrent,
      publication.isCurrent,
    );
    assertCurrent();
    return receipt;
  }

  async function qualifyBox(boxId: number, payload: BoxQualifyPayload) {
    const { apiPost, assertCurrent } =
      getOperationRequests(operationGeneration);
    const commit = beginBoxMutation(true);
    const detail = await apiPost<BoxDetail>(
      `/api/boxes/${boxId}/qualify/`,
      payload,
    );
    assertCurrent();
    const publication = commit(boxId);

    publication.setData((current) => ({
      ...mergeBoxDetail(current, detail),
      boxes: upsertBoxes(current.boxes, [detail]),
      overview: null,
      exportOptions: null,
    }));
    await publication.reconcile();
    assertCurrent();
  }

  async function assignBoxInitialLocation(
    boxId: number,
    payload: BoxInitialLocationPayload,
  ) {
    const { apiPost, assertCurrent } =
      getOperationRequests(operationGeneration);
    const commit = beginBoxMutation(true);
    const detail = await apiPost<BoxDetail>(
      `/api/admin/box-inventory/${boxId}/assign-location/`,
      payload,
    );
    assertCurrent();
    const publication = commit(boxId);
    publication.setData((current) => ({
      ...mergeBoxDetail(current, detail),
      boxes: upsertBoxes(current.boxes, [detail]),
      overview: null,
      exportOptions: null,
    }));
    await publication.reconcile(async () => {
      assertCurrent();
      await refreshZones();
      assertCurrent();
    });
    assertCurrent();
  }

  async function qualifyBoxesBatch(payload: BoxInventoryBatchQualifyPayload) {
    const { apiPost, assertCurrent } =
      getOperationRequests(operationGeneration);
    const commit = beginBoxMutation(true);
    const result = await apiPost<BoxInventoryBatchResult>(
      '/api/admin/box-inventory/batch-qualify/',
      payload,
    );
    assertCurrent();
    const publications = result.successes.map((item) => {
      const publication = commit(item.box_id);
      publication.setData((current) => {
        const project = <T extends BoxItem>(box: T): T => ({
          ...box,
          status: item.status,
          thermal_zone: item.status === 'inactive' ? null : box.thermal_zone,
        });
        const detail = current.boxDetails[item.box_id];
        return {
          ...current,
          boxes: current.boxes.map((box) =>
            box.id === item.box_id ? project(box) : box,
          ),
          boxDetails: detail
            ? { ...current.boxDetails, [item.box_id]: project(detail) }
            : current.boxDetails,
          overview: null,
          exportOptions: null,
        };
      });
      return publication;
    });
    await Promise.all(
      publications.map((publication) => publication.reconcile()),
    );
    assertCurrent();
    return result;
  }

  async function loadLineageGraph(boxId: number) {
    const { apiGet, assertCurrent } = getOperationRequests(operationGeneration);
    const graph = await apiGet<LineageGraph>(`/api/boxes/${boxId}/lineage/`);
    assertCurrent();
    return graph;
  }

  async function createThermalZone(payload: ThermalZonePayload) {
    const { apiPost, assertCurrent } =
      getOperationRequests(operationGeneration);
    const created = await apiPost<Pick<ThermalZone, 'id'>>(
      '/api/thermal-zones/',
      payload,
    );
    assertCurrent();
    zoneCollectionRevisionRef.current += 1;
    await refreshAfterMutation(async () => {
      assertCurrent();
      await refreshZones();
      assertCurrent();
    }, assertCurrent);
    assertCurrent();
    return { id: created.id };
  }

  async function updateThermalZone(
    zoneId: number,
    payload: ThermalZoneUpdatePayload,
  ) {
    const { apiPatch, assertCurrent } =
      getOperationRequests(operationGeneration);
    const commit = beginZoneMutation(zoneId);
    await apiPatch<ThermalZone>(`/api/thermal-zones/${zoneId}/`, payload);
    assertCurrent();
    commit();
    await refreshAfterMutation(async () => {
      assertCurrent();
      await refreshZones();
      assertCurrent();
    }, assertCurrent);
    assertCurrent();
  }

  async function createLocationBlock(payload: LocationBlockPayload) {
    const { apiPost, assertCurrent } =
      getOperationRequests(operationGeneration);
    const created = await apiPost<LocationBlock>(
      '/api/location-blocks/',
      payload,
    );
    assertCurrent();
    return created;
  }

  async function updateLocationBlock(
    blockId: number,
    payload: LocationBlockUpdatePayload,
  ) {
    const { apiPatch, assertCurrent } =
      getOperationRequests(operationGeneration);
    const updated = await apiPatch<LocationBlock>(
      `/api/location-blocks/${blockId}/`,
      payload,
    );
    assertCurrent();
    return updated;
  }

  async function setLocationBlockLocations(
    blockId: number,
    locationIds: number[],
  ) {
    const { apiPut, assertCurrent } = getOperationRequests(operationGeneration);
    const payload: LocationBlockLocationsPayload = {
      location_ids: locationIds,
    };
    await apiPut(`/api/location-blocks/${blockId}/locations/`, payload);
    zoneCollectionRevisionRef.current += 1;
    await refreshAfterMutation(() => refreshZones(), assertCurrent);
  }

  async function deleteLocationBlock(blockId: number) {
    const { apiDelete, assertCurrent } =
      getOperationRequests(operationGeneration);
    await apiDelete<void>(`/api/location-blocks/${blockId}/`);
    assertCurrent();
    zoneCollectionRevisionRef.current += 1;
    await refreshAfterMutation(async () => {
      assertCurrent();
      await refreshZones();
      assertCurrent();
    }, assertCurrent);
    assertCurrent();
  }

  async function getThermalZoneDeletion(zoneId: number) {
    const { apiGet, assertCurrent } = getOperationRequests(operationGeneration);
    const eligibility = await apiGet<ThermalZoneDeletionEligibility>(
      `/api/thermal-zones/${zoneId}/deletion/`,
    );
    assertCurrent();
    return eligibility;
  }

  async function deleteThermalZone(zoneId: number) {
    const { apiDelete, assertCurrent } =
      getOperationRequests(operationGeneration);
    // The server deletes only a never-used location; a refusal is thrown as is.
    await apiDelete<void>(`/api/thermal-zones/${zoneId}/`);
    assertCurrent();
    zoneCollectionRevisionRef.current += 1;
    await refreshAfterMutation(async () => {
      assertCurrent();
      await refreshZones();
      assertCurrent();
    }, assertCurrent);
    assertCurrent();
  }

  async function changeLocationProbeAssignment(
    zoneId: number,
    change: { probeId: number } | { assignmentId: number },
  ) {
    const { apiPost, assertCurrent } =
      getOperationRequests(operationGeneration);
    const commit = beginZoneMutation(zoneId);
    if ('probeId' in change) {
      await apiPost(`/api/thermal-zones/${zoneId}/probe-assignments/`, {
        probe_id: change.probeId,
      });
    } else {
      await apiPost(`/api/probe-assignments/${change.assignmentId}/end/`, {});
    }
    commit();
    await refreshAfterMutation(() => refreshZones(), assertCurrent);
    assertCurrent();
  }

  async function recordManualTemperature(
    zoneId: number,
    payload: ManualTemperaturePayload,
  ) {
    const { apiPost, setData, assertCurrent } =
      getOperationRequests(operationGeneration);
    const commit = beginZoneMutation(zoneId);
    const zone = await apiPost<ThermalZone>(
      `/api/thermal-zones/${zoneId}/temperature/`,
      payload,
    );
    assertCurrent();
    const publication = commit();
    publication.setData((current) => ({
      ...current,
      zones: upsertThermalZones(current.zones, [zone]),
    }));
    // The write succeeded even if its full zone snapshot needs reconciliation.
    setData((current) => ({ ...current, overview: null, exportOptions: null }));
    await publication.reconcile();
    assertCurrent();
    return zone;
  }

  async function refreshZoneSalinityCapability(zoneId: number) {
    const { apiGet, setData, assertCurrent } =
      getOperationRequests(operationGeneration);
    const key = String(zoneId);
    const revision = zoneRevisionsRef.current.get(key) ?? 0;
    const readKey = `salinity:${zoneId}`;
    const readRevision = (zoneRevisionsRef.current.get(readKey) ?? 0) + 1;
    zoneRevisionsRef.current.set(readKey, readRevision);
    const collectionRead = zoneCollectionReadRef.current;
    const isCurrent = () =>
      revision === (zoneRevisionsRef.current.get(key) ?? 0) &&
      readRevision === zoneRevisionsRef.current.get(readKey) &&
      collectionRead === zoneCollectionReadRef.current;
    const readings = await apiGet<ZoneSalinityMeasurement[]>(
      `/api/thermal-zones/${zoneId}/salinity/history/`,
    );
    assertCurrent();
    if (!isCurrent()) return;
    // A partial salinity projection must not cancel an independent queued zone payload.
    const capabilityKey = `capability:${zoneId}`;
    zoneRevisionsRef.current.set(
      capabilityKey,
      (zoneRevisionsRef.current.get(capabilityKey) ?? 0) + 1,
    );
    zoneCollectionRevisionRef.current += 1;
    setData((current) =>
      isCurrent()
        ? {
            ...current,
            zones: current.zones.map((zone) =>
              zone.id === zoneId
                ? { ...zone, latest_salinity: readings[0] ?? null }
                : zone,
            ),
          }
        : current,
    );
    assertCurrent();
  }

  async function recordManualSalinity(
    zoneId: number,
    payload: ManualSalinityPayload,
  ) {
    const { apiPost, assertCurrent } =
      getOperationRequests(operationGeneration);
    const commit = beginZoneMutation(zoneId);
    const zone = await apiPost<ThermalZone>(
      `/api/thermal-zones/${zoneId}/salinity/`,
      payload,
    );
    assertCurrent();
    const publication = commit();
    publication.setData((current) => ({
      ...current,
      zones: upsertThermalZones(current.zones, [zone]),
    }));
    await publication.reconcile();
    assertCurrent();
    return zone;
  }

  async function updateManualSalinity(
    zoneId: number,
    measurementId: number,
    payload: ManualSalinityUpdatePayload,
  ) {
    const { apiPatch, assertCurrent } =
      getOperationRequests(operationGeneration);
    const commit = beginZoneMutation(zoneId);
    const zone = await apiPatch<ThermalZone>(
      `/api/thermal-zones/${zoneId}/salinity/${measurementId}/`,
      payload,
    );
    assertCurrent();
    const publication = commit();
    publication.setData((current) => ({
      ...current,
      zones: upsertThermalZones(current.zones, [zone]),
    }));
    await publication.reconcile();
    assertCurrent();
    return zone;
  }

  function handleAuthenticated() {
    const nextPath = new URLSearchParams(window.location.search).get('next');
    // Access is checked by the existing guards after profile bootstrap. Recognize
    // the destination now without treating an unknown parser fallback as home.
    const destination =
      nextPath && isRecognizedAppPath(nextPath, true, true) ? nextPath : '/';
    if (isSharedPath(destination)) {
      navigateShared(destination, true);
      return;
    }

    try {
      window.sessionStorage?.setItem('polypbase.freshLogin', '1');
    } catch {
      // Session storage unavailable.
    }
    resetNavigation(destination, null);
    setRoute(getCurrentRoute());
    setError(null);
    setIsLoginRoute(false);
  }

  const demoBanner = <DemoModeBanner enabled={demoMode} t={t} />;

  if (passwordReset) {
    return (
      <>
        {demoBanner}
        <PasswordResetPage
          uid={passwordReset.uid}
          token={passwordReset.token}
          t={t}
          onDone={() => {
            resetNavigation('/login', null);
            setPasswordReset(null);
            setIsLoginRoute(true);
          }}
        />
      </>
    );
  }

  if (isLoginRoute) {
    return (
      <>
        {demoBanner}
        <LoginPage onAuthenticated={handleAuthenticated} t={t} />
      </>
    );
  }

  if (
    isAdministrationPath &&
    (!isDesktopApp || (!canUseAdmin && !canChooseAdminOrganization))
  )
    return null;

  if (needsOrganizationChoice && data.profile && activeTab !== 'profile') {
    return (
      <>
        {demoBanner}
        <OrganizationChoiceScreen
          isLoading={isLoading}
          organizations={selectableOrganizations}
          profile={data.profile}
          t={t}
          onSelect={(organizationId) => void chooseOrganization(organizationId)}
        />
      </>
    );
  }

  // Routes that need every box wait for the list on their own, so the rest of
  // the application stays usable while it loads or if it fails.
  const isBoxCollectionLoading =
    !isBoxCollectionReady && boxCollection.status !== 'error';
  const requestBoxCollectionRetry = () =>
    void requestBoxCollection({ retry: true });
  const renderCollectionError = (
    retry: () => void,
    message = t('boxCollectionLoadError'),
  ) => (
    <PageError
      title={t('pageLoadErrorTitle')}
      message={message}
      onRetry={retry}
      onGoHome={handleGoHome}
      t={t}
    />
  );
  const boxCollectionError =
    boxCollection.status === 'error'
      ? renderCollectionError(requestBoxCollectionRetry)
      : null;
  const routeCollectionError =
    currentRouteCollection?.kind === 'error'
      ? renderCollectionError(
          () => setRouteCollectionAttempt((attempt) => attempt + 1),
          routeCollectionKind === 'locations'
            ? t('commonPageErrorText')
            : undefined,
        )
      : null;
  const zoneOccupancy =
    currentRouteCollection?.kind === 'occupancy'
      ? currentRouteCollection.counts
      : null;

  // Routes normally render Back themselves. Keep it available when the shell
  // replaces a detail view with a loader or an error.
  const onDetailBack =
    isBoxRoute && activeTab === 'pilotage'
      ? closeBoxPage
      : isSpeciesRoute
        ? closeSpeciesPage
        : activeTab === 'admin' &&
            isDesktopApp &&
            canUseAdmin &&
            route.adminSpecies
          ? closeAdminSpecies
          : activeTab === 'zones' &&
              route.zoneId != null &&
              (route.zoneHistory || route.zoneBoxes)
            ? () => closeZoneSubview(route.zoneId as number)
            : null;
  const detailFallbackBack = onDetailBack ? (
    <DetailBackButton label={t('back')} onBack={onDetailBack} />
  ) : null;

  const brandIdentity = (
    <>
      <span className="brand-mark" aria-hidden="true">
        <img src="/jellyfish.svg" alt="" />
      </span>
      <div className="brand-text">
        <p className="eyebrow">Polypbase</p>
        <strong>{brandOrganizationName}</strong>
      </div>
    </>
  );

  return (
    <main
      className={`app-shell${isEffectiveCollapsed ? ' is-sidebar-collapsed' : ''}${isTabletLayout ? ' is-tablet-rail' : ''} ${createBoxStyles.root}`}
    >
      <aside
        className={isEffectiveCollapsed ? 'sidebar is-collapsed' : 'sidebar'}
      >
        <div className="brand-switcher">
          {selectableOrganizations.length > 1 ? (
            <button
              className="brand-block is-clickable"
              type="button"
              aria-expanded={isOrganizationMenuOpen}
              aria-haspopup="menu"
              onClick={() => setIsOrganizationMenuOpen((isOpen) => !isOpen)}
            >
              {brandIdentity}
            </button>
          ) : (
            <div className="brand-block">{brandIdentity}</div>
          )}

          {isOrganizationMenuOpen && selectableOrganizations.length > 1 ? (
            <div className="organization-menu" role="menu">
              <p className="organization-menu-title">
                {t('commonWorkingInstitution')}
              </p>
              {selectableOrganizations.map((organization) => {
                const role = getMembershipRoleLabel(
                  data.profile,
                  organization.id,
                  t('roleResponsable'),
                );
                return (
                  <button
                    key={organization.id}
                    className={
                      organization.id === activeOrganization?.id
                        ? 'is-active'
                        : ''
                    }
                    type="button"
                    role="menuitem"
                    onClick={() => void chooseOrganization(organization.id)}
                  >
                    <span>
                      <strong>{organization.name}</strong>
                      {role ? <small>{role}</small> : null}
                    </span>
                    {organization.id === activeOrganization?.id ? (
                      <span aria-hidden="true">
                        {t('profileDefaultOrganization')}
                      </span>
                    ) : null}
                  </button>
                );
              })}
            </div>
          ) : null}
        </div>

        {isTabletLayout ? (
          <button
            className="tablet-qr-action"
            type="button"
            aria-label={t('qrScannerTitle')}
            title={t('qrScannerTitle')}
            onClick={() => setIsTabletScannerOpen(true)}
          >
            <PolypbaseIcon name="qr-scan" size={22} />
          </button>
        ) : null}

        {isPhoneLayout ? (
          <PhoneBottomNavigation
            activeTab={activeTab}
            identity={data.profile}
            profilePhotoUrl={profilePhoto.url}
            t={t}
            onOpenQr={() => setIsPhoneQrOpen(true)}
            onSelectTab={openTab}
          />
        ) : !isDesktopApp || data.profile ? (
          <SidebarNavigation
            tabs={availableTabs}
            activeTab={activeTab}
            variant={isTabletLayout ? 'rail' : 'sidebar'}
            isCollapsed={isEffectiveCollapsed}
            identity={data.profile}
            profilePhotoUrl={profilePhoto.url}
            t={t}
            onSelectTab={openTab}
            onToggleCollapsed={isDesktopApp ? toggleSidebar : undefined}
          />
        ) : null}
      </aside>

      <section className="workspace">
        {demoBanner}
        {!isBoxRoute &&
        !isZoneRoute &&
        !isSpeciesRoute &&
        activeTab !== 'overview' &&
        !(
          activeTab === 'admin' &&
          route.adminSection === 'species' &&
          route.adminSpecies
        ) ? (
          <header
            className={
              activeTab === 'pilotage'
                ? `page-heading pilotage-page-heading ${styles.root}`
                : activeTab === 'admin'
                  ? `page-heading admin-page-heading ${styles.root}`
                  : 'page-heading'
            }
          >
            <h1>{getTitle(activeTab, t)}</h1>
            {activeTab === 'admin' && data.profile?.active_organization ? (
              <span>{data.profile.active_organization.name}</span>
            ) : null}
            {activeTab === 'pilotage' && !isPhoneLayout && canCreateBox ? (
              <button
                className="secondary-button button-icon-label pilotage-create-action"
                type="button"
                onClick={() => setIsCreateBoxOpen(true)}
              >
                <PolypbaseIcon name="plus" size={18} />
                {t('createBoxNew')}
              </button>
            ) : null}
          </header>
        ) : null}

        {refreshRecovery ? (
          <section className="login-notice" role="status">
            <p>{t('mutationRefreshFailed')}</p>
            <button
              className="secondary-button"
              type="button"
              disabled={isRecoveringRefresh}
              onClick={() => void recoverMutationRefresh()}
            >
              {t('reloadAction')}
            </button>
          </section>
        ) : null}

        {error ? (
          <div className="workspace-page">
            {error.requiresAuthentication ? (
              <SessionExpiredScreen
                onReconnect={handleSessionReconnect}
                t={t}
              />
            ) : (
              <>
                {detailFallbackBack}
                <PageError
                  title={t('pageLoadErrorTitle')}
                  message={error.message}
                  onRetry={handleRetryPageError}
                  onGoHome={handleGoHome}
                  t={t}
                />
              </>
            )}
          </div>
        ) : null}

        {!error && (
          <div className="workspace-page" key={workspacePageKey}>
            <RouteErrorBoundary
              resetKey={workspacePageKey}
              errorLead={detailFallbackBack}
              onGoHome={handleGoHome}
              onRetry={() => setRouteRetryVersion((version) => version + 1)}
              t={t}
            >
              <Suspense
                fallback={
                  <>
                    {detailFallbackBack}
                    <PageLoader
                      label={t('pageLoading')}
                      variant={getRouteLoaderVariant(
                        activeTab,
                        isBoxRoute,
                        isZoneRoute,
                      )}
                    />
                  </>
                }
              >
                {activeTab === 'pilotage' && isBoxRoute && (
                  <BoxPage
                    key={`${activeOrganizationId}:${selectedBoxId}`}
                    box={selectedBoxDetail ?? selectedBox}
                    zones={data.zones}
                    profile={data.profile}
                    language={language}
                    qrLabelSelection={qrLabelSelection}
                    isLoading={
                      isLoading ||
                      isBoxLoading ||
                      isBoxCodePending ||
                      isGlobalBoxPending ||
                      isBoxDetailPending
                    }
                    onCreateMeasurement={createMeasurement}
                    isOperationCurrent={() =>
                      operationGeneration ===
                      organizationRequestGenerationRef.current
                    }
                    onUpdateMeasurement={updateMeasurement}
                    onRefreshMeasurementState={refreshBoxAfterMeasurement}
                    onCorrectMovement={correctMovement}
                    onRefreshMovementState={refreshMovementState}
                    onInsertMovement={insertMovement}
                    onReadRemovalBox={readBoxAfterRemoval}
                    onMutateDnaValidation={mutateDnaValidation}
                    onRefreshDnaValidation={refreshDnaValidation}
                    onUpdatePlannedWeekday={updatePlannedWeekday}
                    onUpdateBoxDetails={updateBoxDetails}
                    onCreateSubculture={createSubculture}
                    onMoveBox={moveBox}
                    onDeactivateBox={deactivateBox}
                    onReactivateBox={reactivateBox}
                    onRepairInactiveStatus={repairInactiveStatus}
                    onRemoveMovement={removeMovement}
                    onLoadLineageGraph={loadLineageGraph}
                    measurementPrefill={measurementPrefill}
                    onMeasurementPrefillConsumed={() =>
                      setMeasurementPrefill(null)
                    }
                    onOpenBox={openBox}
                    onOpenZone={openZone}
                    onOpenSpecies={openSpecies}
                    onAddQrLabel={addQrLabelToSelection}
                    onConfirmPrintedLabels={confirmQrLabelsPrinted}
                    onBack={closeBoxPage}
                    onOpenQrLabelSelection={openQrLabelSelection}
                    confirmAction={confirmAction}
                    sessionRecovery={boxPageSessionRecovery}
                    t={t}
                  />
                )}

                {isSpeciesRoute && route.speciesId != null && (
                  <SpeciesPage
                    key={`${activeOrganizationId ?? 'none'}:${route.speciesId}`}
                    speciesId={route.speciesId}
                    organizationId={activeOrganizationId ?? -1}
                    language={language}
                    onOpenBox={openBox}
                    onOpenZone={openZone}
                    onCreateBox={
                      canCreateBox
                        ? (strainId) => setSpeciesBoxStrainId(strainId)
                        : undefined
                    }
                    onSpeciesCodeChanged={handleSpeciesCodeChanged}
                    onBack={closeSpeciesPage}
                    t={t}
                  />
                )}

                {activeTab === 'pilotage' && !isBoxRoute && !isSpeciesRoute && (
                  <PilotageView
                    activeOrganizationId={activeOrganizationId}
                    boxes={data.boxes}
                    boxCollectionStatus={boxCollection.status}
                    onRequestBoxCollection={requestBoxCollection}
                    onRetryBoxCollection={requestBoxCollectionRetry}
                    onResolveBoxCode={findBoxIdByCode}
                    exportOptions={data.exportOptions}
                    isLoading={isLoading}
                    isCreateBoxOpen={isCreateBoxOpen}
                    isPhoneLayout={isPhoneLayout}
                    isOptionsLoading={isExportOptionsLoading}
                    defaultSearchFilter={defaultBoxSearchFilter}
                    restoredSearchFilter={
                      restoredSearch?.surface === 'pilotage'
                        ? restoredSearch.filter
                        : undefined
                    }
                    profile={data.profile}
                    search={search}
                    searchResults={filteredBoxes}
                    recentBoxes={recentBoxes}
                    pendingRecentBoxCount={pendingRecentBoxCount}
                    onCreateBox={createBox}
                    onResolveBoxCreation={resolveBoxCreation}
                    isOperationCurrent={() =>
                      operationGeneration ===
                      organizationRequestGenerationRef.current
                    }
                    onCreateBoxOpenChange={setIsCreateBoxOpen}
                    onRequestOptions={() => setExportOptionsRequested(true)}
                    onSearch={setSearch}
                    onSelectBox={openBox}
                    onSelectSearchResult={(boxId, snapshot) =>
                      openBox(boxId, undefined, undefined, {
                        ...snapshot,
                        surface: 'pilotage',
                      })
                    }
                    onOpenBoxByCode={openBoxByCode}
                    onOpenZone={openZone}
                    onOpenOverview={() => openTab('overview')}
                    zones={data.zones}
                    t={t}
                  />
                )}

                {activeTab === 'overview' && (
                  <OverviewView
                    key={activeOrganizationId}
                    loadHistory={loadOverviewHistory}
                    loadChartBatch={loadOverviewChartBatch}
                    institutionName={activeOrganization?.name ?? ''}
                    onQuickSavePlanning={
                      hasAdminRole && isDesktopApp
                        ? updateOverviewPlanning
                        : undefined
                    }
                    planningWrites={overviewPlanningWrites}
                    defaultGrouping={defaultOverviewGrouping}
                    overview={data.overview}
                    isLoading={isLoading || isOverviewLoading}
                    language={language}
                    onSelectBox={openBox}
                    onOpenZone={openZone}
                    onOpenSpecies={openSpecies}
                    t={t}
                  />
                )}

                {activeTab === 'zones' &&
                  (route.zoneId != null ? (
                    route.zoneHistory ? (
                      <ZoneMovementHistoryPage
                        direction={route.zoneHistoryDirection ?? 'arrival'}
                        isLoading={isLoading}
                        language={language}
                        zone={selectedZone}
                        onBack={() => closeZoneSubview(route.zoneId as number)}
                        onChangeDirection={(direction) =>
                          openZoneHistory(route.zoneId as number, direction)
                        }
                        onOpenBox={openBox}
                        t={t}
                      />
                    ) : route.zoneBoxes ? (
                      boxCollectionError ? (
                        <>
                          {detailFallbackBack}
                          {boxCollectionError}
                        </>
                      ) : (
                        <ZoneBoxesPage
                          boxes={data.boxes}
                          isLoading={isLoading || isBoxCollectionLoading}
                          language={language}
                          zone={selectedZone}
                          onBack={() =>
                            closeZoneSubview(route.zoneId as number)
                          }
                          onOpenBox={openBox}
                          t={t}
                        />
                      )
                    ) : (
                      (routeCollectionError ?? (
                        <ZoneDetailPage
                          boxCount={
                            route.zoneId == null
                              ? 0
                              : (zoneOccupancy?.[route.zoneId]?.total ?? 0)
                          }
                          isLoading={isLoading || zoneOccupancy == null}
                          language={language}
                          zone={selectedZone}
                          canRecordManualTemperature={userCanWriteLabData(
                            data.profile,
                            selectedZone?.organization.id ?? -1,
                          )}
                          canManageLocation={userCanAccessAdministration(
                            data.profile,
                            selectedZone?.organization.id ?? null,
                          )}
                          onRenameLocation={(zoneId, name) =>
                            updateThermalZone(zoneId, { name })
                          }
                          onChangeProbeAssignment={
                            changeLocationProbeAssignment
                          }
                          onOpenBox={openBox}
                          onOpenBoxes={openZoneBoxes}
                          onOpenHistory={openZoneHistory}
                          onRecordManualSalinity={recordManualSalinity}
                          onRefreshZoneSalinityCapability={
                            refreshZoneSalinityCapability
                          }
                          onRecordManualTemperature={recordManualTemperature}
                          onUpdateManualSalinity={updateManualSalinity}
                          t={t}
                        />
                      ))
                    )
                  ) : (
                    (routeCollectionError ?? (
                      <ZonesView
                        key={activeOrganizationId}
                        isLoading={
                          isLoading ||
                          currentRouteCollection?.kind !== 'locations'
                        }
                        zones={
                          currentRouteCollection?.kind === 'locations'
                            ? currentRouteCollection.zones
                            : []
                        }
                        blocks={
                          currentRouteCollection?.kind === 'locations'
                            ? currentRouteCollection.blocks
                            : []
                        }
                        grouping={
                          data.profile?.locations_grouping ?? 'temperature'
                        }
                        language={language}
                        onGroupingChange={(grouping) =>
                          updateProfilePreferences({
                            locations_grouping: grouping,
                          })
                        }
                        onOpenZone={openZone}
                        t={t}
                      />
                    ))
                  ))}

                {activeTab === 'exports' && (
                  <ExportsView
                    isLoading={isLoading || isExportOptionsLoading}
                    options={data.exportOptions}
                    language={language}
                  />
                )}

                {activeTab === 'admin' && isDesktopApp && canUseAdmin && (
                  <AdminView
                    activeOrganizationId={activeOrganizationId}
                    activeSection={route.adminSection ?? 'accounts'}
                    sectionPaths={ADMIN_SECTION_PATHS}
                    speciesTarget={route.adminSpecies ?? null}
                    speciesBoxTableVersion={adminSpeciesBoxVersion}
                    onOpenSpecies={openAdminSpecies}
                    onOpenMemberSpecies={openSpecies}
                    onCloseSpecies={closeAdminSpecies}
                    boxes={data.boxes}
                    boxCollectionStatus={boxCollection.status}
                    onRetryBoxCollection={() =>
                      void requestBoxCollection({
                        retry: true,
                        force: route.adminSection === 'species',
                      })
                    }
                    isLoading={isLoading}
                    language={language}
                    profile={data.profile}
                    onResponsableChange={updateProfileMembershipResponsable}
                    onSelectSection={openAdminSection}
                    onSettingsDirtyChange={onSettingsDirtyChange}
                    onCreateZone={createThermalZone}
                    onUpdateZone={updateThermalZone}
                    onLoadZoneDeletion={getThermalZoneDeletion}
                    onDeleteZone={deleteThermalZone}
                    onCreateLocationBlock={createLocationBlock}
                    onUpdateLocationBlock={updateLocationBlock}
                    onDeleteLocationBlock={deleteLocationBlock}
                    onSetLocationBlockLocations={setLocationBlockLocations}
                    onAssignBoxLocation={assignBoxInitialLocation}
                    onOpenBox={openBox}
                    onOpenZone={openZone}
                    onBatchQualifyBoxes={qualifyBoxesBatch}
                    onDeactivateBox={deactivateBox}
                    onQualifyBox={qualifyBox}
                    onReactivateBox={reactivateBox}
                    onEditMeasurement={editMeasurementFromHistory}
                    onOpenBoxByCode={openBoxByCode}
                    onCreateBoxForStrain={
                      canCreateBox ? setAdminBoxStrainId : undefined
                    }
                    onSpeciesCodeChanged={handleSpeciesCodeChanged}
                    t={t}
                    zones={data.zones}
                  />
                )}

                {activeTab === 'admin' &&
                canCreateBox &&
                isDesktopApp &&
                adminBoxStrainId != null ? (
                  <CreateBoxPanel
                    key={`admin:${data.profile?.id ?? 'none'}:${activeOrganizationId ?? 'none'}:${adminBoxStrainId}`}
                    exportOptions={data.exportOptions}
                    initialStrainId={adminBoxStrainId}
                    lockStrain
                    isOpen
                    isOptionsLoading={isExportOptionsLoading}
                    presentation="modal"
                    profile={data.profile}
                    t={t}
                    onCreateBox={async (payload) => {
                      const box = await createBox(payload);
                      setAdminSpeciesBoxVersion((version) => version + 1);
                      return box;
                    }}
                    onResolveBoxCreation={resolveBoxCreation}
                    isOperationCurrent={() =>
                      operationGeneration ===
                      organizationRequestGenerationRef.current
                    }
                    onOpenChange={(isOpen) => {
                      if (!isOpen) setAdminBoxStrainId(null);
                    }}
                    onRequestOptions={() => setExportOptionsRequested(true)}
                    onSelectBox={openBox}
                  />
                ) : null}

                {isSpeciesRoute &&
                canCreateBox &&
                speciesBoxStrainId != null &&
                route.speciesId != null ? (
                  <CreateBoxPanel
                    key={`species:${data.profile?.id ?? 'none'}:${activeOrganizationId ?? 'none'}:${route.speciesId}:${speciesBoxStrainId}`}
                    exportOptions={data.exportOptions}
                    initialStrainId={speciesBoxStrainId}
                    lockStrain
                    isOpen
                    isOptionsLoading={isExportOptionsLoading}
                    presentation="modal"
                    profile={data.profile}
                    t={t}
                    onCreateBox={(payload) =>
                      createBoxFromStrain(
                        route.speciesId as number,
                        speciesBoxStrainId,
                        payload,
                      )
                    }
                    onResolveBoxCreation={resolveBoxCreation}
                    isOperationCurrent={() =>
                      operationGeneration ===
                      organizationRequestGenerationRef.current
                    }
                    onOpenChange={(isOpen) => {
                      if (!isOpen) setSpeciesBoxStrainId(null);
                    }}
                    onRequestOptions={() => setExportOptionsRequested(true)}
                    onSelectBox={openBox}
                  />
                ) : null}

                {activeTab === 'labels' &&
                  (routeCollectionError ?? (
                    <LabelsView
                      boxes={
                        currentRouteCollection?.kind === 'labels'
                          ? currentRouteCollection.boxes
                          : []
                      }
                      isLoading={
                        isLoading || currentRouteCollection?.kind !== 'labels'
                      }
                      labels={getLabelsViewLabels(t)}
                      language={language}
                      profile={data.profile}
                      qrLabelSelection={qrLabelSelection}
                      t={t}
                      onOpenBox={openBox}
                      onRefreshLabels={() =>
                        setRouteCollectionAttempt((attempt) => attempt + 1)
                      }
                      onAddQrLabel={addQrLabelToSelection}
                      onClearQrLabelSelection={clearQrLabelSelection}
                      onRemoveQrLabel={removeQrLabelFromSelection}
                    />
                  ))}

                {activeTab === 'profile' && (
                  <ProfileView
                    isLoading={isLoading}
                    isPhoneLayout={isPhoneLayout}
                    labels={getProfileLabels(t)}
                    photo={profilePhoto}
                    profile={data.profile}
                    onLogout={logoutCurrentUser}
                    onUpdatePreferences={updateProfilePreferences}
                    t={t}
                  />
                )}
              </Suspense>
            </RouteErrorBoundary>
          </div>
        )}
        {confirmActionModal}
      </section>
      {isTabletScannerOpen && isTabletLayout ? (
        <TabletQrScannerModal
          boxes={data.boxes}
          onResolveBoxCode={findBoxIdByCode}
          labels={{
            close: t('close'),

            found: t('qrScannerFound'),
            loading: t('qrScannerLoading'),
            permission: t('qrScannerPermission'),
            secureContext: t('qrScannerSecureContext'),
            start: t('qrScannerStart'),
            stop: t('qrScannerStop'),
            title: t('qrScannerTitle'),
            unsupported: t('qrScannerUnsupported'),
          }}
          onClose={() => setIsTabletScannerOpen(false)}
          onSelectBox={openScannedBox}
        />
      ) : null}

      {isPhoneLayout && isPhoneQrOpen && !isLoading && !error ? (
        <QrSearchModal
          key={activeOrganizationId}
          boxes={data.boxes}
          searchableBoxes={searchableBoxes}
          boxCollectionStatus={boxCollection.status}
          onRequestBoxCollection={requestBoxCollection}
          onRetryBoxCollection={requestBoxCollectionRetry}
          onResolveBoxCode={findBoxIdByCode}
          defaultSearchFilter={defaultBoxSearchFilter}
          initialSearch={
            restoredSearch?.surface === 'qr' ? restoredSearch : undefined
          }
          t={t}
          onClose={() => {
            setIsPhoneQrOpen(false);
            setRestoredSearch(undefined);
          }}
          onSelectBox={(boxId) => {
            setIsPhoneQrOpen(false);
            openBox(boxId);
          }}
          onSelectSearchResult={(boxId, snapshot) => {
            setIsPhoneQrOpen(false);
            openBox(boxId, undefined, undefined, {
              ...snapshot,
              surface: 'qr',
            });
          }}
        />
      ) : null}
    </main>
  );
}

function getRouteLoaderVariant(
  activeTab: TabId,
  isBoxRoute: boolean,
  isZoneRoute: boolean,
) {
  if (activeTab === 'pilotage')
    return isBoxRoute ? ('box' as const) : ('pilotage' as const);
  if (activeTab === 'overview') return 'overview' as const;
  if (activeTab === 'zones')
    return isZoneRoute ? ('zone' as const) : ('zones' as const);
  if (activeTab === 'exports') return 'exports' as const;
  if (activeTab === 'labels') return 'labels' as const;
  if (activeTab === 'profile') return 'profile' as const;
  return 'admin' as const;
}

function OrganizationChoiceScreen({
  isLoading,
  organizations,
  profile,
  t,
  onSelect,
}: {
  isLoading: boolean;
  organizations: Organization[];
  profile: UserProfile;
  t: TFunction;
  onSelect: (organizationId: number) => void;
}) {
  if (isLoading) {
    return (
      <PageLoader variant="profile" label={t('organizationChoiceLoading')} />
    );
  }

  return (
    <main className="organization-choice-page">
      <section className="organization-choice-panel">
        <div className="organization-choice-brand">
          <span className="brand-mark" aria-hidden="true">
            <img src="/jellyfish.svg" alt="" />
          </span>
          <div>
            <p className="eyebrow">Polypbase</p>
            <h1>{t('organizationChoiceTitle')}</h1>
          </div>
        </div>

        <p className="organization-choice-intro">
          {t('organizationChoiceIntro')}
        </p>

        <div className="organization-choice-list">
          {organizations.map((organization) => {
            const roleLabel =
              getMembershipRoleLabel(
                profile,
                organization.id,
                t('roleResponsable'),
              ) ?? t('profileFullAccess');
            return (
              <button
                key={organization.id}
                className="organization-choice-card"
                type="button"
                onClick={() => onSelect(organization.id)}
              >
                <span>
                  <strong>{organization.name}</strong>
                  <small>{roleLabel}</small>
                </span>
                <span aria-hidden="true">{t('commonOpen')}</span>
              </button>
            );
          })}
        </div>
      </section>
    </main>
  );
}

function mergeBoxDetail(current: AppData, detail: BoxDetail): AppData {
  return {
    ...current,
    boxes: upsertBoxes(current.boxes, [detail]),
    boxDetails: {
      ...current.boxDetails,
      [detail.id]: detail,
    },
  };
}

function upsertThermalZones(
  currentZones: ThermalZone[],
  updatedZones: ThermalZone[],
) {
  const updatedById = new Map(updatedZones.map((zone) => [zone.id, zone]));
  const mergedZones = currentZones.map(
    (zone) => updatedById.get(zone.id) ?? zone,
  );
  const existingIds = new Set(currentZones.map((zone) => zone.id));
  return [
    ...mergedZones,
    ...updatedZones.filter((zone) => !existingIds.has(zone.id)),
  ];
}

function getLanguage(profile: UserProfile | null): Language {
  return resolveLanguage(
    profile?.interface_language ??
      getStoredInterfaceLanguage() ??
      window.navigator.language,
  );
}

function getSelectableOrganizations(profile: UserProfile | null) {
  if (!profile) return [];

  const organizations =
    profile.memberships.length > 0
      ? profile.memberships.map((membership) => membership.organization)
      : profile.organizations;

  return organizations.filter(
    (organization, index) =>
      organizations.findIndex(
        (candidate) => candidate.id === organization.id,
      ) === index,
  );
}

function getOrganizationById(
  profile: UserProfile | null,
  organizationId: number | null,
) {
  if (organizationId == null) return null;
  return (
    getSelectableOrganizations(profile).find(
      (organization) => organization.id === organizationId,
    ) ?? null
  );
}

function resolveActiveOrganizationId(
  profile: UserProfile | null,
  preferredOrganizationId: number | null,
) {
  const selectableOrganizations = getSelectableOrganizations(profile);
  const linkOrganizationId =
    typeof window !== 'undefined'
      ? getLinkOrganizationId(
          selectableOrganizations,
          window.location?.search ?? '',
        )
      : null;
  let isFreshLogin = false;
  try {
    isFreshLogin =
      typeof window !== 'undefined' &&
      window.sessionStorage?.getItem('polypbase.freshLogin') === '1';
    if (isFreshLogin) {
      window.sessionStorage?.removeItem('polypbase.freshLogin');
    }
  } catch {
    isFreshLogin = false;
  }
  return resolveStartupOrganizationId({
    profile,
    selectableOrganizations,
    linkOrganizationId,
    inMemoryOrganizationId: preferredOrganizationId,
    storedOrganizationId: null,
    isFreshLogin,
  });
}

function setProfileActiveOrganization(
  profile: UserProfile,
  organizationId: number,
): UserProfile {
  const organization = getOrganizationById(profile, organizationId);
  return {
    ...profile,
    active_organization: organization ?? profile.active_organization,
  };
}

function getMembershipRoleLabel(
  profile: UserProfile | null,
  organizationId: number | null,
  responsableLabel: string,
) {
  if (!profile || organizationId == null) return null;
  const membership = profile.memberships.find(
    (item) => item.organization.id === organizationId,
  );
  return membership
    ? getAccountMemberRoleLabel(membership, responsableLabel)
    : null;
}

function getBrandOrganizationName(profile: UserProfile | null, t: TFunction) {
  if (!profile) return t('laboratoryTracking');

  if (profile.active_organization) return profile.active_organization.name;

  const organizations = getSelectableOrganizations(profile);
  if (organizations.length === 0) return t('laboratoryTracking');
  return organizations[0].name;
}

function getTitle(tab: TabId, t: TFunction) {
  if (tab === 'pilotage') return t('pilotageTitle');
  if (tab === 'overview') return t('overview');
  if (tab === 'zones') return t('zonesTitle');
  if (tab === 'exports') return t('exportsTitle');
  if (tab === 'labels') return t('labels');
  if (tab === 'admin') return t('admin');
  return t('profileTitle');
}

async function getApplicationError(error: unknown): Promise<ApplicationError> {
  const status = error instanceof ApiError ? error.status : null;
  let profileStatus: number | null = null;

  // DRF SessionAuthentication uses 403 both when the session is missing and
  // when an authenticated user is genuinely forbidden. Re-check the
  // organization-independent profile endpoint instead of interpreting every
  // 403 as logout.
  if (status === 403) {
    try {
      await apiGet<UserProfile>('/api/profile/', {
        skipOrganizationContext: true,
      });
      profileStatus = 200;
    } catch (profileError) {
      profileStatus =
        profileError instanceof ApiError ? profileError.status : null;
    }
  }

  return {
    message: getErrorMessage(error),
    requiresAuthentication: requiresSignInRecovery(status, profileStatus),
  };
}

function getCurrentAppPath(): string {
  return `${window.location.pathname}${window.location.search}${window.location.hash}`;
}

function isRecognizedAppPath(
  path: string,
  isDesktopApp: boolean,
  canUseAdmin: boolean,
): boolean {
  // Keep this positive list aligned with getCurrentRoute, never its default home.
  if (
    !path.startsWith('/') ||
    path.startsWith('//') ||
    // biome-ignore lint/suspicious/noControlCharactersInRegex: The control-character range is an intentional path-safety check.
    /[\\\s\u0000-\u001f\u007f]/.test(path)
  )
    return false;
  try {
    const url = new URL(path, 'https://in-app.invalid');
    if (`${url.pathname}${url.search}${url.hash}` !== path) return false;
    const pathname = url.pathname;
    const decoded = decodeURIComponent(pathname);
    // Match the encoded segment, not a decoded Box code containing slashes.
    const isBoxPath = /^\/boxes\/[^/]+\/?$/.test(pathname);
    if (
      // biome-ignore lint/suspicious/noControlCharactersInRegex: The control-character range is an intentional path-safety check.
      /[\\\u0000-\u001f\u007f]/.test(decoded) ||
      /(?:^|\/)\.{1,2}(?:\/|$)/.test(decoded) ||
      (/%2f/i.test(pathname) && !isBoxPath)
    )
      return false;
    if (['/', '/zones', '/overview', '/labels', '/profile'].includes(pathname))
      return true;
    // The member-facing species page is available on every device, unlike Administration.
    if (parseMemberSpeciesPath(pathname) !== null) return true;
    if (
      /^\/shared-boxes(?:\/(?:accept|[a-f\d]{8}-[a-f\d]{4}-[a-f\d]{4}-[a-f\d]{4}-[a-f\d]{12}))?\/?$/i.test(
        pathname,
      )
    )
      return !url.search && !url.hash;
    if (pathname === '/exports') return isDesktopApp;
    if (isBoxPath) return true;
    if (
      /^\/(?:boxes\/global|bac)\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\/?$/i.test(
        pathname,
      )
    )
      return true;
    const idMatch = pathname.match(
      /^\/(?:bac\/(\d+)|zones\/(\d+)(?:\/(?:boxes|history))?)\/?$/,
    );
    if (idMatch) {
      const id = Number(idMatch[1] ?? idMatch[2]);
      return Number.isSafeInteger(id) && id > 0;
    }
    if (!isDesktopApp || !canUseAdmin) return false;
    return (
      pathname === '/administration' ||
      pathname === '/administration/' ||
      legacySpeciesAdminRedirect(pathname) !== null ||
      parseAdminSpeciesPath(pathname) !== null ||
      Object.values(ADMIN_SECTION_PATHS).some(
        (sectionPath) =>
          pathname === sectionPath || pathname === `${sectionPath}/`,
      )
    );
  } catch {
    return false;
  }
}

function getCurrentRoute(): RouteState {
  const path = window.location.pathname;

  // Keep the QR handoff pending until the authenticated organization is ready.
  const scanMatch = path.match(/^\/bac\/(\d+)\/?$/);
  const scanBoxValue =
    scanMatch?.[1] ??
    (path === '/'
      ? new URLSearchParams(window.location.search).get('scan_box')
      : null);
  if (scanBoxValue && /^\d+$/.test(scanBoxValue)) {
    const scanBoxId = Number(scanBoxValue);
    if (Number.isSafeInteger(scanBoxId) && scanBoxId > 0) {
      return { tab: 'pilotage', boxCode: null, boxId: null, scanBoxId };
    }
  }

  const scanGlobalValue =
    path.match(/^\/bac\/([^/]+)\/?$/)?.[1] ??
    (path === '/'
      ? new URLSearchParams(window.location.search).get('scan_global_box')
      : null);
  if (
    scanGlobalValue &&
    /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(
      scanGlobalValue,
    )
  ) {
    return {
      tab: 'pilotage',
      boxCode: null,
      boxId: null,
      scanGlobalBoxId: scanGlobalValue.toLowerCase(),
    };
  }

  // Two segments, so never an encoded Local ID (a code is one opaque segment).
  const globalBoxMatch = path.match(
    /^\/boxes\/global\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\/?$/i,
  );
  if (globalBoxMatch) {
    return {
      tab: 'pilotage',
      boxCode: null,
      boxId: null,
      globalBoxId: globalBoxMatch[1].toLowerCase(),
    };
  }

  if (path.startsWith('/boxes/')) {
    return {
      tab: 'pilotage',
      boxCode: decodeURIComponent(
        path.replace('/boxes/', '').replace(/\/$/, ''),
      ),
      boxId: null,
    };
  }

  // Member-facing species page, parented under Pilotage like a box detail page.
  const speciesRouteId = parseMemberSpeciesPath(path);
  if (speciesRouteId !== null) {
    return {
      tab: 'pilotage',
      boxCode: null,
      boxId: null,
      speciesId: speciesRouteId,
    };
  }

  if (path === '/zones') {
    return { tab: 'zones', boxCode: null, boxId: null };
  }

  if (path === '/overview') {
    return { tab: 'overview', boxCode: null, boxId: null };
  }

  if (path === '/labels') {
    return { tab: 'labels', boxCode: null, boxId: null };
  }

  const zoneHistoryMatch = path.match(/^\/zones\/(\d+)\/history\/?$/);
  if (zoneHistoryMatch) {
    const requestedDirection = new URLSearchParams(window.location.search).get(
      'direction',
    );
    const zoneHistoryDirection =
      requestedDirection === 'departure' ? 'departure' : 'arrival';
    return {
      tab: 'zones',
      boxCode: null,
      boxId: null,
      zoneId: Number(zoneHistoryMatch[1]),
      zoneHistory: true,
      zoneHistoryDirection,
    };
  }

  const zoneBoxesMatch = path.match(/^\/zones\/(\d+)\/boxes\/?$/);
  if (zoneBoxesMatch) {
    return {
      tab: 'zones',
      boxCode: null,
      boxId: null,
      zoneId: Number(zoneBoxesMatch[1]),
      zoneBoxes: true,
    };
  }

  const zoneMatch = path.match(/^\/zones\/(\d+)\/?$/);
  if (zoneMatch) {
    return {
      tab: 'zones',
      boxCode: null,
      boxId: null,
      zoneId: Number(zoneMatch[1]),
    };
  }

  if (path === '/exports') {
    return { tab: 'exports', boxCode: null, boxId: null };
  }

  if (path === '/administration' || path === '/administration/') {
    return {
      tab: 'admin',
      boxCode: null,
      boxId: null,
      adminSection: 'accounts',
    };
  }

  if (legacySpeciesAdminRedirect(path) !== null) {
    return {
      tab: 'admin',
      boxCode: null,
      boxId: null,
      adminSection: 'species',
    };
  }

  const adminSpecies = parseAdminSpeciesPath(path);
  if (adminSpecies) {
    return {
      tab: 'admin',
      boxCode: null,
      boxId: null,
      adminSection: 'species',
      adminSpecies,
    };
  }

  const adminSection = Object.entries(ADMIN_SECTION_PATHS).find(
    ([, sectionPath]) => path === sectionPath || path === `${sectionPath}/`,
  );
  if (adminSection) {
    return {
      tab: 'admin',
      boxCode: null,
      boxId: null,
      adminSection: adminSection[0] as AdminSectionKey,
    };
  }

  if (path === '/profile') {
    return { tab: 'profile', boxCode: null, boxId: null };
  }

  return { tab: 'pilotage', boxCode: null, boxId: null };
}
