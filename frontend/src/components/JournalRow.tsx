import { MessageSquareText } from 'lucide-react';
import {
  type ReactNode,
  useCallback,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import type { Translator } from '../i18n';
import type { MeasurementCorrectionHandle } from '../types';
import { getAccountMemberRoleLabel } from '../utils/accountMembers';
import {
  formatJournalDateTime,
  formatJournalScalar,
  formatJournalTime,
  getJournalEntryKey,
  getJournalFieldLabel,
  isJournalChangePair,
  type JournalDayGroup,
  type JournalDetailValue,
  type JournalEntry,
  type JournalMode,
  type JournalScalar,
  resolveJournalPerson,
  shouldOmitJournalFieldLabel,
  splitActionConnector,
  splitJournalSentence,
  translateSafe,
} from '../utils/auditJournal';
import { followEntityLink } from '../utils/entityLink';
import {
  bundleJournalEntries,
  type JournalBundle,
  type JournalStreamItem,
  type JournalStreamRow,
  journalBundleMatchesSearch,
} from '../utils/journalBundles';
import {
  getJournalNote,
  isJournalObservation,
  isLongJournalNote,
  JOURNAL_NOTE_FIELDS,
  type JournalNote,
  journalNoteMatchesSearch,
} from '../utils/journalNote';
import { fillTemplate } from '../utils/template';
import { getInitialsFromName } from '../utils/userIdentity';
import styles from './JournalRow.module.css';
import PersonCard from './PersonCard';
import PolypbaseIcon from './PolypbaseIcon';
import { RowActionMenu } from './RowActionMenu';
import { TextPopover, type TextPopoverSection } from './TextPopover';

function formatMeasurementEstimate(
  field: string,
  value: JournalScalar | undefined,
  estimated: boolean | undefined,
  locale: string,
  t: Translator,
  timeZone: string,
) {
  const formatted = formatJournalScalar(field, value, locale, t, timeZone);
  return estimated === true && value !== null && value !== undefined
    ? `${formatted} ${t('auditEstimateSuffix')}`
    : formatted;
}

function detailEstimate(
  entry: JournalEntry,
  field: string,
  side: 'before' | 'after',
  includeComparison: boolean,
) {
  const estimateField = `${field}_estime`;
  if (estimateField in entry.details) {
    const value = entry.details[estimateField];
    return isJournalChangePair(value) ? value[side] === true : value === true;
  }
  if (includeComparison && entry.comparison?.available) {
    return entry.comparison[side][estimateField] === true;
  }
  return false;
}

function collectDetailEntries(
  entry: JournalEntry,
  includeComparison: boolean,
): Array<[string, JournalDetailValue]> {
  const entries: Array<[string, JournalDetailValue]> = Object.entries(
    entry.details,
  ).filter(([field]) => !field.endsWith('_estime'));

  if (!includeComparison || !entry.comparison?.available) {
    return entries;
  }

  const present = new Set(entries.map(([field]) => field));
  const comparisonFields = Array.from(
    new Set([
      ...Object.keys(entry.comparison.before),
      ...Object.keys(entry.comparison.after),
    ]),
  ).filter((field) => !field.endsWith('_estime') && !present.has(field));

  for (const field of comparisonFields) {
    entries.push([
      field,
      {
        before: entry.comparison.before[field] ?? null,
        after: entry.comparison.after[field] ?? null,
      },
    ]);
  }
  return entries;
}

/**
 * Corrections whose line keeps only what changed. Other records (entered,
 * initial, CSV, reassigned) keep all their values.
 */
const CHANGES_ONLY_ACTION_CODES: ReadonlySet<string> = new Set([
  'biological_measurement_corrected',
  'box_movement_corrected',
]);

/**
 * Whether a detail is a known change: a pair whose sides differ (`0` and
 * empty are different values), or a count whose estimate flag changed.
 */
function isChangedDetail(
  entry: JournalEntry,
  field: string,
  value: JournalDetailValue,
  includeComparison: boolean,
): boolean {
  if (isJournalChangePair(value) && value.before !== value.after) return true;
  return (
    detailEstimate(entry, field, 'before', includeComparison) !==
    detailEstimate(entry, field, 'after', includeComparison)
  );
}

/**
 * The details shown in the line. A correction with a known change shows only
 * its changes; without one (older rows), it keeps every value, so the line
 * never claims that nothing changed.
 */
function visibleLineEntries(
  entry: JournalEntry,
  lineEntries: Array<[string, JournalDetailValue]>,
  noteChanged: boolean,
  includeComparison: boolean,
): Array<[string, JournalDetailValue]> {
  if (!CHANGES_ONLY_ACTION_CODES.has(entry.action_code)) return lineEntries;
  const changed = lineEntries.filter(([field, value]) =>
    isChangedDetail(entry, field, value, includeComparison),
  );
  return changed.length > 0 || noteChanged ? changed : lineEntries;
}

function noteButtonLabelKey(changed: boolean, matches: boolean) {
  if (changed) {
    return matches
      ? 'auditJournalNoteOpenChangedMatch'
      : 'auditJournalNoteOpenChanged';
  }
  return matches ? 'auditJournalNoteOpenMatch' : 'auditJournalNoteOpen';
}

export function ChangePair({
  field,
  before,
  after,
  estimatedBefore,
  estimatedAfter,
  locale,
  t,
  timeZone = 'UTC',
}: {
  field: string;
  before: JournalScalar | undefined;
  after: JournalScalar | undefined;
  estimatedBefore?: boolean;
  estimatedAfter?: boolean;
  locale: string;
  t: Translator;
  timeZone?: string;
}) {
  const beforeText = formatMeasurementEstimate(
    field,
    before,
    estimatedBefore,
    locale,
    t,
    timeZone,
  );
  const afterText = formatMeasurementEstimate(
    field,
    after,
    estimatedAfter,
    locale,
    t,
    timeZone,
  );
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
  hideBox = false,
}: {
  entry: JournalEntry;
  onOpenBoxByCode?: (code: string) => void;
  t: Translator;
  compact?: boolean;
  hideBox?: boolean;
}) {
  const { tokens, hasBoxToken } = splitJournalSentence(entry, t, undefined, {
    hideBox,
  });
  const box = hideBox ? null : entry.box;

  function renderBoxInline() {
    if (!box) return null;
    return (
      <>
        {onOpenBoxByCode ? (
          <a
            className={
              compact ? `${styles.boxLink} entity-link` : styles.boxLink
            }
            href={box.href}
            onClick={(event) =>
              followEntityLink(event, () => onOpenBoxByCode(box.code))
            }
          >
            {box.code}
          </a>
        ) : (
          <span className={styles.boxLink}>{box.code}</span>
        )}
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

/** The row's action as plain text, for the note button's accessible name. */
function journalActionText(
  entry: JournalEntry,
  t: Translator,
  hideBox: boolean,
): string {
  const { tokens, hasBoxToken } = splitJournalSentence(entry, t, undefined, {
    hideBox,
  });
  const text = tokens
    .map((token) => (token.kind === 'box' ? token.code : token.text))
    .join('');
  const box = hideBox ? null : entry.box;
  return (box && !hasBoxToken ? `${text} ${box.code}` : text)
    .replace(/\s+/g, ' ')
    .trim();
}

/** The note bubble of a journal row, as in the box Détails tab. */
function JournalNoteButton({
  entry,
  note,
  hideBox,
  search,
  t,
}: {
  entry: JournalEntry;
  note: JournalNote;
  hideBox: boolean;
  search: string;
  t: Translator;
}) {
  const title = isJournalObservation(entry)
    ? t('observation')
    : t('auditMetaNote');
  const matches = journalNoteMatchesSearch(note, search);
  // Added, removed, and edited texts are all changes; a first text is not.
  const changed = note.kind === 'change';
  const label = fillTemplate(t(noteButtonLabelKey(changed, matches)), {
    label: title,
    action: journalActionText(entry, t, hideBox),
  });
  const buttonClassName = [
    styles.noteButton,
    changed ? styles.noteChanged : '',
    matches ? styles.noteMatch : '',
  ]
    .filter(Boolean)
    .join(' ');
  const side = (text: string | null, key: 'auditPrevious' | 'auditNew') =>
    ({
      label: t(key),
      text: text ?? t('auditValueNotSpecified'),
      empty: text === null,
    }) satisfies TextPopoverSection;
  const content =
    note.kind === 'single'
      ? { text: note.text }
      : {
          text: '',
          sections: [
            side(note.before, 'auditPrevious'),
            side(note.after, 'auditNew'),
          ],
        };
  return (
    <TextPopover
      label={label}
      closeLabel={t('close')}
      header={<strong>{title}</strong>}
      icon={<MessageSquareText size={16} aria-hidden="true" />}
      buttonClassName={buttonClassName}
      {...(isLongJournalNote(note)
        ? { variant: 'reading' as const, panelClassName: styles.readingPanel }
        : {})}
      {...content}
    />
  );
}

export default function JournalRow({
  entry,
  locale,
  mode = 'admin',
  hideBox = false,
  showComparisonDetails = false,
  variant = 'journal',
  onEditMeasurement,
  onOpenBoxByCode,
  search = '',
  t,
  timeZone,
}: {
  entry: JournalEntry;
  locale: string;
  mode?: JournalMode;
  hideBox?: boolean;
  showComparisonDetails?: boolean;
  variant?: 'journal' | 'box';
  onEditMeasurement?: (measurement: MeasurementCorrectionHandle) => void;
  onOpenBoxByCode?: (code: string) => void;
  /** The search behind these rows, to highlight a note that matches it. */
  search?: string;
  t: Translator;
  timeZone: string;
}) {
  const isBoxVariant = variant === 'box';
  const showAuthor = isBoxVariant || mode === 'admin';
  const editableMeasurement =
    !isBoxVariant && mode === 'admin' ? entry.editable_measurement : null;
  const author = showAuthor ? resolveJournalPerson(entry.person, t) : '';
  const detailEntries = collectDetailEntries(entry, showComparisonDetails);
  // Notes open from their bubble; the line keeps the other facts.
  const note = getJournalNote(entry, showComparisonDetails);
  const noteChanged = note?.kind === 'change';
  const lineEntries = visibleLineEntries(
    entry,
    detailEntries.filter(([field]) => !JOURNAL_NOTE_FIELDS.has(field)),
    noteChanged,
    showComparisonDetails,
  );
  const removedMovement = entry.movement_removed;
  const comparisonUnavailableKey =
    showComparisonDetails &&
    entry.comparison &&
    !entry.comparison.available &&
    detailEntries.length === 0 &&
    !removedMovement
      ? entry.comparison.label_key
      : null;

  const inlineFacts: Array<
    | { key: string; kind: 'location'; text: string }
    | { key: string; kind: 'unavailable'; text: string }
    | {
        key: string;
        kind: 'detail';
        field: string;
        value: JournalDetailValue;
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
    ...lineEntries.map(([field, value]) => ({
      key: field,
      kind: 'detail' as const,
      field,
      value,
    })),
    // The text opens from its bubble; the line says that it changed.
    ...(noteChanged
      ? [
          {
            key: '__note_changed__',
            kind: 'unavailable' as const,
            text: t(
              isJournalObservation(entry)
                ? 'auditJournalObservationChanged'
                : 'auditJournalNoteChanged',
            ),
          },
        ]
      : []),
    ...(comparisonUnavailableKey
      ? [
          {
            key: '__comparison_unavailable__',
            kind: 'unavailable' as const,
            text: translateSafe(comparisonUnavailableKey, t),
          },
        ]
      : []),
  ];

  const rowClassName = isBoxVariant
    ? `admin-audit-row ${styles.boxRow}`
    : mode === 'admin'
      ? 'admin-audit-row'
      : 'admin-audit-row is-personal';

  return (
    <li
      className={`admin-audit-entry ${styles.root}`}
      data-family={entry.group}
    >
      <article className={rowClassName}>
        <time
          className={
            isBoxVariant
              ? `admin-audit-time ${styles.boxTime}`
              : 'admin-audit-time'
          }
          dateTime={entry.created_at}
          title={formatJournalDateTime(entry.created_at, timeZone, locale)}
        >
          {formatJournalTime(entry.created_at, timeZone, locale)}
        </time>

        {showAuthor ? (
          !isBoxVariant &&
          mode === 'admin' &&
          'name' in entry.person &&
          entry.person.member ? (
            <div className={`admin-audit-author ${styles.authorCell}`}>
              <PersonCard
                name={author}
                initials={getInitialsFromName(author)}
                photoUrl={entry.person.photo_url}
                roleLabel={getAccountMemberRoleLabel(
                  entry.person.member,
                  t('roleResponsable'),
                )}
                institutionName={entry.person.member.organization_name}
                closeLabel={t('close')}
                inlineBadge
              />
            </div>
          ) : (
            <strong
              className={
                isBoxVariant
                  ? `admin-audit-author ${styles.boxAuthor}`
                  : 'admin-audit-author'
              }
              title={author}
            >
              {author}
            </strong>
          )
        ) : null}

        <div
          className={
            isBoxVariant
              ? `admin-audit-main ${styles.boxMain}`
              : 'admin-audit-main'
          }
        >
          <p className="admin-audit-summary">
            <JournalSentence
              entry={entry}
              hideBox={hideBox}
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

          {removedMovement ? (
            <p className={styles.inlineSummary}>
              {fillTemplate(
                t(
                  removedMovement.reason.trim() === ''
                    ? 'auditActionBoxMovementRemovedDetailNoReasonText'
                    : 'auditActionBoxMovementRemovedDetailText',
                ),
                {
                  origin: removedMovement.origin,
                  destination: removedMovement.destination,
                  movedDate: formatJournalScalar(
                    'date',
                    removedMovement.moved_date,
                    locale,
                    t,
                    timeZone,
                  ),
                  reason: removedMovement.reason,
                },
              )}
            </p>
          ) : null}

          {entry.recorded_text ? (
            <p className={styles.recordedText}>
              <span className={styles.inlineLabel}>
                {t('auditJournalRecordedTextLabel')}{' '}
              </span>
              <span className={styles.recordedTextValue}>
                {entry.recorded_text}
              </span>
            </p>
          ) : null}

          {inlineFacts.length > 0 ? (
            <p className={styles.inlineSummary}>
              {inlineFacts.map((fact, index) => {
                if (fact.kind === 'location' || fact.kind === 'unavailable') {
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
                        {getJournalFieldLabel(fact.field, t, entry.group)}{' '}
                      </span>
                    ) : null}
                    {isJournalChangePair(fact.value) ? (
                      <ChangePair
                        field={fact.field}
                        before={fact.value.before}
                        after={fact.value.after}
                        estimatedBefore={detailEstimate(
                          entry,
                          fact.field,
                          'before',
                          showComparisonDetails,
                        )}
                        estimatedAfter={detailEstimate(
                          entry,
                          fact.field,
                          'after',
                          showComparisonDetails,
                        )}
                        locale={locale}
                        t={t}
                        timeZone={timeZone}
                      />
                    ) : (
                      <span className={styles.inlineValue}>
                        {formatMeasurementEstimate(
                          fact.field,
                          fact.value,
                          entry.details[`${fact.field}_estime`] === true,
                          locale,
                          t,
                          timeZone,
                        )}
                      </span>
                    )}
                  </span>
                );
              })}
            </p>
          ) : null}
        </div>

        <div
          className={
            isBoxVariant
              ? `admin-audit-row-actions ${styles.rowActions} ${styles.boxActions}`
              : `admin-audit-row-actions ${styles.rowActions}`
          }
        >
          <span className={styles.noteSlot}>
            {note ? (
              <JournalNoteButton
                entry={entry}
                hideBox={hideBox}
                note={note}
                search={search}
                t={t}
              />
            ) : null}
          </span>
          {!isBoxVariant && mode === 'admin' ? (
            <span className={styles.menuSlot}>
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
            </span>
          ) : null}
        </div>
      </article>
    </li>
  );
}

/**
 * Repeated lines folded under one summary line. Opening it shows the normal
 * lines, with their links and menus.
 */
function JournalBundleRow({
  bundle,
  open,
  onToggle,
  renderRow,
  locale,
  mode,
  t,
  timeZone,
}: {
  bundle: JournalBundle;
  open: boolean;
  onToggle: (key: string, open: boolean) => void;
  renderRow: (row: JournalStreamRow) => ReactNode;
  locale: string;
  mode: JournalMode;
  t: Translator;
  timeZone: string;
}) {
  const newest = bundle.rows[0].entry;
  const oldest = bundle.rows[bundle.rows.length - 1].entry;
  const author = mode === 'admin' ? resolveJournalPerson(newest.person, t) : '';
  const omitLabel = shouldOmitJournalFieldLabel(
    bundle.actionCode,
    bundle.field,
  );
  const rowClassName =
    mode === 'admin' ? 'admin-audit-row' : 'admin-audit-row is-personal';
  return (
    <li className={styles.bundle} data-family={newest.group}>
      <details
        open={open}
        onToggle={(event) => {
          const next = event.currentTarget.open;
          if (next !== open) onToggle(bundle.key, next);
        }}
      >
        <summary className={styles.bundleSummary}>
          <span className={rowClassName}>
            <time
              className="admin-audit-time"
              dateTime={newest.created_at}
              title={`${formatJournalDateTime(
                oldest.created_at,
                timeZone,
                locale,
              )} – ${formatJournalDateTime(newest.created_at, timeZone, locale)}`}
            >
              {formatJournalTime(newest.created_at, timeZone, locale)}
            </time>
            {mode === 'admin' ? (
              <strong className="admin-audit-author" title={author}>
                {author}
              </strong>
            ) : null}
            <span className="admin-audit-main">
              <span className="admin-audit-summary">
                <span className={styles.actionLabel}>
                  {fillTemplate(t(bundle.titleKey), {
                    count: String(bundle.rows.length),
                  })}
                </span>
              </span>
              <span className={styles.inlineSummary}>
                <span className={styles.inlineItem}>
                  {!omitLabel ? (
                    <span className={styles.inlineLabel}>
                      {getJournalFieldLabel(bundle.field, t, newest.group)}{' '}
                    </span>
                  ) : null}
                  {bundle.before !== undefined ? (
                    <ChangePair
                      field={bundle.field}
                      before={bundle.before}
                      after={bundle.after}
                      locale={locale}
                      t={t}
                      timeZone={timeZone}
                    />
                  ) : (
                    <span className={styles.valueAfter}>
                      <span className="sr-only">{t('auditNew')}: </span>
                      {formatJournalScalar(
                        bundle.field,
                        bundle.after,
                        locale,
                        t,
                        timeZone,
                      )}
                    </span>
                  )}
                </span>
              </span>
            </span>
            <span
              className={`admin-audit-row-actions ${styles.rowActions}`}
              aria-hidden="true"
            >
              <span className={`${styles.noteSlot} ${styles.bundleChevron}`}>
                <PolypbaseIcon name="chevron-down" size={16} />
              </span>
              {mode === 'admin' ? <span className={styles.menuSlot} /> : null}
            </span>
          </span>
        </summary>
        {open ? (
          // biome-ignore lint/a11y/noRedundantRoles: Safari drops list semantics with list-style: none.
          <ul className={styles.bundleList} role="list">
            {bundle.rows.map(renderRow)}
          </ul>
        ) : null}
      </details>
    </li>
  );
}

export function JournalDayStream({
  dayGroups,
  locale,
  mode = 'admin',
  hideBox = false,
  showComparisonDetails = false,
  variant = 'journal',
  bundleRepeated = false,
  onEditMeasurement,
  onOpenBoxByCode,
  search,
  t,
  timeZone,
}: {
  dayGroups: readonly JournalDayGroup[];
  locale: string;
  mode?: JournalMode;
  hideBox?: boolean;
  showComparisonDetails?: boolean;
  variant?: 'journal' | 'box';
  /** Fold repeated lines (Administration History and the personal journal). */
  bundleRepeated?: boolean;
  onEditMeasurement?: (measurement: MeasurementCorrectionHandle) => void;
  onOpenBoxByCode?: (code: string) => void;
  search?: string;
  t: Translator;
  timeZone: string;
}) {
  const dayListClass = `admin-audit-list ${styles.dayList}`;
  const days = useMemo(() => {
    let startIndex = 0;
    return dayGroups.map((group) => {
      const items: JournalStreamItem[] = bundleRepeated
        ? bundleJournalEntries(group.entries, startIndex)
        : group.entries.map((entry, index) => ({
            kind: 'row',
            key: getJournalEntryKey(entry, startIndex + index),
            entry,
          }));
      startIndex += group.entries.length;
      return { group, items };
    });
  }, [bundleRepeated, dayGroups]);

  // A group is closed by default. The person's choice wins; a group that
  // folds lines already on screen (older lines loaded) opens, so nothing
  // visible disappears, and so does one holding a box that matches the search.
  const [openChoices, setOpenChoices] = useState<ReadonlyMap<string, boolean>>(
    () => new Map(),
  );
  const shownRowKeys = useRef<ReadonlySet<string>>(new Set());
  useLayoutEffect(() => {
    const shown = new Set<string>();
    const reopened: string[] = [];
    for (const { items } of days) {
      for (const item of items) {
        if (item.kind === 'row') {
          shown.add(item.key);
        } else if (
          !openChoices.has(item.key) &&
          item.rows.some((row) => shownRowKeys.current.has(row.key))
        ) {
          reopened.push(item.key);
        }
      }
    }
    shownRowKeys.current = shown;
    if (reopened.length > 0) {
      setOpenChoices((current) => {
        const next = new Map(current);
        for (const key of reopened) next.set(key, true);
        return next;
      });
    }
  }, [days, openChoices]);

  const handleToggle = useCallback((key: string, open: boolean) => {
    setOpenChoices((current) => new Map(current).set(key, open));
  }, []);

  function renderRow({ key, entry }: JournalStreamRow) {
    return (
      <JournalRow
        key={key}
        entry={entry}
        hideBox={hideBox}
        locale={locale}
        mode={mode}
        onEditMeasurement={onEditMeasurement}
        onOpenBoxByCode={onOpenBoxByCode}
        search={search}
        showComparisonDetails={showComparisonDetails}
        t={t}
        timeZone={timeZone}
        variant={variant}
      />
    );
  }

  return (
    <div className={`admin-audit-stream ${styles.root}`}>
      {days.map(({ group, items }) => (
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
            {items.map((item) =>
              item.kind === 'row' ? (
                renderRow(item)
              ) : (
                <JournalBundleRow
                  key={item.key}
                  bundle={item}
                  open={
                    openChoices.get(item.key) ??
                    journalBundleMatchesSearch(item, search ?? '')
                  }
                  onToggle={handleToggle}
                  renderRow={renderRow}
                  locale={locale}
                  mode={mode}
                  t={t}
                  timeZone={timeZone}
                />
              ),
            )}
          </ul>
        </section>
      ))}
    </div>
  );
}
