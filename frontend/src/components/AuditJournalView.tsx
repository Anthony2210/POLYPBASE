import { Check, ChevronDown, ChevronUp, Search, X } from 'lucide-react';
import {
  useCallback,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
} from 'react';
import { createPortal } from 'react-dom';

import { apiGet } from '../api/client';
import { useAnchoredPopover } from '../hooks/useAnchoredPopover';
import { getLanguageLocale, type Translator } from '../i18n';
import type { MeasurementCorrectionHandle } from '../types';
import { auditActionCatalogue } from '../utils/auditActionCatalogue.generated';
import {
  buildJournalQuery,
  DEFAULT_JOURNAL_FILTERS,
  formatJournalDateTime,
  formatJournalScalar,
  formatJournalTime,
  getBrowserTimeZone,
  getJournalEntryKey,
  getJournalFieldLabel,
  getJournalGroupLabel,
  getJournalShortcutLabel,
  getJournalTypeLabel,
  groupJournalEntriesByDay,
  hasActiveJournalFilters,
  isCustomPeriodValid,
  isJournalChangePair,
  type JournalComparison,
  type JournalEntry,
  type JournalFilters,
  type JournalMode,
  type JournalPeriod,
  type JournalPersonOption,
  type JournalResponse,
  type JournalScalar,
  type JournalShortcut,
  type JournalTypeOption,
  resolveJournalPerson,
  shouldOmitJournalFieldLabel,
  splitActionConnector,
  splitJournalSentence,
  translateSafe,
} from '../utils/auditJournal';
import { followEntityLink } from '../utils/entityLink';
import { fillTemplate } from '../utils/template';
import { getErrorMessage } from '../utils/errors';
import FilterBar from './FilterBar';
import PolypbaseIcon from './PolypbaseIcon';
import { RowActionMenu } from './RowActionMenu';
import styles from './AuditJournalView.module.css';
import { EmptyState } from './states/EmptyState';
import { InlineError } from './states/InlineError';
import { ListRefreshIndicator } from './states/ListRefreshIndicator';
import { LoadingState } from './states/LoadingBlock';
import { StaleDataBanner } from './states/StaleDataBanner';

const JOURNAL_PAGE_LIMIT = 40;
const SEARCH_DEBOUNCE_MS = 250;

const GROUP_ORDER = new Map<string, number>(
  auditActionCatalogue.groups.map((group) => [group.code, group.order]),
);

const SHORTCUT_ORDER: readonly JournalShortcut[] = [
  'all',
  'all_except_recorded_measurements',
  'corrections_only',
];

export type AuditJournalViewProps = {
  activeOrganizationId: number | null;
  mode: JournalMode;
  onEditMeasurement?: (measurement: MeasurementCorrectionHandle) => void;
  onOpenBoxByCode: (code: string) => void;
  t: Translator;
  timeZone?: string;
};

function ChangePair({
  field,
  before,
  after,
  locale,
  t,
}: {
  field: string;
  before: JournalScalar | undefined;
  after: JournalScalar | undefined;
  locale: string;
  t: Translator;
}) {
  const beforeText = formatJournalScalar(field, before, locale, t);
  const afterText = formatJournalScalar(field, after, locale, t);
  return (
    <span className={styles.changePair}>
      <span className={styles.valueBefore}>
        <span className="sr-only">{t('auditPrevious')}: </span>
        {beforeText}
      </span>
      <span className={styles.changeArrow} aria-hidden="true">
        →
      </span>
      <span className={styles.valueAfter}>
        <span className="sr-only">{t('auditNew')}: </span>
        {afterText}
      </span>
    </span>
  );
}

export function JournalSentence({
  entry,
  onOpenBoxByCode,
  t,
  compact = false,
}: {
  entry: JournalEntry;
  onOpenBoxByCode: (code: string) => void;
  t: Translator;
  compact?: boolean;
}) {
  const { tokens, hasBoxToken } = splitJournalSentence(entry, t);
  const box = entry.box;

  function renderBoxInline() {
    if (!box) return null;
    return (
      <>
        <a
          className={compact ? `${styles.boxLink} entity-link` : styles.boxLink}
          href={box.href}
          onClick={(event) =>
            followEntityLink(event, () => onOpenBoxByCode(box.code))
          }
        >
          {box.code}
        </a>
        {box.formerly ? (
          <span className={styles.formerly}>
            {t('auditJournalFormerly').replace('{code}', box.formerly)}
          </span>
        ) : null}
        {box.species && !compact ? (
          <em className={styles.species}>{box.species}</em>
        ) : null}
      </>
    );
  }

  return (
    <>
      {tokens.map((token, index) => {
        if (token.kind === 'box') {
          return <span key={token.key}>{renderBoxInline()}</span>;
        }
        const precedesBox =
          tokens[index + 1]?.kind === 'box' ||
          (Boolean(box) && !hasBoxToken && index === tokens.length - 1);
        if (precedesBox) {
          const { action, connector } = splitActionConnector(token.text);
          return (
            <span key={token.key}>
              <span className={styles.actionLabel}>{action}</span>
              {connector}
            </span>
          );
        }
        return (
          <span className={styles.actionLabel} key={token.key}>
            {token.text}
          </span>
        );
      })}
      {box && !hasBoxToken ? <> {renderBoxInline()}</> : null}
    </>
  );
}

function ComparisonPanel({
  comparison,
  locale,
  panelId,
  t,
}: {
  comparison: JournalComparison;
  locale: string;
  panelId: string;
  t: Translator;
}) {
  if (!comparison.available) {
    return (
      <div className={styles.comparisonPanel} id={panelId}>
        <p className={styles.comparisonUnavailable}>
          {translateSafe(comparison.label_key, t)}
        </p>
      </div>
    );
  }

  const fields = Array.from(
    new Set([
      ...Object.keys(comparison.before),
      ...Object.keys(comparison.after),
    ]),
  );

  return (
    <div className={styles.comparisonPanel} id={panelId}>
      <h4 className={styles.comparisonHeading}>
        {t('auditJournalComparisonHeading')}
      </h4>
      <dl className={styles.comparisonList}>
        {fields.map((field) => (
          <div key={field} style={{ display: 'contents' }}>
            <dt>{getJournalFieldLabel(field, t)}</dt>
            <dd>
              <ChangePair
                field={field}
                before={comparison.before[field]}
                after={comparison.after[field]}
                locale={locale}
                t={t}
              />
            </dd>
          </div>
        ))}
      </dl>
    </div>
  );
}

function JournalRow({
  entry,
  locale,
  mode,
  onEditMeasurement,
  onOpenBoxByCode,
  t,
  timeZone,
}: {
  entry: JournalEntry;
  locale: string;
  mode: JournalMode;
  onEditMeasurement?: (measurement: MeasurementCorrectionHandle) => void;
  onOpenBoxByCode: (code: string) => void;
  t: Translator;
  timeZone: string;
}) {
  const [isExpanded, setIsExpanded] = useState(false);
  const panelId = useId();
  const isCorrection = entry.comparison !== null;
  const editableMeasurement =
    mode === 'admin' ? entry.editable_measurement : null;
  const author = mode === 'admin' ? resolveJournalPerson(entry.person, t) : '';
  const detailEntries = Object.entries(entry.details);
  const inlineFacts: Array<
    | { key: string; kind: 'location'; text: string }
    | {
        key: string;
        kind: 'detail';
        field: string;
        value: JournalEntry['details'][string];
      }
  > = [
    ...(entry.location
      ? [
          {
            key: '__location__',
            kind: 'location' as const,
            text: entry.location,
          },
        ]
      : []),
    ...detailEntries.map(([field, value]) => ({
      key: field,
      kind: 'detail' as const,
      field,
      value,
    })),
  ];

  return (
    <li
      className={`admin-audit-entry${isExpanded ? ' is-expanded' : ''}`}
      data-family={entry.group}
    >
      <article
        className={
          mode === 'admin'
            ? 'admin-audit-row'
            : `admin-audit-row ${styles.rowPersonal}`
        }
      >
        <time
          className="admin-audit-time"
          dateTime={entry.created_at}
          title={formatJournalDateTime(entry.created_at, timeZone, locale)}
        >
          {formatJournalTime(entry.created_at, timeZone, locale)}
        </time>

        {mode === 'admin' ? (
          <strong className="admin-audit-author" title={author}>
            {author}
          </strong>
        ) : null}

        <div className="admin-audit-main">
          <p className="admin-audit-summary">
            <JournalSentence
              entry={entry}
              onOpenBoxByCode={onOpenBoxByCode}
              t={t}
            />
            {entry.proof_link ? (
              <a
                className={`${styles.proofLink} entity-link`}
                href={entry.proof_link.href}
                target="_blank"
                rel="noopener noreferrer"
              >
                {translateSafe(entry.proof_link.label_key, t)}
              </a>
            ) : null}
          </p>

          {inlineFacts.length > 0 ? (
            <p className={styles.inlineSummary}>
              {inlineFacts.map((fact, index) => {
                if (fact.kind === 'location') {
                  return (
                    <span className={styles.inlineItem} key={fact.key}>
                      {index > 0 ? (
                        <span
                          className={styles.inlineSeparator}
                          aria-hidden="true"
                        >
                          /
                        </span>
                      ) : null}
                      <span className={styles.inlineLabel}>{fact.text}</span>
                    </span>
                  );
                }
                const omitLabel = shouldOmitJournalFieldLabel(
                  entry.action_code,
                  fact.field,
                );
                return (
                  <span className={styles.inlineItem} key={fact.key}>
                    {index > 0 ? (
                      <span
                        className={styles.inlineSeparator}
                        aria-hidden="true"
                      >
                        /
                      </span>
                    ) : null}
                    {!omitLabel ? (
                      <span className={styles.inlineLabel}>
                        {getJournalFieldLabel(fact.field, t)}{' '}
                      </span>
                    ) : null}
                    {isJournalChangePair(fact.value) ? (
                      <ChangePair
                        field={fact.field}
                        before={fact.value.before}
                        after={fact.value.after}
                        locale={locale}
                        t={t}
                      />
                    ) : (
                      <span className={styles.inlineValue}>
                        {formatJournalScalar(fact.field, fact.value, locale, t)}
                      </span>
                    )}
                  </span>
                );
              })}
            </p>
          ) : null}
        </div>

        <div className="admin-audit-row-actions">
          {editableMeasurement && onEditMeasurement ? (
            <RowActionMenu
              actions={[
                {
                  action: 'correct-measurement',
                  label: t('auditCorrectMeasurement'),
                },
              ]}
              ariaLabel={fillTemplate(t('auditRowActions'), {
                target: editableMeasurement.box_code,
              })}
              onAction={() => onEditMeasurement(editableMeasurement)}
            />
          ) : null}
          {isCorrection ? (
            <button
              type="button"
              className={styles.expandButton}
              aria-expanded={isExpanded}
              aria-controls={panelId}
              aria-label={t('auditJournalComparisonToggle')}
              onClick={() => setIsExpanded((open) => !open)}
            >
              {isExpanded ? <ChevronUp size={18} /> : <ChevronDown size={18} />}
            </button>
          ) : null}
        </div>
      </article>

      {isCorrection && isExpanded && entry.comparison ? (
        <ComparisonPanel
          comparison={entry.comparison}
          locale={locale}
          panelId={panelId}
          t={t}
        />
      ) : null}
    </li>
  );
}

function TypeFilterDropdown({
  selectedShortcut,
  selectedTypes,
  shortcuts,
  typeOptions,
  onSelectShortcut,
  onToggleType,
  t,
}: {
  selectedShortcut: JournalShortcut;
  selectedTypes: string[];
  shortcuts: readonly JournalShortcut[];
  typeOptions: JournalTypeOption[];
  onSelectShortcut: (shortcut: JournalShortcut) => void;
  onToggleType: (code: string) => void;
  t: Translator;
}) {
  const [isOpen, setIsOpen] = useState(false);
  const labelId = useId();
  // biome-ignore lint/correctness/useExhaustiveDependencies: anchorRef is a stable ref from useAnchoredPopover.
  const close = useCallback((restoreFocus = false) => {
    setIsOpen(false);
    if (restoreFocus) anchorRef.current?.focus({ preventScroll: true });
  }, []);
  const { anchorRef, panelRef, position, id } =
    useAnchoredPopover<HTMLButtonElement>(isOpen, close, 'start');

  useEffect(() => {
    if (!isOpen) return;
    const panel = panelRef.current;
    if (!panel) return;

    function getFocusableElements(): HTMLElement[] {
      if (!panel) return [];
      return Array.from(
        panel.querySelectorAll<HTMLElement>(
          'button:not(:disabled), input:not(:disabled), [tabindex]:not([tabindex="-1"])',
        ),
      );
    }

    const focusables = getFocusableElements();
    (focusables[0] ?? panel).focus({ preventScroll: true });

    function handleKeyDown(event: KeyboardEvent) {
      if (event.key !== 'Tab') return;
      const items = getFocusableElements();
      if (items.length === 0) {
        event.preventDefault();
        panel?.focus({ preventScroll: true });
        return;
      }
      const first = items[0];
      const last = items[items.length - 1];
      const active = document.activeElement;
      if (event.shiftKey) {
        if (active === first || !panel?.contains(active)) {
          event.preventDefault();
          last.focus({ preventScroll: true });
        }
      } else if (active === last || !panel?.contains(active)) {
        event.preventDefault();
        first.focus({ preventScroll: true });
      }
    }

    panel.addEventListener('keydown', handleKeyDown);
    return () => {
      panel.removeEventListener('keydown', handleKeyDown);
    };
  }, [isOpen, panelRef]);

  const groupedTypes = useMemo(() => {
    const groups = new Map<string, JournalTypeOption[]>();
    for (const option of typeOptions) {
      const list = groups.get(option.group) ?? [];
      list.push(option);
      groups.set(option.group, list);
    }
    return [...groups.entries()].sort(
      ([a], [b]) =>
        (GROUP_ORDER.get(a) ?? Number.MAX_SAFE_INTEGER) -
        (GROUP_ORDER.get(b) ?? Number.MAX_SAFE_INTEGER),
    );
  }, [typeOptions]);

  const isActive = selectedTypes.length > 0 || selectedShortcut !== 'all';
  const triggerSummary =
    selectedTypes.length === 1
      ? t('auditJournalTypesSelectedOne')
      : selectedTypes.length > 1
        ? t('auditJournalTypesSelectedMany').replace(
            '{count}',
            String(selectedTypes.length),
          )
        : getJournalShortcutLabel(selectedShortcut, t);

  return (
    <div className={styles.filterGroup}>
      <span className={styles.filterLabel} id={labelId}>
        {t('auditMetaType')}
      </span>
      <button
        ref={anchorRef}
        type="button"
        className={[
          styles.typeTrigger,
          isActive ? styles.typeTriggerActive : '',
        ]
          .filter(Boolean)
          .join(' ')}
        aria-labelledby={labelId}
        aria-expanded={isOpen}
        aria-controls={isOpen ? id : undefined}
        aria-haspopup="dialog"
        onClick={() => setIsOpen((open) => !open)}
      >
        <span className={styles.selectValue}>{triggerSummary}</span>
        <PolypbaseIcon name="chevron-down" size={14} aria-hidden="true" />
      </button>

      {isOpen && typeof document !== 'undefined'
        ? createPortal(
            <div
              ref={panelRef}
              id={id}
              className={`${styles.typePopover} anchored-popover`}
              role="dialog"
              aria-label={t('auditMetaType')}
              tabIndex={-1}
              style={{
                top: position.top,
                left: position.left,
                visibility: position.visibility,
              }}
            >
              <div className={styles.popoverSection}>
                <h3 className={styles.popoverHeading}>
                  {t('auditJournalShortcutsLabel')}
                </h3>
                <div className={styles.shortcutList}>
                  {shortcuts.map((shortcut) => {
                    const active =
                      selectedTypes.length === 0 &&
                      selectedShortcut === shortcut;
                    return (
                      <button
                        key={shortcut}
                        type="button"
                        className={[
                          styles.shortcutButton,
                          active ? styles.shortcutButtonActive : '',
                        ]
                          .filter(Boolean)
                          .join(' ')}
                        aria-pressed={active}
                        onClick={() => {
                          onSelectShortcut(shortcut);
                          close(true);
                        }}
                      >
                        <span>{getJournalShortcutLabel(shortcut, t)}</span>
                        {active ? <Check size={16} aria-hidden="true" /> : null}
                      </button>
                    );
                  })}
                </div>
              </div>

              {groupedTypes.length > 0 ? (
                <div className={styles.popoverSection}>
                  <div className={styles.typeGroupList}>
                    {groupedTypes.map(([groupCode, options]) => (
                      <div className={styles.typeGroup} key={groupCode}>
                        <h4 className={styles.typeGroupTitle}>
                          {getJournalGroupLabel(groupCode, t)}
                        </h4>
                        {options.map((option) => {
                          const checked = selectedTypes.includes(option.code);
                          const disabled = option.count === 0 && !checked;
                          return (
                            <label
                              key={option.code}
                              className={[
                                styles.typeOption,
                                disabled ? styles.typeOptionDisabled : '',
                              ]
                                .filter(Boolean)
                                .join(' ')}
                              aria-disabled={disabled || undefined}
                            >
                              <input
                                type="checkbox"
                                className={styles.typeCheckbox}
                                checked={checked}
                                disabled={disabled}
                                onChange={() => onToggleType(option.code)}
                              />
                              <span className={styles.typeOptionLabel}>
                                {getJournalTypeLabel(option, t)}
                              </span>
                              <span className={styles.typeOptionCount}>
                                {option.count}
                              </span>
                            </label>
                          );
                        })}
                      </div>
                    ))}
                  </div>
                </div>
              ) : null}
            </div>,
            anchorRef.current?.closest('[role="dialog"]') ?? document.body,
          )
        : null}
    </div>
  );
}

export default function AuditJournalView({
  activeOrganizationId,
  mode,
  onEditMeasurement,
  onOpenBoxByCode,
  t,
  timeZone: explicitTimeZone,
}: AuditJournalViewProps) {
  const displayTimeZone = useMemo(
    () => explicitTimeZone || getBrowserTimeZone(),
    [explicitTimeZone],
  );
  const locale = getLanguageLocale(t.language);
  const endpoint =
    mode === 'admin' ? '/api/accounts/audit-journal/' : '/api/profile/journal/';

  const [filters, setFilters] = useState<JournalFilters>(
    DEFAULT_JOURNAL_FILTERS,
  );
  const [debouncedSearch, setDebouncedSearch] = useState('');
  const [entries, setEntries] = useState<JournalEntry[]>([]);
  const [totalCount, setTotalCount] = useState(0);
  const [typeOptions, setTypeOptions] = useState<JournalTypeOption[]>([]);
  const [peopleOptions, setPeopleOptions] = useState<JournalPersonOption[]>([]);
  const [shortcuts, setShortcuts] =
    useState<readonly JournalShortcut[]>(SHORTCUT_ORDER);
  const [responseTimeZone, setResponseTimeZone] = useState(displayTimeZone);
  const [hasMore, setHasMore] = useState(false);
  const [nextCursor, setNextCursor] = useState<string | null>(null);
  const [hasLoadedOnce, setHasLoadedOnce] = useState(false);
  const [lastLoadedAt, setLastLoadedAt] = useState<Date | null>(null);
  const [isLoading, setIsLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [isLoadingMore, setIsLoadingMore] = useState(false);
  const [loadMoreError, setLoadMoreError] = useState<string | null>(null);
  const [retryToken, setRetryToken] = useState(0);

  const requestGeneration = useRef(0);
  const previousOrganizationId = useRef<number | null>(activeOrganizationId);
  const searchInputId = useId();
  const personSelectId = useId();
  const periodSelectId = useId();
  const fromDateId = useId();
  const toDateId = useId();

  useEffect(() => {
    if (previousOrganizationId.current !== activeOrganizationId) {
      previousOrganizationId.current = activeOrganizationId;
      requestGeneration.current += 1;
      setEntries([]);
      setTotalCount(0);
      setTypeOptions([]);
      setPeopleOptions([]);
      setHasMore(false);
      setNextCursor(null);
      setHasLoadedOnce(false);
      setLastLoadedAt(null);
      setError(null);
      setLoadMoreError(null);
      setFilters(DEFAULT_JOURNAL_FILTERS);
      setDebouncedSearch('');
    }
  }, [activeOrganizationId]);

  useEffect(() => {
    if (!filters.search.trim()) {
      setDebouncedSearch('');
      return;
    }
    const timer = window.setTimeout(() => {
      setDebouncedSearch(filters.search.trim());
    }, SEARCH_DEBOUNCE_MS);
    return () => window.clearTimeout(timer);
  }, [filters.search]);

  const typesKey = filters.types.join(',');
  const effectiveFilters = useMemo<JournalFilters>(
    () => ({
      search: debouncedSearch,
      types: typesKey ? typesKey.split(',') : [],
      person: filters.person,
      shortcut: filters.shortcut,
      period: filters.period,
      from: filters.from,
      to: filters.to,
    }),
    [
      debouncedSearch,
      filters.from,
      filters.period,
      filters.person,
      filters.shortcut,
      filters.to,
      typesKey,
    ],
  );

  const requestQuery = useMemo(
    () =>
      buildJournalQuery({
        mode,
        filters: effectiveFilters,
        timeZone: displayTimeZone,
        limit: JOURNAL_PAGE_LIMIT,
      }),
    [displayTimeZone, effectiveFilters, mode],
  );

  const customRangeInvalid =
    filters.period === 'custom' &&
    Boolean(filters.from && filters.to) &&
    !isCustomPeriodValid(filters.from, filters.to);
  const customRangeIncomplete =
    filters.period === 'custom' &&
    !isCustomPeriodValid(filters.from, filters.to);

  // biome-ignore lint/correctness/useExhaustiveDependencies: retryToken explicitly reissues the same query.
  useEffect(() => {
    if (activeOrganizationId == null) {
      setIsLoading(false);
      setEntries([]);
      setTotalCount(0);
      setHasLoadedOnce(true);
      return;
    }
    if (customRangeIncomplete) {
      requestGeneration.current += 1;
      setIsLoading(false);
      return;
    }

    const controller = new AbortController();
    const generation = requestGeneration.current + 1;
    requestGeneration.current = generation;
    setIsLoading(true);
    setError(null);
    setLoadMoreError(null);

    void apiGet<JournalResponse>(`${endpoint}?${requestQuery}`, {
      cache: 'no-store',
      signal: controller.signal,
    })
      .then((response) => {
        if (
          controller.signal.aborted ||
          requestGeneration.current !== generation
        ) {
          return;
        }
        setEntries(response.results);
        setTotalCount(response.total_count ?? response.results.length);
        setTypeOptions(response.types ?? []);
        setShortcuts(
          response.shortcuts?.length ? response.shortcuts : SHORTCUT_ORDER,
        );
        if (mode === 'admin') {
          setPeopleOptions(response.people ?? []);
        }
        setHasMore(Boolean(response.has_more));
        setNextCursor(response.next_cursor ?? null);
        setResponseTimeZone(response.timezone || displayTimeZone);
        setHasLoadedOnce(true);
        setLastLoadedAt(new Date());
        setError(null);
      })
      .catch((requestError) => {
        if (
          controller.signal.aborted ||
          requestGeneration.current !== generation
        ) {
          return;
        }
        setError(getErrorMessage(requestError));
      })
      .finally(() => {
        if (
          !controller.signal.aborted &&
          requestGeneration.current === generation
        ) {
          setIsLoading(false);
        }
      });

    return () => controller.abort();
  }, [
    activeOrganizationId,
    customRangeIncomplete,
    displayTimeZone,
    endpoint,
    mode,
    requestQuery,
    retryToken,
  ]);

  async function handleLoadMore() {
    if (
      isLoadingMore ||
      !hasMore ||
      !nextCursor ||
      activeOrganizationId == null
    ) {
      return;
    }
    const generation = requestGeneration.current;
    const query = buildJournalQuery({
      mode,
      filters: effectiveFilters,
      timeZone: responseTimeZone,
      limit: JOURNAL_PAGE_LIMIT,
      cursor: nextCursor,
    });

    setIsLoadingMore(true);
    setLoadMoreError(null);
    try {
      const response = await apiGet<JournalResponse>(`${endpoint}?${query}`, {
        cache: 'no-store',
      });
      if (requestGeneration.current !== generation) return;
      setEntries((current) => [...current, ...response.results]);
      if (typeof response.total_count === 'number') {
        setTotalCount(response.total_count);
      }
      setHasMore(Boolean(response.has_more));
      setNextCursor(response.next_cursor ?? null);
    } catch (requestError) {
      if (requestGeneration.current !== generation) return;
      setLoadMoreError(getErrorMessage(requestError));
    } finally {
      if (requestGeneration.current === generation) {
        setIsLoadingMore(false);
      }
    }
  }

  function handleSelectShortcut(shortcut: JournalShortcut) {
    setFilters((current) => ({ ...current, shortcut, types: [] }));
  }

  function handleToggleType(code: string) {
    setFilters((current) => {
      const exists = current.types.includes(code);
      const nextTypes = exists
        ? current.types.filter((item) => item !== code)
        : [...current.types, code];
      return { ...current, types: nextTypes };
    });
  }

  function handleResetFilters() {
    setFilters(DEFAULT_JOURNAL_FILTERS);
    setDebouncedSearch('');
  }

  const dayGroups = useMemo(
    () => groupJournalEntriesByDay(entries, responseTimeZone, locale, t),
    [entries, responseTimeZone, locale, t],
  );
  const periodLabels: Record<JournalPeriod, string> = {
    '7d': t('probePeriodLast7Days'),
    '30d': t('probePeriod_30d'),
    this_month: t('auditJournalPeriodThisMonth'),
    all: t('auditJournalPeriodAll'),
    custom: t('auditJournalPeriodCustom'),
  };
  const selectedPersonLabel = filters.person || t('auditJournalAllPeople');
  const selectedPeriodLabel = periodLabels[filters.period];
  const filtersActive = hasActiveJournalFilters(filters, mode);
  const isInitialLoading = isLoading && !hasLoadedOnce;
  const isRefreshing = isLoading && hasLoadedOnce;
  const dayListClass = `admin-audit-list ${styles.dayList}`;

  return (
    <div className={styles.root}>
      <FilterBar
        ariaLabel={t('overviewFilters')}
        title={t('overviewRefineList')}
        shown={
          hasLoadedOnce && !(error && !hasLoadedOnce)
            ? entries.length
            : undefined
        }
        total={
          hasLoadedOnce && !(error && !hasLoadedOnce) ? totalCount : undefined
        }
        showingLabel={t('overviewShowing')}
        onReset={handleResetFilters}
        resetDisabled={!filtersActive}
        resetLabel={t('overviewResetFilters')}
        fieldsClassName={
          mode === 'admin' ? styles.filterFieldsAdmin : styles.filterFields
        }
        footer={
          filters.period === 'custom' ? (
            <div className={styles.customPeriodRow}>
              <div className="export-period">
                <label htmlFor={fromDateId}>
                  {t('auditJournalDateFrom')}
                  <input
                    id={fromDateId}
                    type="date"
                    max={filters.to || undefined}
                    value={filters.from}
                    onChange={(event) =>
                      setFilters((current) => ({
                        ...current,
                        from: event.target.value,
                      }))
                    }
                  />
                </label>
                <span className="export-period-separator" aria-hidden="true">
                  {t('chartPeriodTo')}
                </span>
                <label htmlFor={toDateId}>
                  {t('auditJournalDateTo')}
                  <input
                    id={toDateId}
                    type="date"
                    min={filters.from || undefined}
                    value={filters.to}
                    onChange={(event) =>
                      setFilters((current) => ({
                        ...current,
                        to: event.target.value,
                      }))
                    }
                  />
                </label>
              </div>
              {customRangeInvalid ? (
                <p className="inline-error" role="alert">
                  {t('auditJournalCustomRangeInvalidMessage')}
                </p>
              ) : null}
            </div>
          ) : undefined
        }
      >
        <div className={`${styles.filterGroup} ${styles.searchSlot}`}>
          <label className={styles.filterLabel} htmlFor={searchInputId}>
            {t('auditJournalSearchLabel')}
          </label>
          <div className={styles.searchField}>
            <span className={styles.searchIcon} aria-hidden="true">
              <Search size={16} />
            </span>
            <input
              id={searchInputId}
              className={styles.searchInput}
              type="search"
              maxLength={200}
              value={filters.search}
              placeholder={
                mode === 'admin'
                  ? t('auditJournalSearchPlaceholder')
                  : t('auditJournalPersonalSearchPlaceholder')
              }
              onChange={(event) =>
                setFilters((current) => ({
                  ...current,
                  search: event.target.value,
                }))
              }
            />
            {filters.search ? (
              <button
                type="button"
                className={styles.searchClear}
                aria-label={t('searchClear')}
                onClick={() => {
                  setFilters((current) => ({ ...current, search: '' }));
                  setDebouncedSearch('');
                }}
              >
                <X size={16} aria-hidden="true" />
              </button>
            ) : null}
          </div>
        </div>

        <TypeFilterDropdown
          selectedShortcut={filters.shortcut}
          selectedTypes={filters.types}
          shortcuts={shortcuts}
          typeOptions={typeOptions}
          onSelectShortcut={handleSelectShortcut}
          onToggleType={handleToggleType}
          t={t}
        />

        {mode === 'admin' ? (
          <div className={styles.filterGroup}>
            <label className={styles.filterLabel} htmlFor={personSelectId}>
              {t('auditJournalFilterPerson')}
            </label>
            <span className={styles.selectShell}>
              <span className={styles.selectDisplay} aria-hidden="true">
                <span className={styles.selectValue}>
                  {selectedPersonLabel}
                </span>
                <PolypbaseIcon name="chevron-down" size={14} />
              </span>
              <select
                id={personSelectId}
                className={styles.nativeSelectOverlay}
                value={filters.person}
                onChange={(event) =>
                  setFilters((current) => ({
                    ...current,
                    person: event.target.value,
                  }))
                }
              >
                <option value="">{t('auditJournalAllPeople')}</option>
                {peopleOptions.map((person) => (
                  <option key={person.name} value={person.name}>
                    {person.name}
                  </option>
                ))}
              </select>
            </span>
          </div>
        ) : null}

        <div className={styles.filterGroup}>
          <label className={styles.filterLabel} htmlFor={periodSelectId}>
            {t('auditJournalFilterPeriod')}
          </label>
          <span className={styles.selectShell}>
            <span className={styles.selectDisplay} aria-hidden="true">
              <span className={styles.selectValue}>{selectedPeriodLabel}</span>
              <PolypbaseIcon name="chevron-down" size={14} />
            </span>
            <select
              id={periodSelectId}
              className={styles.nativeSelectOverlay}
              value={filters.period}
              onChange={(event) => {
                const nextPeriod = event.target.value as JournalPeriod;
                setFilters((current) => ({
                  ...current,
                  period: nextPeriod,
                  from: nextPeriod === 'custom' ? current.from : '',
                  to: nextPeriod === 'custom' ? current.to : '',
                }));
              }}
            >
              <option value="7d">{periodLabels['7d']}</option>
              <option value="30d">{periodLabels['30d']}</option>
              <option value="this_month">{periodLabels.this_month}</option>
              <option value="all">{periodLabels.all}</option>
              <option value="custom">{periodLabels.custom}</option>
            </select>
          </span>
        </div>
      </FilterBar>

      {error && hasLoadedOnce && lastLoadedAt ? (
        <StaleDataBanner
          updatedAt={lastLoadedAt}
          onRetry={() => setRetryToken((value) => value + 1)}
          isRetrying={isRefreshing}
          locale={locale}
          t={t}
        />
      ) : null}

      {isInitialLoading ? (
        <LoadingState label={t('loading')} shape="row" count={6} />
      ) : error && !hasLoadedOnce ? (
        <InlineError
          title={t('auditJournalErrorTitle')}
          message={error}
          onRetry={() => setRetryToken((value) => value + 1)}
          retryLabel={t('commonRetry')}
          isRetrying={isLoading}
        />
      ) : dayGroups.length > 0 ? (
        <ListRefreshIndicator
          isRefreshing={isRefreshing}
          label={t('auditJournalRefreshing')}
        >
          <div className="admin-audit-stream">
            {dayGroups.map((group) => (
              <section className="admin-audit-day-group" key={group.key}>
                <h3 className={styles.dayHeading}>
                  <span>{group.label}</span>
                  <span className={styles.dayCount}>
                    {group.count === 1
                      ? t('auditJournalDayCountOne')
                      : t('auditJournalDayCountMany').replace(
                          '{count}',
                          String(group.count),
                        )}
                  </span>
                </h3>
                {/* biome-ignore lint/a11y/noRedundantRoles: Safari drops list semantics with list-style: none. */}
                <ul className={dayListClass} role="list">
                  {group.entries.map((entry, index) => (
                    <JournalRow
                      key={getJournalEntryKey(entry, index)}
                      entry={entry}
                      locale={locale}
                      mode={mode}
                      onEditMeasurement={onEditMeasurement}
                      onOpenBoxByCode={onOpenBoxByCode}
                      t={t}
                      timeZone={responseTimeZone}
                    />
                  ))}
                </ul>
              </section>
            ))}
          </div>

          {hasMore && nextCursor ? (
            <div className={styles.pagination}>
              {loadMoreError ? (
                <InlineError
                  compact
                  title={t('auditJournalErrorTitle')}
                  message={loadMoreError}
                  onRetry={() => void handleLoadMore()}
                  retryLabel={t('commonRetry')}
                  isRetrying={isLoadingMore}
                />
              ) : null}
              <button
                type="button"
                className="secondary-button"
                disabled={isLoadingMore}
                onClick={() => void handleLoadMore()}
              >
                {isLoadingMore ? t('loading') : t('auditJournalLoadOlder')}
              </button>
            </div>
          ) : null}
        </ListRefreshIndicator>
      ) : (
        <ListRefreshIndicator
          isRefreshing={isRefreshing}
          label={t('auditJournalRefreshing')}
        >
          <EmptyState
            variant={filtersActive ? 'filtered' : 'empty'}
            title={
              filtersActive
                ? t('auditJournalFilteredEmptyTitle')
                : t('adminAuditEmpty')
            }
            action={
              filtersActive
                ? {
                    label: t('overviewResetFilters'),
                    onClick: handleResetFilters,
                  }
                : null
            }
          />
        </ListRefreshIndicator>
      )}
    </div>
  );
}
