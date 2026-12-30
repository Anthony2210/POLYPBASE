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
import { fillTemplate } from '../utils/template';
import { getInitialsFromName } from '../utils/userIdentity';
import styles from './JournalRow.module.css';
import PersonCard from './PersonCard';
import { RowActionMenu } from './RowActionMenu';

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

export default function JournalRow({
  entry,
  locale,
  mode = 'admin',
  hideBox = false,
  showComparisonDetails = false,
  variant = 'journal',
  onEditMeasurement,
  onOpenBoxByCode,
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
  t: Translator;
  timeZone: string;
}) {
  const isBoxVariant = variant === 'box';
  const showAuthor = isBoxVariant || mode === 'admin';
  const editableMeasurement =
    !isBoxVariant && mode === 'admin' ? entry.editable_measurement : null;
  const author = showAuthor ? resolveJournalPerson(entry.person, t) : '';
  const detailEntries = collectDetailEntries(entry, showComparisonDetails);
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
    ...detailEntries.map(([field, value]) => ({
      key: field,
      kind: 'detail' as const,
      field,
      value,
    })),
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
              {fillTemplate(t('auditActionBoxMovementRemovedDetailText'), {
                origin: removedMovement.origin,
                destination: removedMovement.destination,
                movedDate: removedMovement.moved_date,
                reason: removedMovement.reason,
              })}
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

        {!isBoxVariant ? (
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
          </div>
        ) : null}
      </article>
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
  onEditMeasurement,
  onOpenBoxByCode,
  t,
  timeZone,
}: {
  dayGroups: readonly JournalDayGroup[];
  locale: string;
  mode?: JournalMode;
  hideBox?: boolean;
  showComparisonDetails?: boolean;
  variant?: 'journal' | 'box';
  onEditMeasurement?: (measurement: MeasurementCorrectionHandle) => void;
  onOpenBoxByCode?: (code: string) => void;
  t: Translator;
  timeZone: string;
}) {
  const dayListClass = `admin-audit-list ${styles.dayList}`;
  return (
    <div className={`admin-audit-stream ${styles.root}`}>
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
                hideBox={hideBox}
                locale={locale}
                mode={mode}
                onEditMeasurement={onEditMeasurement}
                onOpenBoxByCode={onOpenBoxByCode}
                showComparisonDetails={showComparisonDetails}
                t={t}
                timeZone={timeZone}
                variant={variant}
              />
            ))}
          </ul>
        </section>
      ))}
    </div>
  );
}
