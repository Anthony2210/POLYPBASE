import type { TranslationKey, Translator } from '../i18n';
import type {
  MeasurementCorrectionHandle,
  MembershipRole,
  PlannedWeekday,
} from '../types';
import { auditActionCatalogue } from './auditActionCatalogue.generated';
import { getDecimalSeparator } from './temperatureThresholds';
import { formatWeekdayName } from './weekday';

export type JournalScalar = string | number | boolean | null;

export type JournalChangePair = {
  before: JournalScalar;
  after: JournalScalar;
};

export type JournalDetailValue = JournalScalar | JournalChangePair;

export type JournalRemovedMovement = {
  origin: string;
  destination: string;
  moved_date: string;
  reason: string;
};

export type JournalPersonMember = {
  role: MembershipRole;
  role_label: string;
  is_responsable: boolean;
  organization_name: string;
};

export type JournalPerson =
  | {
      name: string;
      /** Opaque author key, stable inside one institution's journal. */
      key?: string;
      photo_url?: string | null;
      member?: JournalPersonMember | null;
    }
  | {
      label_key: TranslationKey;
      key?: undefined;
      photo_url?: null;
      member?: null;
    };

export type JournalBox = {
  code: string;
  href: string;
  formerly: string | null;
  species: string | null;
};

export type JournalComparison =
  | {
      available: true;
      before: Record<string, JournalScalar>;
      after: Record<string, JournalScalar>;
    }
  | {
      available: false;
      label_key: TranslationKey;
    };

export type JournalProofLink = {
  href: string;
  label_key: TranslationKey;
};

export type JournalEntry = {
  created_at: string;
  person: JournalPerson;
  action_code: string;
  group: string;
  sentence_key: string;
  /** True when an older row lacks a fact the sentence needs: show the action label. */
  sentence_facts_missing?: boolean;
  facts: Record<string, JournalScalar>;
  details: Record<string, JournalDetailValue>;
  movement_removed?: JournalRemovedMovement | null;
  box: JournalBox | null;
  location: string | null;
  comparison: JournalComparison | null;
  proof_link: JournalProofLink | null;
  /** Sanitised stored description, sent only for rows with no catalogue action. */
  recorded_text?: string | null;
  editable_measurement?: MeasurementCorrectionHandle | null;
};

export type JournalTypeOption = {
  code: string;
  group: string;
  sentence_key: string;
  count: number;
};

export type JournalPersonOption = {
  name: string;
};

export type JournalShortcut =
  | 'all'
  | 'all_except_recorded_measurements'
  | 'corrections_only';

export type JournalPeriod = '7d' | '30d' | 'this_month' | 'all' | 'custom';

export type JournalResponse = {
  results: JournalEntry[];
  limit: number;
  total_count: number;
  has_more: boolean;
  next_cursor: string | null;
  period: JournalPeriod;
  timezone: string;
  types: JournalTypeOption[];
  shortcuts: JournalShortcut[];
  people?: JournalPersonOption[];
};

export type BoxModificationsResponse = {
  results: JournalEntry[];
  limit: number;
  total_count: number;
  has_more: boolean;
  next_cursor: string | null;
};

export type JournalMode = 'admin' | 'personal';

export type JournalFilters = {
  search: string;
  types: string[];
  person: string;
  shortcut: JournalShortcut;
  period: JournalPeriod;
  from: string;
  to: string;
};

export type JournalDayGroup = {
  key: string;
  label: string;
  count: number;
  entries: JournalEntry[];
};

export type JournalSentenceToken =
  | { kind: 'text'; key: string; text: string }
  | { kind: 'box'; key: string; code: string };

export const DEFAULT_JOURNAL_FILTERS: JournalFilters = {
  search: '',
  types: [],
  person: '',
  shortcut: 'all',
  period: '7d',
  from: '',
  to: '',
};

const CATALOGUE_ACTION_BY_CODE = new Map<
  string,
  (typeof auditActionCatalogue.actions)[number]
>(auditActionCatalogue.actions.map((action) => [action.code, action]));

const CATALOGUE_GROUP_BY_CODE = new Map<
  string,
  (typeof auditActionCatalogue.groups)[number]
>(auditActionCatalogue.groups.map((group) => [group.code, group]));

const SHORTCUT_LABEL_KEYS: Record<JournalShortcut, TranslationKey> = {
  all: auditActionCatalogue.labels.all as TranslationKey,
  all_except_recorded_measurements: auditActionCatalogue.labels
    .all_except_recorded_measurements as TranslationKey,
  corrections_only: auditActionCatalogue.labels
    .corrections_only as TranslationKey,
};

const FIELD_LABEL_KEYS: Record<string, TranslationKey> = {
  acces_actif: 'auditMetaAccessActive',
  allocated_polyp_count: 'subcultureAllocatedPolyps',
  ancienne_zone: 'auditMetaPreviousZone',
  box_count: 'auditMetaBoxCount',
  capacite: 'auditMetaCapacity',
  code_global: 'auditMetaGlobalCode',
  date: 'auditMetaDate',
  date_deplacement: 'auditMetaMovementDate',
  date_entree: 'boxHeaderTrackingStart',
  ephyrules: 'auditMetaEphyrae',
  ephyrules_estime: 'measurementEstimation',
  global_code: 'auditMetaGlobalCode',
  is_responsable: 'auditMetaResponsableStatus',
  location: 'auditMetaLocation',
  measured_on: 'auditMetaDate',
  measurement_count: 'auditMetaMeasurementCount',
  note: 'auditMetaNote',
  notes: 'auditMetaNotes',
  nouvelle_zone: 'auditMetaNewZone',
  parent_polyp_count_after: 'auditNew',
  parent_polyp_count_before: 'auditPrevious',
  person: 'auditObjectUser',
  planned_weekday: 'plannedWeekdayLabel',
  polypes: 'auditMetaPolyps',
  polypes_estime: 'measurementEstimation',
  probe: 'auditObjectProbe',
  role: 'commonMembershipRole',
  salinite_psu: 'commonSalinityPsu',
  scientific_name: 'taxonomyScientificName',
  species_name: 'auditObjectSpecies',
  status: 'auditMetaStatus',
  statut: 'auditMetaStatus',
  strain_code: 'auditObjectStrain',
  temperature_c: 'auditMetaMeasuredTemperature',
  temperature_consigne: 'commonTargetTemperature',
  temperature_out_threshold_c: 'institutionSettingsOutThresholdLabel',
  temperature_watch_threshold_c: 'institutionSettingsWatchThresholdLabel',
  volume_litres: 'auditMetaVolumeLiters',
  week_count: 'auditMetaWeekCount',
  worms_aphia_id: 'auditFieldWormsAphiaId',
};

const STATUS_VALUE_KEYS: Record<string, TranslationKey> = {
  active: 'auditValueActive',
  admin: 'auditValueAdmin',
  bad: 'auditValueBad',
  dead: 'auditValueDead',
  good: 'auditValueGood',
  inactive: 'auditValueInactive',
  lab_technician: 'auditValueLabTechnician',
  medium: 'auditValueMedium',
  pending_review: 'auditValuePendingReview',
  viewer: 'auditValueViewer',
};

const ISO_DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/;
const ISO_DATETIME_PATTERN = /^\d{4}-\d{2}-\d{2}T/;
const DECIMAL_NUMBER_PATTERN = /^-?\d+\.\d+$/;

const IMPLICIT_DETAIL_FIELDS_BY_ACTION: Record<string, ReadonlySet<string>> = {
  box_planned_weekday_updated: new Set(['planned_weekday']),
  manual_salinity_corrected: new Set(['salinite_psu']),
  manual_salinity_recorded: new Set(['salinite_psu']),
  manual_temperature_recorded: new Set(['temperature_c']),
};

const ACTION_CONNECTOR_PATTERN =
  /^(.*?)(\s+(?:pour|for|de|à|of|to|from)\s+|\s*:\s*)$/i;

export function getBrowserTimeZone(): string {
  try {
    const resolved = Intl.DateTimeFormat().resolvedOptions().timeZone;
    return resolved && typeof resolved === 'string' ? resolved : 'UTC';
  } catch {
    return 'UTC';
  }
}

export function isJournalChangePair(
  value: JournalDetailValue,
): value is JournalChangePair {
  return (
    typeof value === 'object' &&
    value !== null &&
    'before' in value &&
    'after' in value
  );
}

export function isCustomPeriodValid(from: string, to: string): boolean {
  if (!ISO_DATE_PATTERN.test(from) || !ISO_DATE_PATTERN.test(to)) return false;
  return to >= from;
}

export function hasActiveJournalFilters(
  filters: JournalFilters,
  mode: JournalMode,
): boolean {
  if (filters.search.trim()) return true;
  if (filters.types.length > 0) return true;
  if (mode === 'admin' && filters.person) return true;
  if (filters.shortcut !== 'all') return true;
  if (filters.period !== '7d') return true;
  return false;
}

export function buildJournalQuery({
  mode,
  filters,
  timeZone,
  limit,
  cursor,
}: {
  mode: JournalMode;
  filters: JournalFilters;
  timeZone: string;
  limit: number;
  cursor?: string | null;
}): string {
  const params = new URLSearchParams();
  params.set('period', filters.period);
  params.set('timezone', timeZone);
  params.set('limit', String(limit));
  if (filters.shortcut !== 'all') {
    params.set('shortcut', filters.shortcut);
  }
  const trimmedSearch = filters.search.trim();
  if (trimmedSearch) {
    params.set('search', trimmedSearch);
  }
  if (filters.types.length > 0) {
    params.set('type', filters.types.join(','));
  }
  if (mode === 'admin' && filters.person) {
    params.set('person', filters.person);
  }
  if (filters.period === 'custom' && filters.from && filters.to) {
    params.set('from', filters.from);
    params.set('to', filters.to);
  }
  if (cursor) {
    params.set('cursor', cursor);
  }
  return params.toString();
}

export function getJournalShortcutLabel(
  shortcut: JournalShortcut,
  t: Translator,
): string {
  return t(SHORTCUT_LABEL_KEYS[shortcut]);
}

export function getJournalGroupLabel(groupCode: string, t: Translator): string {
  const group = CATALOGUE_GROUP_BY_CODE.get(groupCode);
  return group ? t(group.label_key as TranslationKey) : groupCode;
}

export function getJournalTypeLabel(
  option: Pick<JournalTypeOption, 'code' | 'sentence_key'>,
  t: Translator,
): string {
  const catalogueAction = CATALOGUE_ACTION_BY_CODE.get(option.code);
  const fallbackKey =
    catalogueAction && 'fallback_sentence_key' in catalogueAction
      ? (catalogueAction.fallback_sentence_key as TranslationKey)
      : null;
  if (fallbackKey) {
    return t(fallbackKey);
  }
  const raw = translateSafe(option.sentence_key, t);
  return raw
    .replace(/\s+(?:pour|for|de|of|à|to|vers|depuis|from)\s+\{[^}]+\}/gi, '')
    .replace(/\s*[:：]\s*\{[^}]+\}/g, '')
    .replace(/\{[^}]+\}の/g, '')
    .replace(/\s*\{[^}]+\}\s*/g, ' ')
    .replace(/\s{2,}/g, ' ')
    .trim();
}

export function translateSafe(key: string, t: Translator): string {
  try {
    const value = t(key as TranslationKey);
    return value || t('auditActionLegacyGenericText');
  } catch {
    return t('auditActionLegacyGenericText');
  }
}

export function resolveJournalPerson(
  person: JournalPerson,
  t: Translator,
): string {
  if ('name' in person && person.name) return person.name;
  if ('label_key' in person && person.label_key) {
    return translateSafe(person.label_key, t);
  }
  return t('auditPersonUnknownAuthor');
}

export function getJournalDayKey(isoDate: string, timeZone: string): string {
  const parsed = new Date(isoDate);
  if (Number.isNaN(parsed.getTime())) return 'unknown';
  try {
    return new Intl.DateTimeFormat('en-CA', {
      timeZone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    }).format(parsed);
  } catch {
    return parsed.toISOString().slice(0, 10);
  }
}

function getPreviousDayKey(dayKey: string): string {
  const [year, month, day] = dayKey.split('-').map(Number);
  if (!year || !month || !day) return '';
  const previous = new Date(Date.UTC(year, month - 1, day - 1));
  return previous.toISOString().slice(0, 10);
}

function capitalizeFirst(value: string): string {
  return value ? value.charAt(0).toUpperCase() + value.slice(1) : value;
}

export function formatJournalDayHeading(
  isoDate: string,
  timeZone: string,
  locale: string,
  t?: Translator,
  now: Date = new Date(),
): string {
  const parsed = new Date(isoDate);
  if (Number.isNaN(parsed.getTime())) return isoDate;
  const todayKey = getJournalDayKey(now.toISOString(), timeZone);
  const yesterdayKey = getPreviousDayKey(todayKey);
  const entryKey = getJournalDayKey(isoDate, timeZone);
  const includeYear =
    todayKey !== 'unknown' &&
    entryKey !== 'unknown' &&
    entryKey.slice(0, 4) !== todayKey.slice(0, 4);
  try {
    const formatted = new Intl.DateTimeFormat(locale, {
      timeZone,
      weekday: 'long',
      day: 'numeric',
      month: 'long',
      ...(includeYear ? { year: 'numeric' } : {}),
    }).format(parsed);
    if (t && entryKey === todayKey) {
      return t('auditJournalDayToday').replace('{date}', formatted);
    }
    if (t && entryKey === yesterdayKey) {
      return t('auditJournalDayYesterday').replace('{date}', formatted);
    }
    return capitalizeFirst(formatted);
  } catch {
    return isoDate.slice(0, 10);
  }
}

export function formatJournalCompactTime(
  isoDate: string,
  timeZone: string,
  locale: string,
  now: Date = new Date(),
): string {
  const parsed = new Date(isoDate);
  if (Number.isNaN(parsed.getTime())) return '--:--';
  const todayKey = getJournalDayKey(now.toISOString(), timeZone);
  const entryKey = getJournalDayKey(isoDate, timeZone);
  if (entryKey === todayKey) {
    return formatJournalTime(isoDate, timeZone, locale);
  }
  try {
    const weekday = new Intl.DateTimeFormat(locale, {
      timeZone,
      weekday: 'short',
    }).format(parsed);
    return capitalizeFirst(weekday);
  } catch {
    return formatJournalTime(isoDate, timeZone, locale);
  }
}

export function splitActionConnector(text: string): {
  action: string;
  connector: string;
} {
  const match = ACTION_CONNECTOR_PATTERN.exec(text);
  if (match && match[1].trim().length > 0) {
    return { action: match[1], connector: match[2] };
  }
  return { action: text, connector: '' };
}

export function formatJournalPlainSentence(
  entry: JournalEntry,
  t: Translator,
): string {
  const { tokens, hasBoxToken } = splitJournalSentence(entry, t);
  const box = entry.box;
  const boxText = box
    ? box.formerly
      ? `${box.code} ${t('auditJournalFormerly').replace('{code}', box.formerly)}`
      : box.code
    : '';
  let result = tokens
    .map((token) => (token.kind === 'box' ? boxText : token.text))
    .join('');
  if (box && !hasBoxToken) {
    result = result ? `${result} ${boxText}` : boxText;
  }
  return result.trim();
}

export function shouldOmitJournalFieldLabel(
  actionCode: string,
  field: string,
): boolean {
  return IMPLICIT_DETAIL_FIELDS_BY_ACTION[actionCode]?.has(field) ?? false;
}

export function formatJournalTime(
  isoDate: string,
  timeZone: string,
  locale: string,
): string {
  const parsed = new Date(isoDate);
  if (Number.isNaN(parsed.getTime())) return '--:--';
  try {
    return new Intl.DateTimeFormat(locale, {
      timeZone,
      hour: '2-digit',
      minute: '2-digit',
    }).format(parsed);
  } catch {
    return parsed.toISOString().slice(11, 16);
  }
}

export function formatJournalDateTime(
  isoDate: string,
  timeZone: string,
  locale: string,
): string {
  const parsed = new Date(isoDate);
  if (Number.isNaN(parsed.getTime())) return isoDate;
  try {
    return new Intl.DateTimeFormat(locale, {
      timeZone,
      dateStyle: 'medium',
      timeStyle: 'short',
    }).format(parsed);
  } catch {
    return parsed.toISOString();
  }
}

export function groupJournalEntriesByDay(
  entries: JournalEntry[],
  timeZone: string,
  locale: string,
  t?: Translator,
  now?: Date,
): JournalDayGroup[] {
  const groups = new Map<string, JournalDayGroup>();
  for (const entry of entries) {
    const key = getJournalDayKey(entry.created_at, timeZone);
    const existing = groups.get(key);
    if (existing) {
      existing.entries.push(entry);
      existing.count += 1;
    } else {
      groups.set(key, {
        key,
        label: formatJournalDayHeading(
          entry.created_at,
          timeZone,
          locale,
          t,
          now,
        ),
        count: 1,
        entries: [entry],
      });
    }
  }
  return [...groups.values()];
}

export function stripBoxPlaceholder(template: string): string {
  return template
    .replace(/\s+(?:pour|for|de|of|à|to|vers|depuis|from)\s+\{boxCode\}/gi, '')
    .replace(/\s*[:：]\s*\{boxCode\}/g, '')
    .replace(/\{boxCode\}の/g, '')
    .replace(/\s*\{boxCode\}\s*/g, ' ')
    .replace(/\s{2,}/g, ' ')
    .trim();
}

export function splitJournalSentence(
  entry: JournalEntry,
  t: Translator,
  sentenceOverride?: string,
  options?: { hideBox?: boolean },
): { tokens: JournalSentenceToken[]; hasBoxToken: boolean } {
  const hideBox = options?.hideBox === true;
  const rawTemplate =
    sentenceOverride ??
    (entry.sentence_facts_missing
      ? getJournalTypeLabel(
          { code: entry.action_code, sentence_key: entry.sentence_key },
          t,
        )
      : translateSafe(entry.sentence_key, t));
  const template = hideBox ? stripBoxPlaceholder(rawTemplate) : rawTemplate;
  const tokens: JournalSentenceToken[] = [];
  let hasBoxToken = false;
  const placeholderRegex = /\{([a-zA-Z0-9_]+)\}/g;
  let lastIndex = 0;

  for (const match of template.matchAll(placeholderRegex)) {
    const start = match.index ?? 0;
    if (start > lastIndex) {
      tokens.push({
        kind: 'text',
        key: `text:${lastIndex}`,
        text: template.slice(lastIndex, start),
      });
    }
    const factName = match[1];
    const factValue = entry.facts[factName];
    const factText =
      factValue === null || factValue === undefined ? '' : String(factValue);

    if (
      !hideBox &&
      entry.box &&
      (factName === 'boxCode' || (factText && factText === entry.box.code))
    ) {
      tokens.push({ kind: 'box', key: `box:${start}`, code: entry.box.code });
      hasBoxToken = true;
    } else if (factText) {
      tokens.push({ kind: 'text', key: `fact:${start}`, text: factText });
    }
    lastIndex = start + match[0].length;
  }

  if (lastIndex < template.length) {
    tokens.push({
      kind: 'text',
      key: `text:${lastIndex}`,
      text: template.slice(lastIndex),
    });
  }

  return { tokens, hasBoxToken };
}

export function getJournalFieldLabel(
  field: string,
  t: Translator,
  group?: string,
): string {
  if (group === 'measurements' && (field === 'note' || field === 'notes')) {
    return t('observation');
  }
  const key = FIELD_LABEL_KEYS[field];
  return key ? t(key) : field;
}

export function formatJournalScalar(
  field: string,
  value: JournalScalar | undefined,
  locale: string,
  t: Translator,
  timeZone = 'UTC',
): string {
  if (value === null || value === undefined || value === '') {
    if (field === 'planned_weekday') return t('plannedWeekdayValueNone');
    if (field === 'worms_aphia_id') return t('auditValueNoAphiaId');
    return t('auditValueNotSpecified');
  }
  if (typeof value === 'boolean') {
    return t(value ? 'auditValueYes' : 'auditValueNo');
  }
  if (field === 'planned_weekday') {
    const weekday = Number(value);
    if (Number.isInteger(weekday) && weekday >= 1 && weekday <= 7) {
      return formatWeekdayName(weekday as PlannedWeekday, locale);
    }
  }
  if (typeof value === 'number') {
    const separator = getDecimalSeparator(locale);
    const text = String(value).replace('.', separator);
    if (
      field === 'temperature_c' ||
      field === 'temperature_consigne' ||
      field === 'temperature_watch_threshold_c' ||
      field === 'temperature_out_threshold_c'
    ) {
      return `${text} °C`;
    }
    if (field === 'salinite_psu') {
      return `${text} PSU`;
    }
    if (field === 'volume_litres') {
      return `${text} L`;
    }
    return text;
  }
  const normalized = value.trim();
  if (DECIMAL_NUMBER_PATTERN.test(normalized)) {
    const separator = getDecimalSeparator(locale);
    const formatted = normalized.replace('.', separator);
    if (field === 'volume_litres') {
      return `${formatted} L`;
    }
    return formatted;
  }
  const statusKey = STATUS_VALUE_KEYS[normalized.toLowerCase()];
  if (
    statusKey &&
    (field === 'statut' || field === 'status' || field === 'role')
  ) {
    return t(statusKey);
  }
  if (field === 'date_deplacement' && ISO_DATETIME_PATTERN.test(normalized)) {
    return formatJournalDateTime(normalized, timeZone, locale);
  }
  if (
    (field === 'date' ||
      field === 'date_entree' ||
      field === 'measured_on' ||
      field === 'date_deplacement') &&
    ISO_DATE_PATTERN.test(normalized)
  ) {
    try {
      return new Intl.DateTimeFormat(locale, {
        dateStyle: 'medium',
        timeZone: 'UTC',
      }).format(new Date(`${normalized}T00:00:00Z`));
    } catch {
      return normalized;
    }
  }
  return normalized;
}

export function getJournalEntryKey(entry: JournalEntry, index: number): string {
  return `${entry.created_at}:${entry.action_code}:${entry.box?.code ?? ''}:${index}`;
}
