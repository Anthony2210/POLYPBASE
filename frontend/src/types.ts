import type { Language } from './i18n';
import type { ReadableUserIdentity } from './utils/userIdentity';
import type { HistoricalTransition, HistoryEvent } from './utils/boxHistory';
import type { LocationBlock } from './types/admin';
export type { ReadableUserIdentity } from './utils/userIdentity';

export type PaginatedResponse<T> = {
  count: number;
  next: string | null;
  previous: string | null;
  results: T[];
};

export type Organization = {
  id: number;
  name: string;
  slug: string | null;
  city?: string;
  country?: string;
  contact_email?: string;
  notes?: string;
};

export type Species = {
  id: number;
  scientific_name: string;
  common_name: string;
  genus_species_code: string;
};

export type Strain = {
  id: number;
  code: string;
  name?: string | null;
  number: number | null;
  origin_code: string;
  species: Species;
};

export type ThermalZoneSummary = {
  id: number;
  name: string;
  zone_type: string;
  target_temperature_c: string | null;
  capacity: number | null;
  is_active: boolean;
};

// Server-computed period temperature of a record: the period since the
// previous record, in exact decimal text. Missing data is null, never zero.
export type RecordPeriodTemperature = {
  mean_c: string;
  min_c: string | null;
  max_c: string | null;
  start: string;
  end: string;
};

export type BiologicalMeasurement = {
  id: number;
  measured_on: string;
  polyp_count: number;
  polyp_count_estimated: boolean | null;
  ephyrae_count: number;
  ephyrae_count_estimated: boolean | null;
  strobila_count: number | null;
  salinity_psu: string | null;
  culture_status: string | null;
  needs_attention: boolean | null;
  notes: string | null;
  user: string | null;
  user_identity: ReadableUserIdentity | null;
  created_at: string;
  can_edit: boolean;
  edit_deadline: string | null;
  edit_restriction:
    | 'edit_window_expired'
    | 'role_read_only'
    | 'measurement_duplicate_read_only'
    | 'box_transferred'
    | null;
  readonly duplicate_of?: number | null;
  readonly environment_source_box?: number | null;
  readonly environment_locations?: readonly BoxLocation[] | null;
  // Server provenance; 'box_creation' marks the initial count entered with a new Box.
  readonly origin?:
    | 'direct_entry'
    | 'file_import'
    | 'legacy_unclassified'
    | 'box_creation'
    | string;
  readonly period_temperature?: RecordPeriodTemperature | null;
  // Record provenance. user_identity is the creation actor, then the latest
  // corrector (the importer for a file import); the original observer is the
  // author, and is known only when observer_status says so.
  readonly observer_status?:
    | 'known'
    | 'not_recorded'
    | 'legacy_unestablished'
    | string;
  readonly original_observer_identity?: ReadableUserIdentity | null;
  // Box page answers only: the observer's photo when the server allows it.
  readonly original_observer_photo_url?: string | null;
};

export type CurrentPolypState = {
  polyp_count: number | null;
  revision: string;
  source: {
    kind: 'measurement' | 'subculture' | 'subculture_initialization';
    id: number;
    timestamp: string | null;
    measured_on?: string;
  } | null;
};

export type SubcultureAllocation = {
  id: number;
  position: number;
  child_box_id: number;
  child_global_code: string;
  allocated_polyps: number | null;
};

export type BiologicalTimelineEntry = {
  kind: 'measurement' | 'subculture' | 'subculture_initialization';
  id: number;
  identity: string;
  effective_date: string;
  state_sequence: number | null;
  timestamp: string | null;
  author: { id: number | null; username: string | null };
  user_identity: ReadableUserIdentity | null;
  polyp_count_before: number | null;
  polyp_count_after: number | null;
  allocated_polyps: number | null;
  allocations: SubcultureAllocation[];
  children: Array<{ id: number; global_code: string }>;
  can_edit: boolean;
  parent_state_snapshot?: Record<string, unknown>;
  parent?: { id: number; global_code: string };
  event_id?: number;
  reason?: string;
  notes?: string;
};

export type BoxTemperaturePoint = {
  date: string;
  average_temperature_c: number;
  min_temperature_c: number | null;
  max_temperature_c: number | null;
  computed_from_probes?: boolean;
  // True from the zone's first probe-derived day: a missing day there is an outage.
  probe_started?: boolean;
  zone_id: number;
  zone_name: string;
  // Recorded periods supporting this zone temperature; absent for ordinary boxes.
  readonly supported_by?: readonly {
    location_id: number;
    box_id: number;
    box_code: string;
  }[];
};

// Half-open drawing bounds, never observation timestamps.
export type TemperatureDisplayBounds = {
  display_starts_at?: string;
  display_ends_at?: string;
};

// Week-precision temperature; the interval is uncertainty, not an observation day.
export type HistoricalTemperaturePoint = TemperatureDisplayBounds & {
  id: number;
  key: string;
  source_kind: 'historical_weekly';
  temporal_precision: 'iso_week';
  statistic: 'source_reading';
  temperature_c: string;
  unit: 'degC';
  iso_year: number;
  iso_week: number;
  interval_start: string;
  interval_end: string;
  measured_on: null;
  measured_at: null;
  biological_measurement_id: number;
  box_id: number;
  // Zone occupied on the reading's measurement day; null without recorded occupancy.
  thermal_zone_id: number | null;
  probe_id: null;
  evidence_count: number;
};

// Display-only zone setpoint week: never a measurement and never a reading id.
export type BoxSetpointWeek = TemperatureDisplayBounds & {
  id: string;
  source_kind: 'zone_setpoint';
  temperature_c: string;
  iso_year: number;
  iso_week: number;
  // Clipped to the covered run; the ISO week stays the anchor and tooltip title.
  interval_start: string;
  interval_end: string;
  zone_id: number;
  zone_name: string;
};

export type LocationConflict = {
  readonly basis: 'end_unknown' | 'recorded';
  readonly locations: readonly {
    location_id: number;
    box_id: number;
    box_code: string;
    zone_id: number;
    zone_name: string;
    end_unknown: boolean;
  }[];
};

export type BoxItem = {
  id: number;
  // Permanent physical Box identity (UUID); null until initialized.
  readonly global_id?: string | null;
  // Institutional Local ID, despite its technical name.
  global_code: string;
  readonly previous_global_code?: string;
  readonly former_codes?: readonly string[];
  local_code: string;
  box_number: string;
  status: string;
  organization: Organization;
  species: Species;
  strain: Strain;
  thermal_zone: ThermalZoneSummary | null;
  readonly created_on?: string;
  readonly first_measurement_on?: string | null;
  readonly last_measurement_on?: string | null;
  entered_on: string | null;
  current_location_started_at: string | null;
  latest_measurement: BiologicalMeasurement | null;
  current_polyp_state: CurrentPolypState;
  latest_salinity_psu: string | null;
  // ISO weekday planned for the weekly record (1 = Monday ... 7 = Sunday); null when none.
  readonly planned_weekday?: PlannedWeekday | null;
};

export type LabelBoxItem = Pick<
  BoxItem,
  'id' | 'global_code' | 'local_code' | 'status'
> & {
  organization: Pick<Organization, 'id'>;
  species: Pick<Species, 'id' | 'scientific_name'>;
  strain: Pick<Strain, 'code' | 'name'>;
  thermal_zone: Pick<ThermalZoneSummary, 'id' | 'name'> | null;
  to_print: boolean;
  to_print_reason:
    | 'new_box'
    | 'code_changed'
    | 'species_changed'
    | 'strain_name_changed'
    | null;
};

export type PlannedWeekday = 1 | 2 | 3 | 4 | 5 | 6 | 7;

export type BoxInventoryItem = {
  id: number;
  global_code: string;
  local_code: string;
  status: 'pending_review' | 'active' | 'inactive' | 'transferred';
  species: Species;
  thermal_zone: ThermalZoneSummary | null;
  created_on: string;
  inventory_created_on: string;
  latest_measurement: BiologicalMeasurement | null;
  current_polyp_state: CurrentPolypState;
  last_location: BoxLocation | null;
};

export type BoxInventoryResponse = PaginatedResponse<BoxInventoryItem> & {
  summary: {
    pending_review_count: number;
    active_without_location_count: number;
    pending_without_location_count: number;
  };
  filter_options: {
    creation_years: number[];
    reference_date: string;
  };
  selection: {
    eligible_count: number;
    max_count: number;
  };
};

export type BoxInventorySelectionItem = {
  id: number;
  global_code: string;
  status: 'pending_review';
  has_location: boolean;
  species_name: string;
};

export type BoxInventorySelectionResponse = {
  matched_count: number;
  eligible_count: number;
  ineligible_count: number;
  max_count: number;
  results: BoxInventorySelectionItem[];
};

export type BoxQualifyPayload = {
  target_status: 'active' | 'inactive';
  reason?: string;
  reason_missing_from_history?: boolean;
  thermal_zone_id?: number | null;
};

export type BoxDeactivatePayload = {
  reason: string;
};

export type BoxActivatePayload = {
  thermal_zone_id: number;
  notes?: string;
};

export type BoxInitialLocationPayload = {
  thermal_zone_id: number;
  notes?: string;
};

export type BoxInventoryBatchQualifyPayload = {
  box_ids: number[];
  target_status: 'active' | 'inactive';
  reason?: string;
  reason_missing_from_history?: boolean;
};

export type BoxInventoryBatchSuccess = {
  box_id: number;
  global_code: string;
  status: 'active' | 'inactive';
  has_location: boolean;
};

export type BoxInventoryBatchFailure = {
  box_id: number;
  global_code: string | null;
  error: string;
};

export type BoxInventoryBatchResult = {
  requested_count: number;
  success_count: number;
  failure_count: number;
  active_with_location_count: number;
  active_without_location_count: number;
  successes: BoxInventoryBatchSuccess[];
  failures: BoxInventoryBatchFailure[];
};

export type OverviewMeasurementPoint = {
  date: string;
  polyp_count: number;
  polyp_count_estimated?: boolean | null;
  ephyrae_count: number;
  ephyrae_count_estimated?: boolean | null;
  salinity_psu: string | null;
  period_temperature?: RecordPeriodTemperature | null;
  readonly duplicate_of?: number | null;
  readonly environment_source_box?: number | null;
  readonly environment_locations?: readonly BoxLocation[] | null;
};

export type OverviewTemperaturePoint = {
  date: string;
  average_temperature_c: number;
  min_temperature_c?: number | null;
  max_temperature_c?: number | null;
  computed_from_probes?: boolean;
  probe_started?: boolean;
  zone_id?: number;
  zone_name?: string;
};

export type OverviewWeeklyStatus =
  | 'no_day'
  | 'recorded'
  | 'due_today'
  | 'missed'
  | 'upcoming';

export type OverviewPlanning = {
  reference_date: string;
  current_week: string;
  previous_week: string;
  counters: {
    to_record: number;
    done: number;
    anomalies: number;
  };
};

export type OverviewBox = {
  id: number;
  earliest_biological_measurement_on: string | null;
  latest_biological_measurement_on?: string | null;
  history_start_date: string;
  history_end_date: string;
  history_complete?: boolean;
  global_code: string;
  // Shared Species reference, so the card can link to the member species page.
  species_id?: number | null;
  species_name: string;
  strain_code: string;
  planned_weekday: PlannedWeekday | null;
  weekly_status: OverviewWeeklyStatus;
  recorded_current_week: boolean;
  missed_weeks: string[];
  tracked_in_app?: boolean;
  current_polyp_state?: CurrentPolypState;
  thermal_zone: {
    id: number;
    name: string;
  } | null;
  locations: BoxLocation[];
  movements: BoxMovement[];
  // Same projection as box history; drives the shared reconstructed markers.
  historical_transitions?: HistoricalTransition[];
  // Box history deactivations and audit-only reactivations.
  lifecycle_events?: HistoryEvent[];
  measurements: OverviewMeasurementPoint[];
  temperatures: OverviewTemperaturePoint[];
};

export type OverviewResponse = {
  months: number;
  history_start_date: string;
  history_end_date: string;
  complete_history?: boolean;
  planning: OverviewPlanning;
  results: OverviewBox[];
};

export type OverviewPageBox = Pick<
  OverviewBox,
  | 'id'
  | 'earliest_biological_measurement_on'
  | 'global_code'
  | 'species_id'
  | 'species_name'
  | 'strain_code'
  | 'planned_weekday'
  | 'weekly_status'
  | 'recorded_current_week'
  | 'missed_weeks'
  | 'thermal_zone'
> & {
  latest_biological_measurement_on: string | null;
};

export type OverviewPageResponse = {
  months: number;
  history_start_date: string;
  history_end_date: string;
  complete_history: boolean;
  planning: OverviewPlanning;
  results: OverviewPageBox[];
};

export type OverviewChartBatchBox = Pick<
  OverviewBox,
  | 'id'
  | 'earliest_biological_measurement_on'
  | 'locations'
  | 'movements'
  | 'measurements'
  | 'historical_transitions'
  | 'lifecycle_events'
> & {
  temperature_periods: {
    zone_id: number;
    zone_name: string;
    // Inclusive UTC calendar dates.
    start: string;
    end: string;
  }[];
  historical_temperatures: HistoricalTemperaturePoint[];
  temperature_setpoints: BoxSetpointWeek[];
};

export type OverviewChartBatchResponse = {
  months: number;
  history_start_date: string;
  history_end_date: string;
  complete_history: boolean;
  results: OverviewChartBatchBox[];
  temperatures_by_zone: Partial<Record<string, OverviewTemperaturePoint[]>>;
};

export type DnaValidation = {
  id: number;
  evidence_url: string;
  created_by: string;
  created_at: string;
  revision: number;
};

export type DnaValidationMutation =
  | { operation: 'add'; evidence_url: string }
  | { operation: 'update'; evidence_url: string; expected_revision: number }
  | { operation: 'revoke'; expected_revision: number };

export type BoxDetail = BoxItem & {
  dna_validation: DnaValidation | null;
  can_edit_dna_validation: boolean;
  // Whether PATCH /api/boxes/<id>/details/ accepts this actor; Django decides.
  readonly can_edit_details?: boolean;
  // False for a box created by a transplant: its entry date is the transplant date.
  readonly can_edit_entered_on?: boolean;
  // Whether POST /api/boxes/<id>/movements/ (past insertion) accepts this actor.
  readonly can_insert_movement?: boolean;
  // Opaque token a past insertion sends back as expected_revision.
  readonly movement_history_revision?: number;
  created_on: string;
  volume_liters: string | null;
  stop_reason: string;
  stop_reason_missing_from_history: boolean;
  deactivated_on: string | null;
  notes: string;
  lineage: BoxLineage;
  locations: BoxLocation[];
  movements: BoxMovement[];
  biological_measurements: BiologicalMeasurement[];
  biological_timeline: BiologicalTimelineEntry[];
  incoming_subcultures?: IncomingSubculture[];
  readonly duplicate_measurements?: readonly BiologicalMeasurement[];
  readonly identity_history?: readonly BoxIdentityHistory[];
  readonly location_conflicts?: readonly LocationConflict[];
  temperature_history: BoxTemperaturePoint[];
  scan_url: string;
  qr_image_url: string;
  can_create_measurement: boolean;
};

export type BoxIdentityHistory = {
  readonly id: number;
  readonly global_code: string;
  readonly merged_into: number;
  readonly locations: readonly BoxLocation[];
};

export type BoxLocation = {
  id: number;
  thermal_zone: ThermalZoneSummary;
  starts_at: string;
  ends_at: string | null;
  end_date_unknown: boolean;
  notes: string;
};

export type BoxMovementKind =
  | 'ordinary'
  | 'initial_location'
  | 'qualification'
  | 'reactivation'
  | 'unclassified';

/** A past movement, date only: the server stores it at noon Europe/Paris. */
export type BoxMovementInsertionPayload = {
  date: string;
  to_thermal_zone_id: number;
  expected_revision: number;
  notes: string;
};

export type BoxMovementCorrectionPayload = {
  expected_revision: number;
  notes?: string;
  moved_at?: string;
  /** Paris day (YYYY-MM-DD) in another ISO week; Admins only, instead of moved_at. */
  date?: string;
  to_thermal_zone_id?: number;
};

export type BoxMovement = {
  id: number;
  kind?: BoxMovementKind;
  revision?: number;
  iso_week_start?: string | null;
  has_origin_link?: boolean;
  has_destination_link?: boolean;
  from_thermal_zone: ThermalZoneSummary | null;
  to_thermal_zone: ThermalZoneSummary | null;
  moved_at: string;
  notes: string;
  user: string | null;
  user_identity: ReadableUserIdentity | null;
};

export type IncomingSubculture = {
  id: number;
  effective_date: string;
  timestamp: string | null;
  user_identity: ReadableUserIdentity | null;
  allocated_polyps: number | null;
  parent: { id: number; global_code: string };
  notes: string;
};

export type LineageEvent = {
  id: number;
  event_date: string;
  reason: string;
  notes: string;
  user: string | null;
  user_identity: ReadableUserIdentity | null;
};

export type LineageRelation = {
  id: number;
  relationship_type: string;
  box: {
    id: number;
    global_code: string;
    local_code: string;
    status: string;
    species_name: string;
    thermal_zone_name: string | null;
  };
  event: LineageEvent | null;
};

export type BoxLineage = {
  parents: LineageRelation[];
  children: LineageRelation[];
};

export type LineageGraphNode = {
  id: number;
  global_code: string;
  local_code: string;
  status: string;
  species_name: string;
  thermal_zone_name: string | null;
  organization_name: string;
  is_root: boolean;
  // Masked to null for a zone of another institution.
  thermal_zone_id: number | null;
  // Canonical record bounds; null when the box has no record.
  first_record_on: string | null;
  last_record_on: string | null;
  deactivated_on: string | null;
};

export type LineageGraphEdge = {
  id: number;
  source: number;
  target: number;
  relationship_type: string;
  // Polyps given to the child by this subculture; null when unknown, never 0.
  allocated_polyps: number | null;
  event: LineageEvent | null;
};

export type LineageGraph = {
  root_box_id: number;
  nodes: LineageGraphNode[];
  edges: LineageGraphEdge[];
  truncated: boolean;
  max_nodes: number;
};

// GET /api/boxes/<id>/lineage/charts/: the Overview chart batch projection of
// displayed family boxes, with their own stored mother snapshots.
export type FamilySubcultureSnapshot = {
  id: number;
  effective_date: string;
  state_sequence: number | null;
  polyp_count_before: number | null;
  polyp_count_after: number | null;
};

export type FamilyChartBox = OverviewChartBatchBox & {
  subcultures: FamilySubcultureSnapshot[];
  measurements: (OverviewChartBatchBox['measurements'][number] & {
    state_sequence?: number | null;
  })[];
  // Mean of measured daily averages during the box's stays; null when none.
  average_temperature_c: number | null;
  // Current setpoint of the box's location, display only; '0.0' is real.
  location_setpoint_c: string | null;
};

export type FamilyChartsResponse = {
  history_end_date: string;
  results: FamilyChartBox[];
  temperatures_by_zone: OverviewChartBatchResponse['temperatures_by_zone'];
};

export type SubcultureChildPayload = {
  thermal_zone_id: number;
  allocated_polyps?: number | null;
  copy_origin: boolean;
  // Omitted means true: the child inherits the parent's planned weekday.
  copy_planned_weekday?: boolean;
  notes: string;
};

export type SubculturePayload = {
  expected_current_state_revision: string;
  reason: string;
  notes: string;
  children: SubcultureChildPayload[];
};

export type SubcultureResult = {
  id: number;
  parent_box: string;
  event_date: string;
  reason: string;
  notes: string;
  user: string | null;
  user_identity: ReadableUserIdentity | null;
  occurred_at: string;
  parent_polyp_count_before: number;
  allocated_polyp_count: number | null;
  parent_polyp_count_after: number | null;
  parent_state_snapshot: Record<string, unknown>;
  allocations: SubcultureAllocation[];
  children: BoxItem[];
};

export type BoxMovePayload = {
  expected_thermal_zone_id: number | null;
  thermal_zone_id: number;
  moved_at?: string;
  notes: string;
};

export type BoxCreationResolution =
  | { status: 'created'; box: BoxDetail }
  | { status: 'cancelled' };

export type BoxCreationInspection =
  | BoxCreationResolution
  | { status: 'unknown' | 'pending' };

export type BoxCreationIntentResult =
  | BoxCreationResolution
  | { status: 'pending' }
  | { status: 'rejected'; errors: Record<string, unknown> };

export type BoxStrainIdentityIssue =
  | 'code_format'
  | 'number_mismatch'
  | 'origin_mismatch'
  | 'species_code_mismatch'
  | 'local_identity_mismatch';

// Read by Django from the saved Strain code and checked against recorded reference
// fields; "usable" is not a biological certification. The Box number (YYY) is never
// part of this contract.
export type BoxStrainIdentity =
  | {
      status: 'usable';
      prefix: string;
      species_code: string;
      origin_code: string;
      strain_number: string;
      // Optional reference metadata recorded by the active institution.
      recorded_provenance_name: string | null;
    }
  | { status: 'unusable'; reason: BoxStrainIdentityIssue };

export type BoxStrainOption = {
  id: number;
  species: { id: number; scientific_name: string };
  name: string;
  code: string;
  active_box_count: number;
  identity: BoxStrainIdentity;
};

export type BoxCreatePayload = {
  strain: number;
  thermal_zone: number;
  request_id: string;
  entered_on: string;
  volume_liters?: string | null;
  notes?: string;
  // Recorded as the Box's initial measurement on entered_on (ephyrae 0). 0 is a real count.
  initial_polyp_count: number;
  initial_polyp_count_estimated: boolean;
  // Optional DNA evidence for the new Box, same rule as the Box page. Omitted when absent.
  dna_evidence_url?: string;
};

export type BoxCreationIntent = BoxCreatePayload & { resume_token: string };

export type Probe = {
  id: number;
  code: string;
  probe_type: string;
  location: string;
  is_active: boolean;
  /** True when Polypbase collects this probe's readings automatically. */
  is_collected?: boolean;
};

/** Server-authoritative status of the probes that measure a zone. */
export type ZoneProbeMonitoring = {
  has_collected_probes: boolean;
  last_reading_at: string | null;
  manual_entry_available: boolean;
  fallback_after_hours: number;
};

/** One chart point: epoch milliseconds, average, minimum and maximum (null per minute). */
export type ProbeReadingPoint = [number, number, number | null, number | null];

/** Storage provenance: bounds (null end for an observation), exact sum, count, extrema, last observation. */
export type ProbeReadingSource = [
  number,
  number | null,
  string,
  number,
  number,
  number,
  number,
];

/** Server mean with equal probe weights: UTC period start, °C, contributing probes (at least two). */
export type ProbeAveragePoint = [
  periodStartMs: number,
  meanC: number,
  contributingProbes: number,
];

export type ZoneProbeReadings = {
  zone_id: number;
  start: string;
  end: string;
  resolution_minutes: number;
  /** Period values even at minute resolution; absent on older servers. */
  probe_average?: ProbeAveragePoint[];
  /** False only for a local cache preview not covering the entire selected window. */
  coverage_complete?: boolean;
  target_temperature_c: string | null;
  monitoring: ZoneProbeMonitoring;
  probes: Array<{
    id: number;
    code: string;
    location: string;
    is_active: boolean;
    external_channel: number | null;
    /** Configured cadence, used to tell an expected reading from a real gap. */
    sampling_interval_seconds?: number;
    points: ProbeReadingPoint[];
    /** Parallel to points; optional for older API responses. */
    point_sources?: ProbeReadingSource[][];
  }>;
};

export type ThermalZoneMovementDirection = 'arrival' | 'departure';

export type ThermalZoneMovementEvent = {
  // Historical sides have neither a stored period nor a known occurrence.
  location_id: number | null;
  event_type: ThermalZoneMovementDirection;
  occurred_at: string | null;
  temporal_precision?: 'observation_interval';
  transition_id?: string;
  historical_interval?: {
    from_iso_year: number;
    from_iso_week: number;
    to_iso_year: number;
    to_iso_week: number;
  };
  provenance?: Record<string, unknown>;
  box_id: number;
  box_code: string;
  box_status: string;
  related_zone_id: number | null;
  related_zone_name: string | null;
};

export type ThermalZoneMovementWeek = {
  week_start: string;
  iso_year: number;
  iso_week: number;
  entry_count: number;
  exit_count: number;
};

export type ThermalZoneMovementSummary = {
  recent_arrivals: ThermalZoneMovementEvent[];
  recent_departures: ThermalZoneMovementEvent[];
  weeks: ThermalZoneMovementWeek[];
  historical_counts?: { entry_count: number; exit_count: number };
};

export type ZoneSalinityMeasurement = {
  id: number;
  measured_on: string;
  salinity_psu: number | string;
  notes: string;
  created_at: string;
  can_edit: boolean;
  editable_until: string;
};

export type ThermalZoneMonitoring = {
  zone_id: number;
  mean_temperature_c: number | null;
  target_temperature_c: string | null;
  rounded_deviation_c: string | null;
  deviation_level: 'normal' | 'watch' | 'out' | null;
  series: [number, number][];
  window_start?: string;
  window_end?: string;
};

export type LocationSheetMonitoring = Pick<
  ThermalZoneMonitoring,
  'mean_temperature_c' | 'rounded_deviation_c' | 'deviation_level'
>;

export type LocationProbeCandidate = {
  id: number;
  code: string;
  locations: { id: number; name: string }[];
};

export type LocationProbeAssignment = LocationProbeCandidate & {
  assignment_id: number;
  valid_from: string;
  valid_to: string | null;
  placed_in: { id: number; name: string } | null;
  last_reading_at: string | null;
  last_temperature_c: string | null;
};

export type ThermalZone = {
  /** Nested block assignment returned by the location API when supported. */
  block?: LocationBlock | null;
  id: number;
  name: string;
  zone_type: string;
  organization: Organization;
  target_temperature_c: string | null;
  capacity: number | null;
  /** Legacy configured salinity; recurring readings are exposed by latest_salinity. */
  salinity_psu: string | null;
  is_active: boolean;
  box_count: number;
  box_codes?: string[];
  current_polyp_totals: { polyp_count: number; unknown_box_count: number };
  latest_temperature: {
    date: string;
    average_temperature_c: number | string;
    min_temperature_c: number | string | null;
    max_temperature_c: number | string | null;
    measurement_count: number;
    computed_from_probes?: boolean;
  } | null;
  latest_salinity: ZoneSalinityMeasurement | null;
  probes: Probe[];
  probe_monitoring?: ZoneProbeMonitoring;
  thermal_monitoring?: ThermalZoneMonitoring | null;
};

export type Dashboard = {
  stats: {
    boxes_total: number;
    active_boxes: number;
    species_count: number;
    thermal_zones: number;
    measured_polyps: number;
    measured_ephyrae: number;
    current_polyps: number;
    current_polyps_unknown_box_count: number;
  };
  latest_entries: BiologicalMeasurement[];
  recent_accesses: Array<{
    id: number;
    object_id: string;
    description: string;
    metadata?: { box_id?: unknown } | null;
    created_at: string;
    user: string | null;
  }>;
};

export type OverviewGroupingPreference =
  | 'weekday'
  | 'location'
  | 'species'
  | 'none';

export type BoxSearchFilterPreference = 'active' | 'inactive' | 'all';

export type LocationsGroupingPreference = 'block' | 'temperature';

export type UserPreferencePatch = Partial<{
  interface_language: string;
  overview_grouping: OverviewGroupingPreference;
  locations_grouping: LocationsGroupingPreference;
  box_search_filter_desktop: BoxSearchFilterPreference;
  box_search_filter_tablet: BoxSearchFilterPreference;
  box_search_filter_phone: BoxSearchFilterPreference;
  default_organization_id: number | null;
}>;

export type UserProfile = {
  id: number;
  email: string;
  first_name: string;
  last_name: string;
  is_superuser: boolean;
  admin_organization_ids?: number[];
  password_reset_timeout_seconds?: number;
  interface_language: string;
  overview_grouping?: OverviewGroupingPreference;
  locations_grouping?: LocationsGroupingPreference;
  box_search_filter_desktop?: BoxSearchFilterPreference;
  box_search_filter_tablet?: BoxSearchFilterPreference;
  box_search_filter_phone?: BoxSearchFilterPreference;
  default_organization_id?: number | null;
  organizations: Organization[];
  active_organization: Organization | null;
  memberships: Array<{
    organization: {
      id: number;
      name: string;
      slug: string | null;
    };
    role: 'admin' | 'lab_technician' | 'viewer';
    role_label: string;
    is_responsable: boolean;
  }>;
  available_languages: Array<{
    code: string;
    label: string;
  }>;
};

export type MembershipRole = 'admin' | 'lab_technician' | 'viewer';

export type AccountMember = {
  membership_id: number;
  user_id: number;
  full_name: string;
  first_name: string;
  last_name: string;
  email: string;
  organization: {
    id: number;
    name: string;
  };
  role: MembershipRole;
  role_label: string;
  is_responsable: boolean;
  is_active: boolean;
  last_login: string | null;
  is_self: boolean;
  photo_url?: string | null;
};

export type AccountInvitationStatus = 'pending' | 'expired';

// Safe presentation fields only: the API never returns a link, uid or token.
// `id` is the membership id. `expires_at` is null for a legacy invitation whose
// send time was never recorded, which is always expired.
export type AccountInvitation = {
  id: number;
  full_name: string;
  first_name: string;
  last_name: string;
  email: string;
  role: MembershipRole;
  role_label: string;
  status: AccountInvitationStatus;
  email_language: Language;
  expires_at: string | null;
  can_resend: boolean;
};

export type AccountInvitationResendPayload = {
  email_language: Language;
};

export type AccountInvitations = {
  invitations: AccountInvitation[];
  server_time: string;
};

export type AccountInvitationResendResponse = {
  invitation: AccountInvitation;
  server_time: string;
};

export type AccountMemberCreated = AccountMember & {
  invitation: AccountInvitation;
};

export type RoleOption = {
  value: MembershipRole;
  label: string;
};

export type AccountMembers = {
  members: AccountMember[];
  manageable_organizations: Array<{
    id: number;
    name: string;
  }>;
  roles: RoleOption[];
  can_manage_admin_memberships: boolean;
  can_relinquish_responsable: boolean;
};

export type ResponsableRelinquishResponse = {
  member: AccountMember;
  roles: RoleOption[];
  can_manage_admin_memberships: boolean;
  can_relinquish_responsable: boolean;
};

export type AuditFamily =
  | 'measurements'
  | 'transfers'
  | 'subcultures'
  | 'boxes'
  | 'exports'
  | 'environment'
  | 'accounts'
  | 'references';

export type AuditValue = string | number | boolean | null;

export type AuditValueChange = {
  before: AuditValue;
  after: AuditValue;
};

export type AuditValues = Record<string, AuditValue>;
export type AuditChanges = Record<string, AuditValueChange>;

export type AuditBusinessDetails =
  | { type: 'measurement'; values?: AuditValues; changes?: AuditChanges }
  | {
      type: 'subculture';
      parent_global_code?: string;
      child_global_codes?: string[];
      initial_polyp_counts?: Record<string, number>;
      parent_polyp_count_before?: number | null;
      allocated_polyp_count?: number | null;
      parent_polyp_count_after?: number | null;
      allocations?: Array<{
        child_global_code: string;
        allocated_polyps: number | null;
        position?: number;
      }>;
    }
  | {
      type: 'transfer_out';
      destination_organization?: string;
      date?: string;
      polyp_count?: number;
      note?: string;
    }
  | {
      type: 'transfer_import';
      source_global_code?: string;
      source_organization?: string;
    }
  | {
      type: 'box_movement';
      from_zone?: string;
      to_zone?: string;
      moved_at?: string;
      note?: string;
    }
  | {
      type: 'box_status';
      transition?: { from: string; to: string };
      stop_reason?: string;
      stop_reason_missing_from_history?: boolean;
      deactivated_on?: string;
    }
  | {
      type: 'box_inventory_initialization';
      box_count?: number;
      target_status?: string;
    }
  | {
      type: 'export';
      box_count?: number;
      measurement_count?: number;
      week_count?: number;
      filters?: Record<string, AuditValue>;
    }
  | {
      type: 'box' | 'environment' | 'account' | 'reference';
      values?: AuditValues;
      changes?: AuditChanges;
    }
  | { type: 'unknown' };

export type AuditBoxReference = {
  id: number;
  global_code: string;
  species_scientific_name: string;
};

export type AuditContext = {
  measurement?: { id: number };
  subculture?: {
    parent_global_code: string;
    children: Array<{
      global_code: string;
      initial_polyp_count: number | null;
      box_reference?: AuditBoxReference;
    }>;
  };
  transfer?: {
    source_organization: string | null;
    destination_organization: string | null;
    source_global_code: string | null;
  };
  movement?: {
    from_zone: string | null;
    to_zone: string | null;
  };
};

export type MeasurementCorrectionHandle = {
  id: number;
  box_id: number;
  box_code: string;
};

export type PersonalActionResource = {
  type: string;
  account_identity: ReadableUserIdentity | null;
  /** Readable target resolved by the backend; null when none is available. */
  identifier: string | null;
  /** Readable target resolved by the backend; null when none is available. */
  label: string | null;
};

export type PersonalActionDetails = {
  values?: AuditValues;
  changes?: AuditChanges;
};

export type PersonalAction = {
  id: number;
  user_identity: ReadableUserIdentity | null;
  edited_by_identity: ReadableUserIdentity | null;
  created_at: string;
  action: string;
  action_label: string;
  family: AuditFamily;
  resource: PersonalActionResource;
  description: string;
  details: PersonalActionDetails;
  business_details: AuditBusinessDetails;
  box_reference: AuditBoxReference | null;
  context: AuditContext;
};

export type PersonalActionsResponse = {
  results: PersonalAction[];
  limit?: number;
  offset?: number;
  has_more?: boolean;
  next_offset?: number | null;
};

export type NewMemberPayload = {
  first_name: string;
  last_name: string;
  email: string;
  organization_id: number;
  role: MembershipRole;
  email_language: Language;
};

export type ExportOptions = {
  organizations: Array<{
    id: number;
    name: string;
    slug: string | null;
    city: string;
    country: string;
    contact_email: string;
    notes: string;
  }>;
  species: Array<{
    id: number;
    name: string;
  }>;
  strains: Array<{
    id: number;
    code: string;
    species_id: number;
    species_name: string;
  }>;
  boxes: Array<{
    id: number;
    global_code: string;
    local_code: string;
    species_id: number;
    strain_id: number;
    thermal_zone_id: number | null;
    organization_id: number;
  }>;
  zones: Array<{
    id: number;
    name: string;
    organization_id: number;
  }>;
};
