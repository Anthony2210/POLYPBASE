import styles from './BoxPage.module.css';
import { LogIn, Pencil } from 'lucide-react';
import {
  lazy,
  Suspense,
  type FormEvent,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from 'react';

import { ApiError, ApiResourceCancelledError } from '../api/client';
import { getBoxStatusPresentation } from '../boxStatus';
import {
  getLanguageLocale,
  selectPluralForm,
  type Language,
  type PluralForms,
  type TranslationKey,
  type Translator,
} from '../i18n';
import type {
  DnaValidationMutation,
  MeasurementCorrectionHandle,
} from '../types';
import BoxLifecycleModal, {
  type BoxLifecycleAction,
  type BoxLifecycleSubmission,
} from './BoxLifecycleModal';

import type { BoxInsightTab } from './BoxInsights';
import type { ConfirmActionOptions } from './ConfirmActionModal';
import DetailBackButton from './DetailBackButton';
import BoxDetailsDialog from './BoxDetailsDialog';
import BoxHeader, { type BoxHeaderAction } from './BoxHeader';
import DnaValidationBadge from './DnaValidationBadge';
import MovementCorrectionEditor, {
  type MovementCorrectionRequest,
} from './MovementCorrectionEditor';
import { correctableHistoryMovements } from '../utils/boxMovementCorrection';
import type { BoxDetailsPayload } from '../utils/boxDetailsEdit';
import StepperButton from './StepperButton';
import type { RowActionMenuItem } from './RowActionMenu';
import Checkbox from './Checkbox';
import MeasurementSaveButton from './MeasurementSaveButton';
import MoveBoxModal from './MoveBoxModal';
import PageLoader from './PageLoader';
import { InlineError, LoadingState } from './states';
import PolypbaseIcon from './PolypbaseIcon';
import QuickCountButtons from './QuickCountButtons';
import QrLabelModal from './QrLabelModal';
import ReadingComment from './ReadingComment';
import SubcultureModal from './SubcultureModal';
import { useBoxModifications } from '../hooks/useBoxModifications';
import { useInactiveStatusRepairs } from '../hooks/useInactiveStatusRepairs';
import type {
  InactiveStatusRepairApplyPayload,
  InactiveStatusRepairEvent,
  InactiveStatusRepairReceipt,
} from '../utils/inactiveStatusRepair';
import {
  isRemovalReceipt,
  movementIsGone,
  isUnknownRemovalResult,
  removalKey,
  type MovementRemovalAttempt,
  type MovementRemovalPayload,
  type MovementRemovalReceipt,
} from '../utils/movementRemoval';
import InactiveStatusRepairDialog from './InactiveStatusRepairDialog';
import MovementRemovalDialog from './MovementRemovalDialog';
import MissedMovementDialog from './MissedMovementDialog';
import MissedRecordDialog from './MissedRecordDialog';
import type { MissedEntryKind } from './BoxDetailsHistory';
import { useMissingMeasurementWeeks } from '../hooks/useMissingMeasurementWeeks';
import { fillableWeeks } from '../utils/missedEntries';
import { useIsDesktopApp } from '../hooks/useIsDesktopApp';
import { useIsPhoneLayout } from '../hooks/useIsPhoneLayout';
import type {
  BiologicalMeasurement,
  BoxActivatePayload,
  BoxDeactivatePayload,
  BoxDetail,
  BoxItem,
  BoxLineage,
  BoxMovement,
  BoxMovementCorrectionPayload,
  BoxMovementInsertionPayload,
  BoxMovePayload,
  LineageGraph,
  PlannedWeekday,
  SubculturePayload,
  SubcultureResult,
  ThermalZone,
  UserProfile,
} from '../types';
import {
  getActiveOrganizationId,
  userCanWriteLabData,
  userHasAdminRole,
} from '../utils/profilePermissions';
import { boxSpeciesPageHref } from '../utils/speciesLinks';
import { isBoxLocationChangedError } from '../utils/boxErrors';
import {
  findMeasurementForWeek,
  formatMeasurementCount,
  getMeasurementEditorMode,
  getMeasurementAuthorBadge,
  getMeasurementErrorCode,
  getMeasurementFormValues,
  isCommentFromPreviousWeek,
  isMeasurementEditWindowExpired,
  isMeasurementPayloadUnchanged,
  isMeasurementWeekConflict,
  type MeasurementPayloadValues as MeasurementPayload,
} from '../utils/boxMeasurement';
import {
  formatDisplayCalendarDate,
  formatDisplayDate,
  parseIsoCalendarDate,
} from '../utils/dateFormat';
import { getErrorMessage } from '../utils/errors';

import { formatWeekdayName } from '../utils/weekday';
import {
  formatBiologicalSalinity,
  stepBiologicalSalinity,
} from '../utils/biologicalSalinity';
import { triggerHaptic } from '../utils/haptics';
import {
  getBoxInsightsLabels,
  getLabelPrintConfirmationCopy,
} from '../utils/presentationLabels';
import {
  buildQrLabelItem,
  getBoxQrImageUrl,
  getBoxScanUrl,
  type QrLabelItem,
} from '../utils/qrLabels';

const BoxInsights = lazy(() => import('./BoxInsights'));

// Biological buttons step by one while preserving the field's hundredths.
// The field starts on the control
// salinity of the box's zone -- the environment it is known to sit in -- and the
// technician overrides it when the refractometer disagrees. It stays empty while
// the zone has no salinity set, rather than storing a value nobody measured.
const SALINITY_STEP = 1;

type TFunction = Translator;
type ConfirmAction = (options: ConfirmActionOptions) => Promise<boolean>;

/** App's check and route for a save refused because the session ended. */
export type BoxPageSessionRecovery = {
  /** Whether a refusal means the session ended, as App decides for a page. */
  isSessionExpired: (error: unknown) => Promise<boolean>;
  /** Leaves the page for sign-in, with a return to it. */
  signInAgain: () => void;
};

const SESSION_EXPIRED = Symbol('session-expired');
/** A form's refusal: its message, or the ended session. */
type FormError = string | typeof SESSION_EXPIRED;

export default function BoxPage({
  box,
  zones,
  profile,
  language,
  qrLabelSelection,
  isLoading,
  onCreateMeasurement,
  isOperationCurrent,
  onUpdateMeasurement,
  onRefreshMeasurementState,
  onCorrectMovement,
  onRefreshMovementState,
  onInsertMovement,
  onReadRemovalBox,
  onMutateDnaValidation,
  onRefreshDnaValidation,
  onUpdatePlannedWeekday,
  onUpdateBoxDetails,
  onCreateSubculture,
  onMoveBox,
  onDeactivateBox,
  onReactivateBox,
  onRepairInactiveStatus,
  onRemoveMovement,
  onLoadLineageGraph,
  measurementPrefill,
  onMeasurementPrefillConsumed,
  onOpenBox,
  onOpenZone,
  onOpenSpecies,
  onAddQrLabel,
  onBack,
  onOpenQrLabelSelection,
  onConfirmPrintedLabels,
  confirmAction,
  sessionRecovery,
  t,
}: {
  box: BoxItem | BoxDetail | null;
  zones: ThermalZone[];
  profile: UserProfile | null;
  language: Language;
  qrLabelSelection: QrLabelItem[];
  isLoading: boolean;
  onCreateMeasurement: (
    boxId: number,
    payload: MeasurementPayload,
  ) => Promise<BiologicalMeasurement>;
  isOperationCurrent: () => boolean;
  onUpdateMeasurement: (
    boxId: number,
    measurementId: number,
    payload: MeasurementPayload,
  ) => Promise<BiologicalMeasurement>;
  onRefreshMeasurementState: (boxId: number) => Promise<BoxDetail>;
  onCorrectMovement: (
    boxId: number,
    movementId: number,
    payload: BoxMovementCorrectionPayload,
  ) => Promise<void>;
  onRefreshMovementState: (boxId: number) => Promise<BoxDetail>;
  /** Records a past movement; absent where none is offered. */
  onInsertMovement?: (
    boxId: number,
    payload: BoxMovementInsertionPayload,
  ) => Promise<BoxDetail>;
  /** Reads the box after a removal of unknown result; a locations failure never holds it back. */
  onReadRemovalBox: (boxId: number) => Promise<BoxDetail>;
  onMutateDnaValidation: (
    boxId: number,
    mutation: DnaValidationMutation,
  ) => Promise<void>;
  onRefreshDnaValidation: (boxId: number) => Promise<BoxDetail>;
  onUpdatePlannedWeekday: (
    boxId: number,
    plannedWeekday: PlannedWeekday | null,
  ) => Promise<void>;
  onUpdateBoxDetails: (
    boxId: number,
    payload: BoxDetailsPayload,
  ) => Promise<void>;
  onCreateSubculture: (
    boxId: number,
    payload: SubculturePayload,
  ) => Promise<SubcultureResult>;
  onMoveBox: (boxId: number, payload: BoxMovePayload) => Promise<BoxDetail>;
  onDeactivateBox: (
    boxId: number,
    payload: BoxDeactivatePayload,
  ) => Promise<void>;
  onReactivateBox: (
    boxId: number,
    payload: BoxActivatePayload,
  ) => Promise<void>;
  /** Applies a previewed inactive-status repair; absent where none is offered. */
  onRepairInactiveStatus?: (
    boxId: number,
    payload: InactiveStatusRepairApplyPayload,
  ) => Promise<InactiveStatusRepairReceipt>;
  /** Applies a previewed movement removal; absent where none is offered. */
  onRemoveMovement?: (
    boxId: number,
    movementId: number,
    payload: MovementRemovalPayload,
  ) => Promise<MovementRemovalReceipt>;
  onLoadLineageGraph: (boxId: number) => Promise<LineageGraph>;
  measurementPrefill: MeasurementCorrectionHandle | null;
  onMeasurementPrefillConsumed: () => void;
  onOpenBox: (boxId: number, globalCode: string) => void;
  onOpenZone: (zoneId: number) => void;
  /** Opens the species page; the link shows only when the user may open it. */
  onOpenSpecies?: (speciesId: number) => void;
  onAddQrLabel: (label: QrLabelItem) => void;
  onBack: () => void;
  onOpenQrLabelSelection: () => void;
  onConfirmPrintedLabels: (
    boxIds: number[],
    requestId: string,
  ) => Promise<boolean>;
  confirmAction: ConfirmAction;
  /** Without it, a refused save always reads as a refusal of the account. */
  sessionRecovery?: BoxPageSessionRecovery;
  t: TFunction;
}) {
  const operationLifetimeRef = useRef(true);
  // biome-ignore lint/correctness/useExhaustiveDependencies: The lifetime is scoped to the box identity.
  useLayoutEffect(() => {
    operationLifetimeRef.current = true;
    return () => {
      operationLifetimeRef.current = false;
    };
  }, [box?.id]);
  const defaultSalinity = getDefaultMeasurementSalinity(box, zones);
  const [form, setForm] = useState<
    ReturnType<typeof getInitialMeasurementForm>
  >(() => getInitialMeasurementForm(defaultSalinity));
  const [isSaving, setIsSaving] = useState(false);
  const isDesktopApp = useIsDesktopApp();
  const isPhoneLayout = useIsPhoneLayout();

  const [movementCorrectionRequest, setMovementCorrectionRequest] =
    useState<MovementCorrectionRequest | null>(null);
  const [lineageGraph, setLineageGraph] = useState<LineageGraph | null>(null);
  const [isLineageGraphLoading, setIsLineageGraphLoading] = useState(false);
  const [lineageGraphError, setLineageGraphError] = useState<string | null>(
    null,
  );
  const lineageRequestGenerationRef = useRef(0);
  const lineageRequestPendingRef = useRef(false);
  // biome-ignore lint/correctness/useExhaustiveDependencies: A box change invalidates any in-flight lineage request.
  useEffect(
    () => () => {
      lineageRequestGenerationRef.current += 1;
      lineageRequestPendingRef.current = false;
    },
    [box?.id],
  );
  const [isMoveOpen, setIsMoveOpen] = useState(false);
  const [isSavingMove, setIsSavingMove] = useState(false);
  const [isChangingBoxStatus, setIsChangingBoxStatus] = useState(false);
  const [lifecycleAction, setLifecycleAction] =
    useState<BoxLifecycleAction | null>(null);
  const [moveError, setMoveError] = useState<FormError | null>(null);
  const [statusError, setStatusError] = useState<string | null>(null);
  const [isSubcultureOpen, setIsSubcultureOpen] = useState(false);
  const [isSavingSubculture, setIsSavingSubculture] = useState(false);
  const [isQrLabelOpen, setIsQrLabelOpen] = useState(false);
  const [isDetailsDialogOpen, setIsDetailsDialogOpen] = useState(false);
  const [saveError, setSaveError] = useState<FormError | null>(null);
  const [editingMeasurementId, setEditingMeasurementId] = useState<
    number | null
  >(null);
  const [isMeasurementEditorOpen, setIsMeasurementEditorOpen] = useState(false);
  // Set while the form holds values brought over from the history, so the save
  // button can say "correct" rather than "record": the technician is fixing an
  // existing measurement, not adding one.
  const [isCorrectingFromHistory, setIsCorrectingFromHistory] = useState(false);
  const [subcultureError, setSubcultureError] = useState<FormError | null>(
    null,
  );
  const [subcultureSuccess, setSubcultureSuccess] =
    useState<SubcultureResult | null>(null);
  const [activeInsightTab, setActiveInsightTab] =
    useState<BoxInsightTab>('chart');
  const [modificationsRefreshToken, setModificationsRefreshToken] = useState(0);
  const [measurementReferenceDate, setMeasurementReferenceDate] =
    useState(getTodayDateValue);
  const measurements = box ? getMeasurementHistory(box) : [];
  // A transferred box keeps a read-only history; Django refuses every write.
  const isBoxTransferred = box?.status === 'transferred';
  const activeOrganizationId = getActiveOrganizationId(profile);
  const canWriteLabData =
    box && !isBoxTransferred
      ? userCanWriteLabData(profile, box.organization.id)
      : false;
  // Admins and lab technicians can read box modifications even on inactive or transferred boxes.
  const canViewModifications =
    box != null &&
    activeOrganizationId === box.organization.id &&
    userCanWriteLabData(profile, box.organization.id);
  const modifications = useBoxModifications({
    boxId: box?.id,
    organizationId: activeOrganizationId,
    enabled: canViewModifications,
    refreshToken: modificationsRefreshToken,
  });
  const showModificationsTab =
    canViewModifications && modifications.totalCount > 0;
  // The interface offers repairs to Admins on desktop only; Django rechecks the Admin.
  const canRepairInactiveStatus =
    box != null &&
    isDesktopApp &&
    !isBoxTransferred &&
    onRepairInactiveStatus != null &&
    activeOrganizationId === box.organization.id &&
    userHasAdminRole(profile, box.organization.id);
  const [repairRefreshToken, setRepairRefreshToken] = useState(0);
  const repairHistoryKey = box && 'movements' in box ? box.movements : box?.id;
  const repairRefreshKey = useMemo(
    () => ({ repairHistoryKey, repairRefreshToken }),
    [repairHistoryKey, repairRefreshToken],
  );
  const inactiveStatusRepairs = useInactiveStatusRepairs(
    box?.id,
    canRepairInactiveStatus && activeInsightTab === 'details',
    repairRefreshKey,
  );
  const [repairRequest, setRepairRequest] = useState<{
    boxId: number;
    organizationId: number;
    event: InactiveStatusRepairEvent;
  } | null>(null);
  const [repairSaved, setRepairSaved] = useState<number | null>(null);
  // The interface offers removal to Admins on desktop only; Django rechecks the Admin.
  const canRemoveMovement =
    box != null &&
    isDesktopApp &&
    !isBoxTransferred &&
    onRemoveMovement != null &&
    activeOrganizationId === box.organization.id &&
    userHasAdminRole(profile, box.organization.id);
  const [removalRequest, setRemovalRequest] = useState<{
    boxId: number;
    organizationId: number;
    movementId: number;
  } | null>(null);
  const [removalSaved, setRemovalSaved] = useState<number | null>(null);
  // Removal requests sent without a known result, per institution, box and
  // movement, so a reopened dialog retries the very same request. Each is kept
  // before it is sent and forgotten only once settled. Memory only.
  const pendingRemovals = useRef(new Map<string, MovementRemovalAttempt>());
  // The box sheet, not the dialog, completes a removal: its answer may arrive
  // after the dialog unmounted (a narrower window, another box).
  const currentRemoval = useRef(removalRequest);
  currentRemoval.current = removalRequest;
  const removalDialogShown = useRef(false);
  removalDialogShown.current = Boolean(
    removalRequest &&
      canRemoveMovement &&
      removalRequest.boxId === box?.id &&
      removalRequest.organizationId === box?.organization.id,
  );
  /**
   * Completes a confirmed removal once, only while it is still the open
   * request: a late answer never closes another request or speaks on another box.
   */
  function completeRemoval(request: NonNullable<typeof removalRequest>) {
    const current = currentRemoval.current;
    if (!current || removalKey(current) !== removalKey(request)) return;
    currentRemoval.current = null;
    const dialogWasOpen = removalDialogShown.current;
    setRemovalRequest(null);
    setRemovalSaved(request.boxId);
    setModificationsRefreshToken((value) => value + 1);
    setRepairRefreshToken((value) => value + 1);
    // The removed row and its menu leave the list: focus the Details tab.
    if (dialogWasOpen)
      requestAnimationFrame(() =>
        insightsSectionRef.current
          ?.querySelector<HTMLElement>('[role="tab"][aria-selected="true"]')
          ?.focus(),
      );
  }
  // Moving a movement to another week is offered to Admins on desktop only;
  // Django rechecks the Admin under the box lock.
  const canMoveToAnotherWeek =
    box != null &&
    isDesktopApp &&
    !isBoxTransferred &&
    activeOrganizationId === box.organization.id &&
    userHasAdminRole(profile, box.organization.id);
  const insightsSectionRef = useRef<HTMLElement>(null);
  // Missed entries: the server says which weeks this user may fill and
  // whether a past movement is allowed; a week older than the technician
  // window and every past movement stay on desktop.
  const boxRecordsKey =
    box && 'biological_measurements' in box
      ? box.biological_measurements
      : null;
  const boxMovementsKey = box && 'movements' in box ? box.movements : null;
  const missingWeeksKey = useMemo(
    () => ({ boxRecordsKey, boxMovementsKey }),
    [boxRecordsKey, boxMovementsKey],
  );
  const missingWeeks = useMissingMeasurementWeeks(
    box?.id,
    box != null &&
      'biological_measurements' in box &&
      canWriteLabData &&
      activeOrganizationId === box.organization.id &&
      activeInsightTab === 'details',
    missingWeeksKey,
  );
  const missedWeeks = fillableWeeks(missingWeeks, isDesktopApp);
  const canInsertMovement =
    box != null &&
    'can_insert_movement' in box &&
    box.can_insert_movement === true &&
    isDesktopApp &&
    onInsertMovement != null &&
    activeOrganizationId === box.organization.id;
  // Shown once the weeks answer arrives, so the button does not turn from a
  // direct movement into a menu under the pointer.
  const missedEntryKinds: MissedEntryKind[] = missingWeeks
    ? [
        ...(missedWeeks.length ? (['record'] as const) : []),
        ...(canInsertMovement ? (['move'] as const) : []),
      ]
    : [];
  const [missedEntry, setMissedEntry] = useState<{
    kind: MissedEntryKind;
    boxId: number;
    organizationId: number;
    /** The Mondays offered; every fillable week when opened from the button. */
    weeks: readonly string[];
    /**
     * The server's day when the dialog opened. Kept here so the refetch that
     * follows a save, or another change, does not unmount the open dialog.
     */
    referenceDate: string | null;
    returnFocus: HTMLButtonElement;
  } | null>(null);
  const [missedEntrySaved, setMissedEntrySaved] = useState<{
    boxId: number;
    key: 'missedRecordSaved' | 'missedMovementSaved' | 'missedMovementAdvanced';
  } | null>(null);
  function openMissedEntry(
    kind: MissedEntryKind,
    weeks: readonly string[],
    returnFocus: HTMLButtonElement,
  ) {
    if (!box) return;
    setMissedEntrySaved(null);
    setMissedEntry({
      kind,
      boxId: box.id,
      organizationId: box.organization.id,
      weeks,
      referenceDate: missingWeeks?.reference_date ?? null,
      returnFocus,
    });
  }
  function closeMissedEntry(saved: boolean) {
    const request = missedEntry;
    setMissedEntry(null);
    if (!request) return;
    requestAnimationFrame(() => {
      // A filled gap leaves the list with its button: focus the Details tab.
      const target =
        !saved && request.returnFocus.isConnected
          ? request.returnFocus
          : insightsSectionRef.current?.querySelector<HTMLElement>(
              '[role="tab"][aria-selected="true"]',
            );
      target?.focus();
    });
  }
  function completeMissedEntry(
    key: 'missedRecordSaved' | 'missedMovementSaved' | 'missedMovementAdvanced',
  ) {
    if (!box) return;
    setMissedEntrySaved({ boxId: box.id, key });
    setModificationsRefreshToken((value) => value + 1);
    setRepairRefreshToken((value) => value + 1);
    closeMissedEntry(true);
  }
  const canCreateMeasurement =
    box && 'can_create_measurement' in box ? box.can_create_measurement : false;
  const isBoxActive = box?.status === 'active';
  const weeklyMeasurement = findMeasurementForWeek(
    measurements,
    measurementReferenceDate,
  );
  const measurementEditorMode = getMeasurementEditorMode({
    measurement: weeklyMeasurement,
    canCreateMeasurement,
  });
  const editingMeasurement =
    editingMeasurementId == null
      ? null
      : (measurements.find(
          (measurement) => measurement.id === editingMeasurementId,
        ) ?? null);
  const canShowMeasurementForm =
    measurementEditorMode === 'create' ||
    (isMeasurementEditorOpen && Boolean(editingMeasurement?.can_edit));
  const isMeasurementFormLocked =
    editingMeasurementId != null && !editingMeasurement?.can_edit;
  // The draft is compared with the persisted measurement through the same
  // normalization the save payload applies, so an untouched form cannot be
  // saved again. This is frontend protection only: the server still decides
  // whether the measurement may be edited at all.
  const persistedMeasurementPayload = editingMeasurement
    ? buildMeasurementPayload(getMeasurementFormValues(editingMeasurement))
    : null;
  const draftMeasurementPayload =
    parsePositiveInteger(form.polypCount) != null &&
    parsePositiveInteger(form.ephyraeCount) != null
      ? buildMeasurementPayload(form)
      : null;
  const isMeasurementDraftUnchanged =
    persistedMeasurementPayload != null &&
    draftMeasurementPayload != null &&
    isMeasurementPayloadUnchanged(
      persistedMeasurementPayload,
      draftMeasurementPayload,
    );
  const showWeeklyMeasurementSummary =
    Boolean(weeklyMeasurement) &&
    (!isMeasurementEditorOpen || !editingMeasurement?.can_edit);
  const isMeasurementEditorExpanded =
    Boolean(weeklyMeasurement) &&
    isMeasurementEditorOpen &&
    Boolean(editingMeasurement?.can_edit);

  useEffect(() => {
    const refreshDate = () => setMeasurementReferenceDate(getTodayDateValue());
    window.addEventListener('focus', refreshDate);
    const interval = window.setInterval(refreshDate, 60_000);
    return () => {
      window.removeEventListener('focus', refreshDate);
      window.clearInterval(interval);
    };
  }, []);

  // biome-ignore lint/correctness/useExhaustiveDependencies: Refresh once per box, weekly record and deadline, not on callback identity changes.
  useEffect(() => {
    if (
      !box ||
      !weeklyMeasurement?.can_edit ||
      !weeklyMeasurement.edit_deadline
    ) {
      return;
    }
    const delay =
      Date.parse(weeklyMeasurement.edit_deadline) - Date.now() + 100;
    const timeout = window.setTimeout(
      () =>
        void onRefreshMeasurementState(box.id).catch(() => {
          // A failed capability refresh must not produce an unhandled rejection.
        }),
      Math.max(0, delay),
    );
    return () => window.clearTimeout(timeout);
  }, [
    box?.id,
    weeklyMeasurement?.id,
    weeklyMeasurement?.can_edit,
    weeklyMeasurement?.edit_deadline,
  ]);

  // biome-ignore lint/correctness/useExhaustiveDependencies: Only changing boxes may reset the whole draft.
  useEffect(() => {
    setForm(getInitialMeasurementForm(defaultSalinity));

    setLineageGraph(null);
    setIsLineageGraphLoading(false);
    setLineageGraphError(null);
    setIsMoveOpen(false);
    setIsSavingMove(false);
    setIsChangingBoxStatus(false);
    setLifecycleAction(null);
    setMoveError(null);
    setStatusError(null);
    setIsSubcultureOpen(false);
    setIsQrLabelOpen(false);
    setIsDetailsDialogOpen(false);
    setSaveError(null);
    setEditingMeasurementId(null);
    setIsMeasurementEditorOpen(false);
    setMeasurementReferenceDate(getTodayDateValue());
    setSubcultureError(null);
    setSubcultureSuccess(null);
    setActiveInsightTab('chart');
    setModificationsRefreshToken(0);
    setIsCorrectingFromHistory(false);
  }, [box?.id]);

  useEffect(() => {
    if (activeInsightTab === 'modifications' && !showModificationsTab) {
      setActiveInsightTab('chart');
    }
  }, [activeInsightTab, showModificationsTab]);

  // biome-ignore lint/correctness/useExhaustiveDependencies: Refreshing the same weekly record must not overwrite a draft.
  useEffect(() => {
    if (isCorrectingFromHistory) return;

    if (!isMeasurementEditorOpen) {
      setEditingMeasurementId(null);
      if (measurementEditorMode === 'create') {
        setForm(
          getInitialMeasurementForm(defaultSalinity, measurementReferenceDate),
        );
      }
      return;
    }

    if (weeklyMeasurement?.can_edit) {
      setForm(getMeasurementFormValues(weeklyMeasurement));
      setEditingMeasurementId(weeklyMeasurement.id);
      return;
    }

    setEditingMeasurementId(null);
    setIsMeasurementEditorOpen(false);
  }, [
    box?.id,
    defaultSalinity,
    isCorrectingFromHistory,
    isMeasurementEditorOpen,
    measurementEditorMode,
    measurementReferenceDate,
    weeklyMeasurement?.id,
    weeklyMeasurement?.can_edit,
  ]);

  // biome-ignore lint/correctness/useExhaustiveDependencies: Only a change in record identity or edit capability may close the editor.
  useEffect(() => {
    if (!isMeasurementEditorOpen || editingMeasurementId == null) return;
    if (editingMeasurement?.can_edit) return;

    if (editingMeasurement) {
      setForm(getMeasurementFormValues(editingMeasurement));
    }
    setEditingMeasurementId(null);
    setIsCorrectingFromHistory(false);
    setIsMeasurementEditorOpen(false);
  }, [
    editingMeasurement?.id,
    editingMeasurement?.can_edit,
    editingMeasurementId,
    isMeasurementEditorOpen,
  ]);

  // The history sends the user here to correct a measurement: fill the form
  // with what was recorded. Declared after the reset above so it runs last and
  // its values survive the box change. Keeping the original date matters: the
  // API stores one measurement per box and week, so saving corrects that
  // measurement instead of adding a second one for the week.
  // biome-ignore lint/correctness/useExhaustiveDependencies: The history selection drives prefilling, not the consume callback identity.
  useEffect(() => {
    if (!measurementPrefill || !box || measurementPrefill.box_id !== box.id)
      return;
    // The box sheet's history supplies the server-computed correction capability.
    // Wait for it instead of dropping the correction while detail is loading.
    if (!('biological_measurements' in box)) return;

    const target = measurements.find(
      (measurement) => measurement.id === measurementPrefill.id,
    );
    onMeasurementPrefillConsumed();
    if (!target?.can_edit || !parseIsoCalendarDate(target.measured_on)) return;

    setMeasurementReferenceDate(target.measured_on);
    setForm(getMeasurementFormValues(target));
    setEditingMeasurementId(target.id);
    setIsCorrectingFromHistory(true);
    setIsMeasurementEditorOpen(true);
  }, [measurementPrefill, box, measurements]);

  // The zones can finish loading after the sheet is open, and the box can be
  // moved to another zone: seed the salinity once its control value is known.
  // Only an untouched field is filled, so this never overwrites a reading the
  // technician typed, nor the value loaded when correcting a past measurement.
  useEffect(() => {
    if (
      measurementPrefill?.box_id === box?.id ||
      editingMeasurementId != null ||
      !defaultSalinity
    )
      return;
    setForm((current) =>
      current.salinity ? current : { ...current, salinity: defaultSalinity },
    );
  }, [box?.id, defaultSalinity, editingMeasurementId, measurementPrefill]);

  // biome-ignore lint/correctness/useExhaustiveDependencies: Opening the tab drives lineage loading, not the loader's identity.
  useEffect(() => {
    if (
      activeInsightTab !== 'lineage' ||
      !box?.id ||
      lineageGraph ||
      lineageGraphError
    )
      return;
    void handleLoadLineageGraph();
  }, [activeInsightTab, box?.id, lineageGraph, lineageGraphError]);

  const back = <DetailBackButton label={t('back')} onBack={onBack} />;

  if (isLoading) {
    return (
      <section className={`box-page ${styles.root}`}>
        {back}
        <PageLoader variant="box" label={t('boxSheet')} />
      </section>
    );
  }

  if (!box) {
    return (
      <section className={`box-page empty-box-state ${styles.root}`}>
        {back}
        <h2>{t('boxNotFound')}</h2>
        <p>{t('boxNotFoundText')}</p>
      </section>
    );
  }

  // The record whose date and counts the summary card shows. Its comment is
  // emphasized; an older record's comment stays neutral and keeps its date.
  const summaryRecord =
    weeklyMeasurement && showWeeklyMeasurementSummary
      ? weeklyMeasurement
      : box.latest_measurement;
  const lastComment = getLastComment(measurements, summaryRecord);
  // Without a comment, the card says nothing once the whole history is
  // known; a partial history keeps the no-comment text, which is not certain.
  const isHistoryComplete = 'biological_measurements' in box;
  // The card always says who made the record. Without a comment, its known
  // author stands alone after the separator; a partial history keeps the
  // no-comment text and names the author after the date.
  const summaryAuthor = getMeasurementAuthorBadge(summaryRecord);
  const showsComment =
    Boolean(lastComment) || !isHistoryComplete || Boolean(summaryAuthor);
  const headingAuthor =
    lastComment?.isFromSummaryRecord || (!lastComment && isHistoryComplete)
      ? null
      : summaryAuthor;
  // A comment of the week just before must be seen before this week's
  // record: once the record of the week exists, the card is unchanged.
  const isRecentComment =
    isHistoryComplete &&
    isCommentFromPreviousWeek({
      referenceDate: measurementReferenceDate,
      weeklyMeasurement,
      commentRecord: lastComment?.record,
    });
  const qr =
    !['inactive', 'transferred'].includes(box.status) && 'qr_image_url' in box
      ? { imageUrl: getBoxQrImageUrl(box), scanUrl: getBoxScanUrl(box) }
      : null;
  const lineage = getBoxLineage(box);
  const currentZone = getCurrentThermalZone(box, zones);
  const correctableMovementIds = canWriteLabData
    ? correctableHistoryMovements(box, {
        anotherWeek: canMoveToAnotherWeek,
      }).map((movement) => movement.id)
    : undefined;

  const speciesHref = onOpenSpecies
    ? boxSpeciesPageHref(box.species.id, profile)
    : null;

  const statusPresentation = getBoxStatusPresentation(box.status, language);
  const canChangeBoxStatus = userCanArchiveBox(profile, box.organization.id);
  const canShowStatusButton =
    canChangeBoxStatus && ['active', 'inactive'].includes(box.status);
  // The interface hides the editor for non-admins; Django still rejects a 403.
  const canEditPlannedWeekday =
    !isBoxTransferred &&
    getActiveOrganizationId(profile) === box.organization.id &&
    userHasAdminRole(profile, box.organization.id);
  const weekdayLocale = getLanguageLocale(language);
  const plannedWeekday = box.planned_weekday ?? null;
  const plannedWeekdayValue =
    plannedWeekday == null
      ? t('plannedWeekdayValueNone')
      : formatWeekdayName(plannedWeekday, weekdayLocale);
  // Django's capability decides; a transferred box always reads false.
  const canEditDetails =
    !isBoxTransferred &&
    'can_edit_details' in box &&
    box.can_edit_details === true;
  type BoxAction = BoxHeaderAction;
  const boxActions: RowActionMenuItem<BoxAction>[] = [
    ...(qr && canWriteLabData
      ? [{ action: 'qr' as const, label: t('qrLabelTitle') }]
      : []),
    ...(canWriteLabData && isBoxActive
      ? [
          { action: 'move' as const, label: t('moveAction') },
          { action: 'subculture' as const, label: t('subcultureAction') },
        ]
      : []),
    ...(canEditDetails
      ? [{ action: 'details' as const, label: t('boxInfoEditAction') }]
      : []),
    ...(canShowStatusButton
      ? [
          {
            action: 'tracking' as const,
            label: isChangingBoxStatus
              ? t('saving')
              : t(isBoxActive ? 'boxArchiveAction' : 'boxActivateAction'),
            disabled: isChangingBoxStatus,
          },
        ]
      : []),
  ];
  function dispatchBoxAction(action: BoxAction) {
    const item = boxActions.find((candidate) => candidate.action === action);
    if (!item || item.disabled) return;
    if (action === 'qr') setIsQrLabelOpen(true);
    else if (action === 'move') setIsMoveOpen(true);
    else if (action === 'details') setIsDetailsDialogOpen(true);
    else if (action === 'subculture') {
      setSubcultureError(null);
      setIsSubcultureOpen(true);
    } else {
      setStatusError(null);
      setLifecycleAction(isBoxActive ? 'deactivate' : 'reactivate');
    }
  }

  /**
   * A 401 or 403 may only mean the session ended: App checks the profile
   * before the form reads it as a refusal of the account.
   */
  async function describeSaveError(
    error: unknown,
    describe: (error: unknown) => string,
  ): Promise<FormError> {
    if (
      sessionRecovery &&
      error instanceof ApiError &&
      (error.status === 401 || error.status === 403) &&
      (await sessionRecovery.isSessionExpired(error))
    )
      return SESSION_EXPIRED;
    return describe(error);
  }

  /** The form keeps what was typed; signing in again leaves the page. */
  function renderSessionExpired(className?: string) {
    return (
      <InlineError
        compact
        className={className}
        icon={<LogIn size={20} />}
        title={t('commonSessionExpiredTitle')}
        message={t('commonSessionExpiredUnsaved')}
        retryLabel={t('commonSessionExpiredAction')}
        onRetry={sessionRecovery?.signInAgain}
      />
    );
  }

  async function saveMeasurement(): Promise<boolean> {
    if (!box || isSaving) return false;

    const targetMeasurement =
      editingMeasurementId == null
        ? null
        : (measurements.find(
            (measurement) => measurement.id === editingMeasurementId,
          ) ?? null);
    if (
      (targetMeasurement && !targetMeasurement.can_edit) ||
      (!targetMeasurement && measurementEditorMode !== 'create')
    ) {
      return false;
    }

    if (editingMeasurementId != null && isMeasurementDraftUnchanged)
      return false;

    if (!form.polypCount.trim() || !form.ephyraeCount.trim()) {
      setSaveError(t('measurementCountsRequired'));
      return false;
    }

    if (
      parsePositiveInteger(form.polypCount) == null ||
      parsePositiveInteger(form.ephyraeCount) == null
    ) {
      setSaveError(t('measurementCountsInvalid'));
      return false;
    }

    setIsSaving(true);
    setSaveError(null);

    const payload = buildMeasurementPayload(form);

    try {
      const wasEditing = editingMeasurementId != null;
      if (editingMeasurementId != null) {
        await onUpdateMeasurement(box.id, editingMeasurementId, payload);
      } else {
        await onCreateMeasurement(box.id, payload);
      }
      if (!operationLifetimeRef.current || !isOperationCurrent()) return false;
      if (wasEditing) {
        setModificationsRefreshToken((value) => value + 1);
      }
      setEditingMeasurementId(null);
      setIsCorrectingFromHistory(false);
      setIsMeasurementEditorOpen(false);
      triggerHaptic([12, 28, 12]);
      return true;
    } catch (requestError) {
      if (
        !operationLifetimeRef.current ||
        !isOperationCurrent() ||
        requestError instanceof ApiResourceCancelledError
      )
        return false;
      const message = await describeSaveError(requestError, (error) =>
        getMeasurementSaveError(error, t),
      );
      if (!operationLifetimeRef.current || !isOperationCurrent()) return false;
      setSaveError(message);
      return false;
    } finally {
      if (operationLifetimeRef.current && isOperationCurrent())
        setIsSaving(false);
    }
  }

  function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!isDesktopApp) return;
    void saveMeasurement();
  }

  function openWeeklyMeasurementEditor() {
    if (!weeklyMeasurement?.can_edit) return;
    setForm(getMeasurementFormValues(weeklyMeasurement));
    setEditingMeasurementId(weeklyMeasurement.id);
    setIsCorrectingFromHistory(false);
    setSaveError(null);
    setIsMeasurementEditorOpen(true);
  }

  function cancelMeasurementEdit() {
    if (editingMeasurement) {
      setForm(getMeasurementFormValues(editingMeasurement));
    }
    setEditingMeasurementId(null);
    setIsCorrectingFromHistory(false);
    setSaveError(null);
    setIsMeasurementEditorOpen(false);
  }

  async function handleSubculture(payload: SubculturePayload) {
    if (!box || isSavingSubculture) return;
    const confirmed = await confirmAction({
      title: t('confirmSubcultureTitle'),
      message: t('confirmSubcultureMessage'),
      confirmLabel: t('confirmSubcultureAction'),
      cancelLabel: t('cancel'),
      variant: 'warning',
      details: [
        { label: t('confirmDetailParentBox'), value: box.global_code },
        {
          label: t('commonSpecies'),
          value: box.species.scientific_name,
        },
        { label: t('confirmDetailChildren'), value: payload.children.length },
      ],
    });
    if (!confirmed || !operationLifetimeRef.current || !isOperationCurrent())
      return;

    setIsSavingSubculture(true);
    setSubcultureError(null);

    let result: SubcultureResult;
    try {
      result = await onCreateSubculture(box.id, payload);
      if (!operationLifetimeRef.current || !isOperationCurrent()) return;
      setSubcultureSuccess(result);
      setIsSubcultureOpen(false);
    } catch (requestError) {
      if (
        !operationLifetimeRef.current ||
        !isOperationCurrent() ||
        requestError instanceof ApiResourceCancelledError
      )
        return;
      const message = await describeSaveError(requestError, (error) =>
        getSubcultureSaveError(error, t),
      );
      if (!operationLifetimeRef.current || !isOperationCurrent()) return;
      setSubcultureError(message);
      return;
    } finally {
      if (operationLifetimeRef.current && isOperationCurrent())
        setIsSavingSubculture(false);
    }

    // Subculture is already committed; the optional lifecycle operation is separate.
    if (
      result.parent_polyp_count_after === 0 &&
      result.allocated_polyp_count !== null &&
      result.allocations.length > 0 &&
      result.allocations.every(
        (allocation) => allocation.allocated_polyps !== null,
      ) &&
      canChangeBoxStatus
    ) {
      const deactivate = await confirmAction({
        title: t('subcultureDeactivateParentTitle'),
        message: t('subcultureDeactivateParentMessage'),
        confirmLabel: t('boxArchiveAction'),
        cancelLabel: t('subcultureKeepParentActive'),
        details: [
          { label: t('confirmDetailParentBox'), value: box.global_code },
        ],
      });
      if (deactivate && operationLifetimeRef.current && isOperationCurrent()) {
        setStatusError(null);
        setLifecycleAction('deactivate');
      }
    }
  }

  async function handleMove(payload: BoxMovePayload) {
    if (!box || isSavingMove) return;
    const targetZone =
      zones.find((zone) => zone.id === payload.thermal_zone_id) ?? null;
    const confirmed = await confirmAction({
      title: t('confirmMoveTitle'),
      message: t('confirmMoveMessage'),
      confirmLabel: t('moveAction'),
      cancelLabel: t('cancel'),
      details: [
        { label: t('commonBox'), value: box.global_code },
        {
          label: t('commonCurrentLocation'),
          value: currentZone?.name ?? '-',
        },
        {
          label: t('confirmDetailTargetLocation'),
          value: targetZone?.name ?? '-',
        },
      ],
    });
    if (!confirmed || !operationLifetimeRef.current || !isOperationCurrent())
      return;

    setIsSavingMove(true);
    setMoveError(null);

    try {
      await onMoveBox(box.id, payload);
      if (!operationLifetimeRef.current || !isOperationCurrent()) return;
      setIsMoveOpen(false);
    } catch (requestError) {
      if (
        !operationLifetimeRef.current ||
        !isOperationCurrent() ||
        requestError instanceof ApiResourceCancelledError
      )
        return;
      const message = await describeSaveError(requestError, (error) =>
        getMoveSaveError(error, t),
      );
      if (!operationLifetimeRef.current || !isOperationCurrent()) return;
      setMoveError(message);
    } finally {
      if (operationLifetimeRef.current && isOperationCurrent())
        setIsSavingMove(false);
    }
  }

  async function handleLifecycleSubmit(submission: BoxLifecycleSubmission) {
    if (!box || isChangingBoxStatus) return;
    setIsChangingBoxStatus(true);
    setStatusError(null);

    try {
      if (submission.action === 'reactivate') {
        await onReactivateBox(box.id, submission.payload);
      } else if (submission.action === 'deactivate') {
        await onDeactivateBox(box.id, submission.payload);
      }
      if (!operationLifetimeRef.current || !isOperationCurrent()) return;
      setLifecycleAction(null);
    } catch (requestError) {
      if (
        !operationLifetimeRef.current ||
        !isOperationCurrent() ||
        requestError instanceof ApiResourceCancelledError
      )
        return;
      if (requestError instanceof ApiError && requestError.status === 403) {
        setStatusError(
          t(
            submission.action === 'reactivate'
              ? 'boxActivateForbidden'
              : 'boxArchiveForbidden',
          ),
        );
      } else {
        setStatusError(getErrorMessage(requestError));
      }
    } finally {
      if (operationLifetimeRef.current && isOperationCurrent())
        setIsChangingBoxStatus(false);
    }
  }

  async function handleUpdateBoxDetails(
    boxId: number,
    payload: BoxDetailsPayload,
  ) {
    await onUpdateBoxDetails(boxId, payload);
    if (operationLifetimeRef.current && isOperationCurrent()) {
      setModificationsRefreshToken((value) => value + 1);
    }
  }

  async function handleMutateDnaValidation(
    boxId: number,
    mutation: DnaValidationMutation,
  ) {
    await onMutateDnaValidation(boxId, mutation);
    if (operationLifetimeRef.current && isOperationCurrent()) {
      setModificationsRefreshToken((value) => value + 1);
    }
  }

  async function handleRefreshDnaValidation(boxId: number) {
    const detail = await onRefreshDnaValidation(boxId);
    if (operationLifetimeRef.current && isOperationCurrent()) {
      setModificationsRefreshToken((value) => value + 1);
    }
    return detail;
  }

  async function handleLoadLineageGraph() {
    if (!box || lineageRequestPendingRef.current) return;
    const generation = ++lineageRequestGenerationRef.current;
    const isCurrent = () =>
      generation === lineageRequestGenerationRef.current &&
      isOperationCurrent();
    lineageRequestPendingRef.current = true;
    setLineageGraph(null);
    setIsLineageGraphLoading(true);
    setLineageGraphError(null);

    try {
      const graph = await onLoadLineageGraph(box.id);
      if (isCurrent()) setLineageGraph(graph);
    } catch (requestError) {
      if (isCurrent() && !(requestError instanceof ApiResourceCancelledError)) {
        setLineageGraphError(getErrorMessage(requestError));
      }
    } finally {
      if (isCurrent()) {
        lineageRequestPendingRef.current = false;
        setIsLineageGraphLoading(false);
      }
    }
  }

  return (
    <section
      className={`box-page ${styles.root}${canWriteLabData ? '' : ' is-read-only'}`}
    >
      {back}

      <BoxHeader
        layout={isDesktopApp ? 'desktop' : isPhoneLayout ? 'phone' : 'tablet'}
        code={box.global_code}
        speciesName={box.species.scientific_name}
        speciesHref={speciesHref}
        onOpenSpecies={
          onOpenSpecies ? () => onOpenSpecies(box.species.id) : undefined
        }
        statusTone={statusPresentation.tone}
        statusLabel={
          box.status === 'active'
            ? t('boxHeaderTrackingActive')
            : statusPresentation.label
        }
        dnaBadge={
          'dna_validation' in box ? (
            <DnaValidationBadge
              validation={box.dna_validation}
              canEdit={box.can_edit_dna_validation === true}
              onMutate={(mutation) =>
                handleMutateDnaValidation(box.id, mutation)
              }
              onReload={() => handleRefreshDnaValidation(box.id)}
              isOperationCurrent={isOperationCurrent}
              confirmAction={confirmAction}
              t={t}
            />
          ) : null
        }
        qr={
          qr && canWriteLabData
            ? { item: buildQrLabelItem(box, qr.imageUrl), scanUrl: qr.scanUrl }
            : null
        }
        actions={boxActions}
        onAction={dispatchBoxAction}
        isBoxActive={isBoxActive}
        date={{
          label: t('boxHeaderTrackingStart'),
          // Display rule only: the first record never becomes the entry date.
          value: formatOptionalDate(
            box.entered_on ?? box.first_measurement_on,
            t,
          ),
        }}
        endDate={
          box.status === 'inactive'
            ? {
                label: t('boxHeaderTrackingEnd'),
                value: formatOptionalDate(
                  'deactivated_on' in box ? box.deactivated_on : null,
                  t,
                ),
              }
            : undefined
        }
        note={'notes' in box ? box.notes : undefined}
        location={{
          label: t('zoneLabel'),
          value: box.thermal_zone ? box.thermal_zone.name : t('noZone'),
          href: box.thermal_zone ? `/zones/${box.thermal_zone.id}` : undefined,
          onNavigate: box.thermal_zone
            ? () => {
                const zoneId = box.thermal_zone?.id;
                if (zoneId != null) onOpenZone(zoneId);
              }
            : undefined,
        }}
        plannedWeekday={{
          label: t('plannedWeekdayLabel'),
          value: plannedWeekdayValue,
          editor: canEditPlannedWeekday
            ? {
                boxId: box.id,
                value: plannedWeekday,
                locale: weekdayLocale,
                onSave: (weekday) => onUpdatePlannedWeekday(box.id, weekday),
              }
            : undefined,
        }}
        salinityPsu={box.latest_salinity_psu}
        temperatureC={currentZone?.latest_temperature?.average_temperature_c}
        t={t}
      />

      {statusError ? (
        <p className="inline-error box-action-feedback">{statusError}</p>
      ) : null}

      <div
        className={`box-page-grid${!isBoxActive ? ' is-inactive' : ''}${weeklyMeasurement ? ' has-measurement-module' : ''}`}
      >
        {showWeeklyMeasurementSummary || (!weeklyMeasurement && isBoxActive) ? (
          <section
            className={`last-reading-card${showWeeklyMeasurementSummary ? ' measurement-summary measurement-module' : ''}${showWeeklyMeasurementSummary && weeklyMeasurement?.can_edit ? ' has-edit-capability' : ''}${isRecentComment ? ' is-recent-comment' : ''}`}
            data-layout={
              isDesktopApp ? 'desktop' : isPhoneLayout ? 'phone' : undefined
            }
          >
            <div
              className={`last-reading-layout${showsComment ? '' : ' is-without-comment'}`}
            >
              <div className="last-reading-heading">
                <h2>{t('lastMeasurement')}</h2>
                <LastReadingDate
                  date={
                    formatDisplayCalendarDate(summaryRecord?.measured_on) ??
                    t('noDate')
                  }
                  author={headingAuthor?.name ?? null}
                  template={t('familyHeaderPair')}
                />
              </div>
              <div className="last-reading-counts">
                <LastReadingCount
                  className="is-polyps"
                  value={summaryRecord?.polyp_count}
                  forms={{
                    one: t('boxLastReadingPolypsOne'),
                    other: t('subcultureAvailablePolyps'),
                  }}
                />
                <LastReadingCount
                  className="is-ephyrae"
                  value={summaryRecord?.ephyrae_count}
                  forms={{
                    one: t('boxLastReadingEphyraeOne'),
                    other: t('chartEphyraeCount'),
                  }}
                />
              </div>
              {showsComment ? (
                <ReadingComment
                  className="last-reading-comment"
                  comment={
                    lastComment
                      ? {
                          notes: lastComment.notes,
                          isCurrent: lastComment.isFromSummaryRecord,
                          date:
                            formatDisplayCalendarDate(
                              lastComment.record.measured_on,
                            ) ?? t('noDate'),
                          author: getMeasurementAuthorBadge(lastComment.record),
                        }
                      : null
                  }
                  recordAuthor={isHistoryComplete ? summaryAuthor : null}
                  screenReaderNote={
                    isRecentComment
                      ? t('boxLastReadingPreviousComment')
                      : undefined
                  }
                  t={t}
                />
              ) : null}
              {showWeeklyMeasurementSummary &&
              weeklyMeasurement &&
              !weeklyMeasurement.can_edit ? (
                <p className="measurement-lock-note">
                  {weeklyMeasurement.edit_restriction === 'edit_window_expired'
                    ? t('weeklyMeasurementWindowExpired')
                    : t('weeklyMeasurementReadOnly')}
                </p>
              ) : null}
              {showWeeklyMeasurementSummary && weeklyMeasurement?.can_edit ? (
                // Desktop shows a short label; the accessible name stays full.
                <button
                  className={`${isDesktopApp ? 'secondary-button' : 'icon-button'} measurement-summary-edit-button`}
                  type="button"
                  aria-label={t('modifyWeeklyMeasurement')}
                  title={
                    isDesktopApp ? undefined : t('modifyWeeklyMeasurement')
                  }
                  onClick={openWeeklyMeasurementEditor}
                >
                  <Pencil aria-hidden="true" size={18} />
                  {isDesktopApp ? t('adminLabEditLocation') : null}
                </button>
              ) : null}
            </div>
          </section>
        ) : null}

        {canShowMeasurementForm ? (
          <section
            className={`box-section measurement-form-section${isMeasurementEditorExpanded ? ' measurement-module is-expanded' : ''}${isMeasurementFormLocked ? ' is-locked' : ''}`}
          >
            <form className="fake-form" onSubmit={handleSubmit}>
              <fieldset
                className="measurement-editor-fields"
                disabled={isMeasurementFormLocked}
                aria-describedby={
                  isMeasurementFormLocked
                    ? `measurement-lock-${box.id}`
                    : undefined
                }
              >
                <div className="section-title">
                  <div>
                    {/* Off desktop the header scrolls away while counting:
                        the title row repeats the box code. */}
                    <div
                      className={isDesktopApp ? undefined : styles.formTitle}
                    >
                      <h2>
                        {t(
                          editingMeasurementId != null
                            ? isCorrectingFromHistory
                              ? 'correctMeasurement'
                              : 'modifyWeeklyMeasurement'
                            : 'newMeasurement',
                        )}
                      </h2>
                      {isDesktopApp ? null : (
                        <span className={styles.formCode}>
                          {box.global_code}
                        </span>
                      )}
                    </div>
                    {isMeasurementFormLocked && weeklyMeasurement ? (
                      <p
                        className="measurement-lock-note"
                        id={`measurement-lock-${box.id}`}
                      >
                        {weeklyMeasurement.edit_restriction ===
                        'edit_window_expired'
                          ? t('weeklyMeasurementWindowExpired')
                          : t('weeklyMeasurementReadOnly')}
                      </p>
                    ) : null}
                  </div>
                  <span>
                    {formatDisplayCalendarDate(form.measuredOn) ?? t('noDate')}
                  </span>
                </div>

                <div className="measurement-entry-grid">
                  <label className="measurement-date-field">
                    {t('measurementDate')}
                    <input
                      disabled={editingMeasurementId != null}
                      required
                      type="date"
                      value={form.measuredOn}
                      onChange={(event) =>
                        setForm((current) => ({
                          ...current,
                          measuredOn: event.target.value,
                        }))
                      }
                    />
                  </label>

                  <div className="measurement-count-field measurement-polyp-field">
                    <label
                      className="measurement-field-label"
                      htmlFor="measurement-polyps"
                    >
                      {t('polypCountLabel')}
                    </label>
                    <div className="count-stepper">
                      <StepperButton
                        aria-label={`${t('polypCountLabel')} -1`}
                        onStep={() =>
                          setForm((current) => ({
                            ...current,
                            polypCount: decrementCountValue(current.polypCount),
                          }))
                        }
                      >
                        <PolypbaseIcon name="minus" size={18} />
                      </StepperButton>
                      <input
                        min="0"
                        required
                        inputMode="numeric"
                        type="number"
                        id="measurement-polyps"
                        value={form.polypCount}
                        onChange={(event) =>
                          setForm((current) => ({
                            ...current,
                            polypCount: event.target.value,
                            polypCountEstimated: event.target.value.trim()
                              ? current.polypCountEstimated
                              : null,
                          }))
                        }
                      />
                      <StepperButton
                        aria-label={`${t('polypCountLabel')} +1`}
                        onStep={() =>
                          setForm((current) => ({
                            ...current,
                            polypCount: incrementCountValue(
                              current.polypCount,
                              1,
                            ),
                          }))
                        }
                      >
                        <PolypbaseIcon name="plus" size={18} />
                      </StepperButton>
                    </div>
                    <QuickCountButtons
                      values={[50, 100]}
                      onAdd={(value) =>
                        setForm((current) => ({
                          ...current,
                          polypCount: incrementCountValue(
                            current.polypCount,
                            value,
                          ),
                        }))
                      }
                    />
                    <Checkbox
                      label={t('measurementEstimation')}
                      aria-label={`${t('measurementEstimation')}: ${t('polypCountLabel')}`}
                      checked={form.polypCountEstimated === true}
                      disabled={!form.polypCount.trim()}
                      onChange={(checked) =>
                        setForm((current) => ({
                          ...current,
                          polypCountEstimated: checked,
                        }))
                      }
                    />
                  </div>

                  <div className="measurement-count-field measurement-ephyrae-field">
                    <label
                      className="measurement-field-label"
                      htmlFor="measurement-ephyrae"
                    >
                      {t('ephyraeCountLabel')}
                    </label>
                    <div className="count-stepper">
                      <StepperButton
                        aria-label={`${t('ephyraeCountLabel')} -1`}
                        onStep={() =>
                          setForm((current) => ({
                            ...current,
                            ephyraeCount: decrementCountValue(
                              current.ephyraeCount,
                            ),
                          }))
                        }
                      >
                        <PolypbaseIcon name="minus" size={18} />
                      </StepperButton>
                      <input
                        min="0"
                        required
                        inputMode="numeric"
                        type="number"
                        id="measurement-ephyrae"
                        value={form.ephyraeCount}
                        onChange={(event) =>
                          setForm((current) => ({
                            ...current,
                            ephyraeCount: event.target.value,
                            ephyraeCountEstimated: event.target.value.trim()
                              ? current.ephyraeCountEstimated
                              : null,
                          }))
                        }
                      />
                      <StepperButton
                        aria-label={`${t('ephyraeCountLabel')} +1`}
                        onStep={() =>
                          setForm((current) => ({
                            ...current,
                            ephyraeCount: incrementCountValue(
                              current.ephyraeCount,
                              1,
                            ),
                          }))
                        }
                      >
                        <PolypbaseIcon name="plus" size={18} />
                      </StepperButton>
                    </div>
                    <QuickCountButtons
                      values={[10, 25]}
                      onAdd={(value) =>
                        setForm((current) => ({
                          ...current,
                          ephyraeCount: incrementCountValue(
                            current.ephyraeCount,
                            value,
                          ),
                        }))
                      }
                    />
                    <Checkbox
                      label={t('measurementEstimation')}
                      aria-label={`${t('measurementEstimation')}: ${t('ephyraeCountLabel')}`}
                      checked={form.ephyraeCountEstimated === true}
                      disabled={!form.ephyraeCount.trim()}
                      onChange={(checked) =>
                        setForm((current) => ({
                          ...current,
                          ephyraeCountEstimated: checked,
                        }))
                      }
                    />
                  </div>

                  <div className="measurement-salinity-field">
                    <label
                      className="measurement-field-label"
                      htmlFor="measurement-salinity"
                    >
                      {t('salinityFull')}
                    </label>
                    <div className="count-stepper count-stepper-salinity">
                      <StepperButton
                        aria-label={`${t('salinityFull')} -${SALINITY_STEP.toLocaleString(language)}`}
                        onStep={() =>
                          setForm((current) => ({
                            ...current,
                            salinity: stepBiologicalSalinity(
                              current.salinity,
                              -SALINITY_STEP,
                            ),
                          }))
                        }
                      >
                        <PolypbaseIcon name="minus" size={18} />
                      </StepperButton>

                      <input
                        min="0"
                        inputMode="decimal"
                        step="0.01"
                        type="number"
                        id="measurement-salinity"
                        value={form.salinity}
                        onChange={(event) =>
                          setForm((current) => ({
                            ...current,
                            salinity: event.target.value,
                          }))
                        }
                      />
                      <StepperButton
                        aria-label={`${t('salinityFull')} +${SALINITY_STEP.toLocaleString(language)}`}
                        onStep={() =>
                          setForm((current) => ({
                            ...current,
                            salinity: stepBiologicalSalinity(
                              current.salinity,
                              SALINITY_STEP,
                            ),
                          }))
                        }
                      >
                        <PolypbaseIcon name="plus" size={18} />
                      </StepperButton>
                    </div>
                    <QuickCountButtons
                      values={[20, 33]}
                      getAccessibleLabel={(value) =>
                        `${t('salinityFull')} +${value.toLocaleString(language)} PSU`
                      }
                      onAdd={(value) =>
                        setForm((current) => ({
                          ...current,
                          salinity: stepBiologicalSalinity(
                            current.salinity,
                            value,
                          ),
                        }))
                      }
                    />
                  </div>
                </div>

                <label className="notes-field">
                  <span className="measurement-field-label">
                    {t('observation')}
                  </span>
                  <textarea
                    placeholder={t('observationPlaceholder')}
                    rows={3}
                    value={form.notes}
                    onChange={(event) =>
                      setForm((current) => ({
                        ...current,
                        notes: event.target.value,
                      }))
                    }
                  />
                </label>

                {saveError === SESSION_EXPIRED ? (
                  renderSessionExpired('form-feedback')
                ) : saveError ? (
                  <p className="inline-error form-feedback">{saveError}</p>
                ) : null}

                <div className="measurement-actions-row">
                  <MeasurementSaveButton
                    isDesktop={isDesktopApp}
                    isDisabled={
                      isMeasurementFormLocked || isMeasurementDraftUnchanged
                    }
                    isSaving={isSaving}
                    labels={{
                      hold:
                        editingMeasurementId != null
                          ? t('holdToUpdate')
                          : t('holdToSave'),
                      save:
                        editingMeasurementId != null
                          ? t('saveMeasurementEdit')
                          : t('saveMeasurement'),
                      saving: t('saving'),
                    }}
                    onSave={saveMeasurement}
                  />
                  {editingMeasurementId != null ? (
                    <button
                      className="secondary-button measurement-cancel-button"
                      type="button"
                      disabled={isSaving}
                      onClick={cancelMeasurementEdit}
                    >
                      {t('cancel')}
                    </button>
                  ) : null}
                </div>
              </fieldset>
            </form>
          </section>
        ) : null}

        {subcultureSuccess ? (
          <p className="subculture-success" role="status">
            <strong>{t('subcultureCompleted')}</strong>
            {typeof subcultureSuccess.allocated_polyp_count === 'number' &&
            typeof subcultureSuccess.parent_polyp_count_after === 'number' &&
            subcultureSuccess.allocations.length > 0 &&
            subcultureSuccess.allocations.every(
              (allocation) => allocation.allocated_polyps !== null,
            ) ? (
              <>
                {' '}
                {subcultureSuccess.parent_polyp_count_before} →{' '}
                {subcultureSuccess.parent_polyp_count_after}{' '}
                {t('polypCountLabel').toLocaleLowerCase()}
              </>
            ) : null}
            {' — '}
            {subcultureSuccess.children
              .map((child) => child.global_code)
              .join(', ')}
          </p>
        ) : null}

        <div className="box-history-stack">
          <MovementCorrectionEditor
            box={box}
            zones={zones}
            language={language}
            canEdit={canWriteLabData}
            isDesktop={isDesktopApp}
            allowAnotherWeek={canMoveToAnotherWeek}
            onCorrect={onCorrectMovement}
            onRefresh={onRefreshMovementState}
            onCorrected={() =>
              setModificationsRefreshToken((value) => value + 1)
            }
            isOperationCurrent={() =>
              operationLifetimeRef.current && isOperationCurrent()
            }
            correctionRequest={movementCorrectionRequest}
            onCorrectionRequestHandled={() =>
              setMovementCorrectionRequest(null)
            }
            t={t}
          />

          <section className="box-insights-section" ref={insightsSectionRef}>
            <p className="sr-only" role="status">
              {repairSaved === box.id ? t('movementSaved') : ''}
            </p>
            <p className="sr-only" role="status">
              {removalSaved === box.id ? t('movementRemovalDone') : ''}
            </p>
            <p className="sr-only" role="status">
              {missedEntrySaved?.boxId === box.id
                ? t(missedEntrySaved.key)
                : ''}
            </p>
            <Suspense
              fallback={<LoadingState label={t('loading')} shape="chart" />}
            >
              <BoxInsights
                boxId={box.id}
                activeTab={activeInsightTab}
                graph={lineageGraph}
                graphError={lineageGraphError}
                isGraphLoading={isLineageGraphLoading}
                labels={getBoxInsightsLabels(t)}
                language={language}
                lineage={lineage}
                locations={'locations' in box ? box.locations : []}
                temperatures={
                  'temperature_history' in box ? box.temperature_history : []
                }
                // A weekday-only update retains the detail's history snapshot.
                historicalTemperatureRefreshKey={
                  'movements' in box ? box.movements : box.id
                }
                measurements={measurements}
                biologicalTimeline={
                  'biological_timeline' in box
                    ? box.biological_timeline
                    : undefined
                }
                movements={getBoxMovements(box)}
                correctableMovementIds={correctableMovementIds}
                modifications={modifications}
                showModificationsTab={showModificationsTab}
                incomingSubcultures={
                  'incoming_subcultures' in box
                    ? box.incoming_subcultures
                    : undefined
                }
                onCorrectMovement={(movementId, returnFocus) =>
                  setMovementCorrectionRequest({ movementId, returnFocus })
                }
                onRemoveMovement={
                  canRemoveMovement
                    ? (movementId) => {
                        setRemovalSaved(null);
                        setRemovalRequest({
                          boxId: box.id,
                          organizationId: box.organization.id,
                          movementId,
                        });
                      }
                    : undefined
                }
                inactiveStatusRepairs={
                  canRepairInactiveStatus
                    ? inactiveStatusRepairs.events
                    : undefined
                }
                onRepairInactiveStatus={
                  canRepairInactiveStatus
                    ? (event) => {
                        setRepairSaved(null);
                        setRepairRequest({
                          boxId: box.id,
                          organizationId: box.organization.id,
                          event,
                        });
                      }
                    : undefined
                }
                missedWeeks={missedWeeks}
                onAddMissedRecord={
                  missedWeeks.length
                    ? (weeks, returnFocus) =>
                        openMissedEntry('record', weeks, returnFocus)
                    : undefined
                }
                missedEntryKinds={missedEntryKinds}
                onAddMissedEntry={
                  missedEntryKinds.length
                    ? (kind, returnFocus) =>
                        openMissedEntry(
                          kind,
                          kind === 'record'
                            ? missedWeeks.map((week) => week.week_start)
                            : [],
                          returnFocus,
                        )
                    : undefined
                }
                onLoadLineageGraph={handleLoadLineageGraph}
                onOpenZone={onOpenZone}
                onSelectBox={onOpenBox}
                onSelectTab={setActiveInsightTab}
                t={t}
              />
            </Suspense>
          </section>
        </div>

        {missedEntry?.kind === 'record' &&
        missedEntry.referenceDate &&
        'biological_measurements' in box &&
        missedEntry.boxId === box.id &&
        missedEntry.organizationId === box.organization.id ? (
          <MissedRecordDialog
            key={`${missedEntry.organizationId}:${missedEntry.boxId}`}
            box={box}
            weeks={missedEntry.weeks}
            referenceDate={missedEntry.referenceDate}
            isDesktop={isDesktopApp}
            authorEmail={profile?.email ?? null}
            onCreate={onCreateMeasurement}
            onRefresh={onRefreshMeasurementState}
            isOperationCurrent={() =>
              operationLifetimeRef.current && isOperationCurrent()
            }
            onSaved={() => completeMissedEntry('missedRecordSaved')}
            onClose={() => closeMissedEntry(false)}
            t={t}
          />
        ) : null}

        {missedEntry?.kind === 'move' &&
        canInsertMovement &&
        'movements' in box &&
        missedEntry.boxId === box.id &&
        missedEntry.organizationId === box.organization.id ? (
          <MissedMovementDialog
            key={`${missedEntry.organizationId}:${missedEntry.boxId}`}
            box={box}
            zones={zones}
            onInsert={onInsertMovement}
            onCorrect={onCorrectMovement}
            onRefresh={onRefreshMovementState}
            isOperationCurrent={() =>
              operationLifetimeRef.current && isOperationCurrent()
            }
            onSaved={(outcome) =>
              completeMissedEntry(
                outcome === 'advanced'
                  ? 'missedMovementAdvanced'
                  : 'missedMovementSaved',
              )
            }
            onClose={() => closeMissedEntry(false)}
            t={t}
          />
        ) : null}

        {repairRequest &&
        canRepairInactiveStatus &&
        repairRequest.boxId === box.id &&
        repairRequest.organizationId === box.organization.id ? (
          <InactiveStatusRepairDialog
            key={`${repairRequest.organizationId}:${repairRequest.boxId}:${repairRequest.event.audit_id}`}
            boxId={repairRequest.boxId}
            event={repairRequest.event}
            zones={zones.filter(
              (zone) => zone.organization.id === repairRequest.organizationId,
            )}
            t={t}
            onApply={(payload) =>
              onRepairInactiveStatus(repairRequest.boxId, payload)
            }
            onApplied={() => {
              setRepairRequest(null);
              setRepairSaved(repairRequest.boxId);
              setModificationsRefreshToken((value) => value + 1);
              setRepairRefreshToken((value) => value + 1);
              // The repaired row and its menu leave the list: focus the Details tab.
              requestAnimationFrame(() =>
                insightsSectionRef.current
                  ?.querySelector<HTMLElement>(
                    '[role="tab"][aria-selected="true"]',
                  )
                  ?.focus(),
              );
            }}
            onClose={() => setRepairRequest(null)}
          />
        ) : null}

        {removalRequest &&
        canRemoveMovement &&
        removalRequest.boxId === box.id &&
        removalRequest.organizationId === box.organization.id ? (
          <MovementRemovalDialog
            key={removalKey(removalRequest)}
            boxId={removalRequest.boxId}
            boxCode={box.local_code}
            movementId={removalRequest.movementId}
            t={t}
            onApply={(payload) => {
              const request = removalRequest;
              const { boxId, movementId } = request;
              const key = removalKey(removalRequest);
              // Settles only this request, also after the dialog is gone; a
              // later request for the same movement is left alone.
              const settle = () => {
                if (pendingRemovals.current.get(key)?.payload === payload)
                  pendingRemovals.current.delete(key);
              };
              return onRemoveMovement(boxId, movementId, payload).then(
                (receipt) => {
                  if (isRemovalReceipt(receipt, boxId, movementId)) {
                    settle();
                    completeRemoval(request);
                  }
                  return receipt;
                },
                (error: unknown) => {
                  if (!isUnknownRemovalResult(error)) settle();
                  throw error;
                },
              );
            }}
            onReadBox={() => {
              const request = removalRequest;
              return onReadRemovalBox(request.boxId).then((detail) => {
                if (movementIsGone(detail, request.boxId, request.movementId)) {
                  pendingRemovals.current.delete(removalKey(request));
                  completeRemoval(request);
                }
                return detail;
              });
            }}
            pendingRequest={
              pendingRemovals.current.get(removalKey(removalRequest)) ?? null
            }
            onPendingRequest={(attempt) => {
              const key = removalKey(removalRequest);
              if (attempt) pendingRemovals.current.set(key, attempt);
              else pendingRemovals.current.delete(key);
            }}
            onApplied={() => completeRemoval(removalRequest)}
            onClose={() => setRemovalRequest(null)}
          />
        ) : null}

        {isMoveOpen ? (
          <MoveBoxModal
            box={box}
            zones={zones}
            language={language}
            isSaving={isSavingMove}
            error={moveError === SESSION_EXPIRED ? null : moveError}
            notice={
              moveError === SESSION_EXPIRED ? renderSessionExpired() : null
            }
            onClose={() => setIsMoveOpen(false)}
            onSubmit={handleMove}
          />
        ) : null}

        {isSubcultureOpen ? (
          <SubcultureModal
            box={box}
            zones={zones}
            language={language}
            isSaving={isSavingSubculture}
            error={subcultureError === SESSION_EXPIRED ? null : subcultureError}
            notice={
              subcultureError === SESSION_EXPIRED
                ? renderSessionExpired()
                : null
            }
            onClose={() => setIsSubcultureOpen(false)}
            onSubmit={handleSubculture}
          />
        ) : null}

        {lifecycleAction &&
        (lifecycleAction === 'deactivate' ||
          lifecycleAction === 'reactivate') ? (
          <BoxLifecycleModal
            action={lifecycleAction}
            box={box}
            error={statusError}
            isSaving={isChangingBoxStatus}
            onClose={() => {
              if (!isChangingBoxStatus) setLifecycleAction(null);
            }}
            onSubmit={handleLifecycleSubmit}
            t={t}
            zones={zones}
          />
        ) : null}

        {isDetailsDialogOpen && canEditDetails && 'notes' in box ? (
          <BoxDetailsDialog
            box={box}
            onSave={(payload) => handleUpdateBoxDetails(box.id, payload)}
            onRefresh={() => {
              void onRefreshMeasurementState(box.id).catch(() => undefined);
              // A conflict means someone else saved, so the Journal has a new entry.
              setModificationsRefreshToken((value) => value + 1);
            }}
            onClose={() => setIsDetailsDialogOpen(false)}
            t={t}
          />
        ) : null}

        {isQrLabelOpen && qr ? (
          <QrLabelModal
            box={box}
            labels={{
              addToSelection: t('qrLabelAddToSelection'),
              alreadySelected: t('qrLabelAlreadySelected'),
              close: t('close'),
              physicalPreview: t('qrLabelPhysicalPreview'),
              qrLabelPreparing: t('qrLabelPreparing'),
              qrLabelPopupBlocked: t('qrLabelPopupBlocked'),
              qrLabelQrUnavailable: t('qrLabelQrUnavailable'),
              qrLabelResourceUnavailable: t('qrLabelResourceUnavailable'),
              qrLabelImagePreparationFailed: t('qrLabelImagePreparationFailed'),
              qrLabelPreparationFailed: t('qrLabelPreparationFailed'),
              qrLabelStrainNameTooLong: t('qrLabelStrainNameTooLong'),
              qrLabelStrainNameTooLongBatch: t('qrLabelStrainNameTooLongBatch'),
              retryLabels: t('commonTryAgain'),
              print: t('print'),
              printConfirmation: getLabelPrintConfirmationCopy(t),
              qrCode: t('qrCode'),
              selectionCount: (count: number) =>
                selectPluralForm(language, count, {
                  one: t('qrLabelSelectedSingular'),
                  other: t('qrLabelSelectedPlural'),
                }),
              title: t('qrLabelTitle'),
              viewSelection: t('qrLabelViewSelection'),
            }}
            qrImageUrl={qr.imageUrl}
            selectedLabels={qrLabelSelection}
            onAddToSelection={onAddQrLabel}
            onClose={() => setIsQrLabelOpen(false)}
            onViewSelection={() => {
              setIsQrLabelOpen(false);
              onOpenQrLabelSelection();
            }}
            onConfirmPrintedLabels={onConfirmPrintedLabels}
          />
        ) : null}
      </div>
    </section>
  );
}

function getInitialMeasurementForm(
  defaultSalinity = '',
  measuredOn = getTodayDateValue(),
): {
  measuredOn: string;
  polypCount: string;
  ephyraeCount: string;
  polypCountEstimated: boolean | null;
  ephyraeCountEstimated: boolean | null;
  salinity: string;
  notes: string;
} {
  return {
    measuredOn,
    polypCount: '',
    ephyraeCount: '',
    polypCountEstimated: false,
    ephyraeCountEstimated: false,
    salinity: defaultSalinity,
    notes: '',
  };
}

/**
 * Control salinity of the box: the one maintained on its zone.
 *
 * A new measurement starts from it, since that is the environment the box is
 * known to sit in. Normalized without rounding so the API's "30.00"
 * reaches the field as "30" and the +/- buttons keep working from there.
 */
function getZoneSalinityValue(
  box: BoxItem | BoxDetail | null,
  zones: ThermalZone[],
) {
  if (!box) return '';
  const salinity = getCurrentThermalZone(box, zones)?.salinity_psu;
  if (salinity === null || salinity === undefined || salinity === '') return '';
  return formatBiologicalSalinity(salinity);
}

/**
 * Salinity a new measurement starts from.
 *
 * Priority: the box's own recorded salinity, once a measurement has set one --
 * that is the value the technician last decided for this box. Otherwise the
 * zone's control salinity, and finally empty. Normalised so the API's "31.00"
 * reaches the field as "31" and the +/- buttons keep working from there.
 */
function getDefaultMeasurementSalinity(
  box: BoxItem | BoxDetail | null,
  zones: ThermalZone[],
) {
  const boxSalinity = box?.latest_salinity_psu;
  if (boxSalinity !== null && boxSalinity !== undefined && boxSalinity !== '') {
    return formatBiologicalSalinity(boxSalinity);
  }
  return getZoneSalinityValue(box, zones);
}

function getTodayDateValue() {
  const today = new Date();
  today.setMinutes(today.getMinutes() - today.getTimezoneOffset());
  return today.toISOString().slice(0, 10);
}

function getMeasurementHistory(box: BoxItem | BoxDetail) {
  if ('biological_measurements' in box) {
    return box.biological_measurements;
  }

  return box.latest_measurement ? [box.latest_measurement] : [];
}

/**
 * One count of the summary card, read as "150 polypes": the number takes the
 * count's data color and the label stays neutral. Only 1 takes the singular,
 * so 0 reads "0 polypes" as in the existing count copy. A missing count keeps
 * its dash and the plural label; it is never shown as 0.
 */
function LastReadingCount({
  className,
  value,
  forms,
}: {
  className: string;
  value: number | null | undefined;
  forms: PluralForms;
}) {
  const [before, after] = (value === 1 ? forms.one : forms.other).split(
    '{count}',
  );
  return (
    <p
      className={`last-reading-count ${className}${value == null ? ' is-missing' : ''}`}
    >
      {before ? <span>{before}</span> : null}
      <strong>{formatMeasurementCount(value)}</strong>
      {after ? <span>{after}</span> : null}
    </p>
  );
}

/**
 * The shown record's date, then its author when the comment block does not
 * name them: "24 nov. 2026, Camille MARTIN", through the shared pair copy
 * (date first, then name). Only the name shortens.
 */
function LastReadingDate({
  date,
  author,
  template,
}: {
  date: string;
  author: string | null;
  template: string;
}) {
  if (!author) return <span>{date}</span>;
  return (
    <span className="last-reading-date">
      {template.split(/(\{first\}|\{second\})/).map((part, index) => {
        const key = `${index}-${part}`;
        if (part === '{second}')
          return (
            <span key={key} className="last-reading-author" title={author}>
              {author}
            </span>
          );
        if (part === '{first}') return <span key={key}>{date}</span>;
        return part ? <span key={key}>{part}</span> : null;
      })}
    </span>
  );
}

/**
 * Returns the comment for the summary card with the record that holds it.
 *
 * The summary record's own comment wins. Otherwise the newest commented record
 * of the history is used; the history is ordered newest first, like the API.
 * Records are compared by id, so two records on one date are never confused.
 */
function getLastComment(
  measurements: BiologicalMeasurement[],
  summaryRecord: BiologicalMeasurement | null | undefined,
) {
  const record = summaryRecord?.notes?.trim()
    ? summaryRecord
    : measurements.find((measurement) => measurement.notes?.trim());
  const notes = record?.notes?.trim();
  if (!record || !notes) return null;
  return {
    record,
    notes,
    isFromSummaryRecord: record.id === summaryRecord?.id,
  };
}

// Builds the payload sent to the API. Kept in one place so the dirty-state
// check compares exactly what a save would send.
function buildMeasurementPayload(form: {
  measuredOn: string;
  polypCount: string;
  ephyraeCount: string;
  polypCountEstimated: boolean | null;
  ephyraeCountEstimated: boolean | null;
  salinity: string;
  notes: string;
}): MeasurementPayload {
  const polypCount = parsePositiveInteger(form.polypCount);
  const ephyraeCount = parsePositiveInteger(form.ephyraeCount);
  if (polypCount == null || ephyraeCount == null)
    throw new Error('Invalid measurement counts.');
  return {
    measured_on: form.measuredOn,
    polyp_count: polypCount,
    ephyrae_count: ephyraeCount,
    polyp_count_estimated: form.polypCountEstimated,
    ephyrae_count_estimated: form.ephyraeCountEstimated,
    salinity_psu: form.salinity.trim() || null,
    notes: form.notes.trim(),
  };
}

function parsePositiveInteger(value: string) {
  const match = /^(\d+(?:\.\d*)?|\.\d+)(?:e([+-]?\d+))?$/i.exec(value.trim());
  if (!match) return null;
  const [whole, fraction = ''] = match[1].split('.');
  const digits = `${whole}${fraction}`.replace(/^0+/, '');
  if (!digits) return 0;
  const exponent = Number(match[2] ?? '0');
  if (!Number.isSafeInteger(exponent)) return null;
  const scale = exponent - fraction.length;
  // Check decimal digits before conversion so rounding/underflow cannot turn a fraction into an integer or zero.
  if (digits.length + scale > 10 || digits.length + scale <= 0) return null;
  let integerText: string;
  if (scale < 0) {
    if (!/^0+$/.test(digits.slice(scale))) return null;
    integerText = digits.slice(0, scale);
  } else {
    integerText = digits + '0'.repeat(scale);
  }
  const parsedValue = Number(integerText);
  return parsedValue <= 2147483647 ? parsedValue : null;
}

function incrementCountValue(currentValue: string, increment: number) {
  const parsed = parsePositiveInteger(currentValue);
  if (parsed == null)
    return currentValue.trim() ? currentValue : String(increment);
  return String(Math.min(parsed + increment, 2147483647));
}

function decrementCountValue(currentValue: string) {
  const parsed = parsePositiveInteger(currentValue);
  // An empty field is not zero on its own, but pressing "-" commits a real 0.
  if (parsed == null) return currentValue.trim() ? currentValue : '0';
  return String(Math.max(parsed - 1, 0));
}

const MEASUREMENT_ERROR_KEYS: Record<string, TranslationKey> = {
  measurement_date_in_future: 'measurementDateFutureError',
  measurement_date_before_box_creation: 'measurementDateBeforeCreationError',
  measurement_week_too_old: 'measurementWeekTooOldForbidden',
  measurement_week_change_forbidden: 'measurementWeekChangeForbidden',
};

function getMeasurementSaveError(error: unknown, t: TFunction) {
  if (isMeasurementWeekConflict(error)) {
    return t('measurementWeekConflict');
  }
  if (isMeasurementEditWindowExpired(error)) {
    return t('weeklyMeasurementWindowExpired');
  }
  const code = getMeasurementErrorCode(error);
  const key = code ? MEASUREMENT_ERROR_KEYS[code] : undefined;
  if (key) {
    return t(key);
  }
  if (error instanceof ApiError && error.status === 403) {
    return t('measurementForbidden');
  }

  return getErrorMessage(error);
}

function getBoxLineage(box: BoxItem | BoxDetail): BoxLineage {
  if ('lineage' in box) {
    return box.lineage;
  }

  return { parents: [], children: [] };
}

function getBoxMovements(box: BoxItem | BoxDetail): BoxMovement[] {
  return 'movements' in box ? box.movements : [];
}

function getCurrentThermalZone(box: BoxItem | BoxDetail, zones: ThermalZone[]) {
  if (!box.thermal_zone) return null;
  return zones.find((zone) => zone.id === box.thermal_zone?.id) ?? null;
}

function getSubcultureSaveError(error: unknown, t: TFunction) {
  if (error instanceof ApiError && error.status === 403) {
    return t('subcultureForbidden');
  }
  if (
    error instanceof ApiError &&
    error.status === 409 &&
    error.data &&
    typeof error.data === 'object' &&
    'code' in error.data &&
    error.data.code === 'subculture_current_state_changed'
  ) {
    return t('subcultureStateChanged');
  }
  return getErrorMessage(error);
}

function getMoveSaveError(error: unknown, t: TFunction) {
  if (isBoxLocationChangedError(error)) {
    return t('moveLocationChanged');
  }
  if (error instanceof ApiError && error.status === 403) {
    return t('moveForbidden');
  }

  return getErrorMessage(error);
}

function userCanArchiveBox(
  profile: UserProfile | null,
  organizationId: number,
) {
  if (!profile) return false;
  if (profile.is_superuser) return true;

  return profile.memberships.some(
    (membership) =>
      membership.organization.id === organizationId &&
      membership.role === 'admin',
  );
}

function formatOptionalDate(value: string | null | undefined, t: TFunction) {
  return value ? formatDisplayDate(value) : t('noDate');
}
