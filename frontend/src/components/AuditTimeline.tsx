import type { ReactNode } from 'react';

import type { Language, Translator } from '../i18n';
import type {
  AuditBoxReference,
  AuditBusinessDetails,
  AuditContext,
} from '../types';
import {
  type AuditEntryLike,
  fillTemplate,
  getAuditBoxSummaryParts,
  getAuditBusinessNote,
  getAuditBusinessSummary,
  getAuditPlannedWeekdayChange,
  getDnaAuditSummary,
  getDnaAuditDetails,
  getAuditInlineBusinessItems,
  getAuditInitialPolypsLabel,
  getAuditPreviousZone,
  getAuditSubcultureAllocations,
  getAuditSubcultureChildCodes,
  hasAuditSubcultureSummary,
} from '../utils/auditPresentation';
import BoxTrackingPreview from './BoxTrackingPreview';
import { DnaEvidenceLink } from './DnaEvidenceLink';

export function AuditDayHeading({ children }: { children: ReactNode }) {
  return <h3 className="audit-day-heading">{children}</h3>;
}

export function AuditPrimarySummary({
  boxReference,
  className,
  entry,
  language,
  onOpenBox,
  t,
}: {
  boxReference: AuditBoxReference | null | undefined;
  className: string;
  entry: Parameters<typeof getAuditBusinessSummary>[0];
  language: Language;
  onOpenBox?: (boxId: number, code: string) => void;
  t: Translator;
}) {
  const dnaSummary = getDnaAuditSummary(entry, t);
  const boxSummary =
    !dnaSummary && boxReference ? getAuditBoxSummaryParts(entry, t) : null;
  const previousZone = getAuditPreviousZone(entry.business_details);
  const subcultureDetails =
    entry.business_details?.type === 'subculture' &&
    hasAuditSubcultureSummary(entry.business_details)
      ? entry.business_details
      : null;
  return (
    <>
      <p className={className}>
        {subcultureDetails ? (
          renderSubcultureSummary({
            boxReference,
            childCodes: getAuditSubcultureChildCodes(subcultureDetails),
            allocations: getAuditSubcultureAllocations(subcultureDetails),
            context: entry.context,
            language,
            onOpenBox,
            parentCode: subcultureDetails.parent_global_code ?? '',
            t,
          })
        ) : boxSummary && boxReference ? (
          <>
            {boxSummary[0]}
            {onOpenBox ? (
              <BoxTrackingPreview
                boxId={boxReference.id}
                code={boxReference.global_code}
                speciesName={boxReference.species_scientific_name}
                language={language}
                onOpenBox={onOpenBox}
                t={t}
              />
            ) : (
              <span>{boxReference.global_code}</span>
            )}
            {boxSummary[1]}
          </>
        ) : (
          getAuditBusinessSummary(entry, t)
        )}
      </p>
      {previousZone ? (
        <p className="audit-previous-location">
          {fillTemplate(t('auditPreviousLocation'), { location: previousZone })}
        </p>
      ) : null}
    </>
  );
}

function renderSubcultureSummary({
  allocations,
  boxReference,
  childCodes,
  context,
  language,
  onOpenBox,
  parentCode,
  t,
}: {
  boxReference: AuditBoxReference | null | undefined;
  childCodes: string[];
  allocations: ReturnType<typeof getAuditSubcultureAllocations>;
  context: AuditContext | null | undefined;
  language: Language;
  onOpenBox?: (boxId: number, code: string) => void;
  parentCode: string;
  t: Translator;
}) {
  const template = t(
    childCodes.length === 1
      ? 'auditSummarySubcultureOneChild'
      : 'auditSummarySubcultureManyChildren',
  );
  const childrenByCode = new Map(
    (context?.subculture?.children ?? []).map((child) => [
      child.global_code,
      child,
    ]),
  );
  const allocationsByCode = new Map(
    allocations.map((allocation) => [allocation.code, allocation.count]),
  );
  const segments = template.split(/(\{children\}|\{parent\})/g);

  return segments.map((segment, segmentIndex) => {
    if (segment === '{children}') {
      return childCodes.map((code, childIndex) => {
        const reference = childrenByCode.get(code)?.box_reference;
        const allocated = allocationsByCode.get(code);
        return (
          <span className="audit-box-reference-group" key={code}>
            {childIndex ? <span aria-hidden="true">, </span> : null}
            <AuditBoxReferenceLink
              code={code}
              language={language}
              onOpenBox={onOpenBox}
              reference={reference}
              t={t}
            />
            {allocated != null ? (
              <small className="audit-child-allocation">
                {' '}
                ({allocated} {t('polyps')})
              </small>
            ) : null}
          </span>
        );
      });
    }
    if (segment === '{parent}') {
      return (
        <AuditBoxReferenceLink
          code={parentCode}
          key="parent"
          language={language}
          onOpenBox={onOpenBox}
          reference={
            boxReference?.global_code === parentCode ? boxReference : undefined
          }
          t={t}
        />
      );
    }
    return <span key={`text-${segmentIndex}`}>{segment}</span>;
  });
}

function AuditBoxReferenceLink({
  code,
  language,
  onOpenBox,
  reference,
  t,
}: {
  code: string;
  language: Language;
  onOpenBox?: (boxId: number, code: string) => void;
  reference: AuditBoxReference | null | undefined;
  t: Translator;
}) {
  if (!reference || !onOpenBox) return <span>{code}</span>;
  return (
    <BoxTrackingPreview
      boxId={reference.id}
      code={reference.global_code}
      speciesName={reference.species_scientific_name}
      language={language}
      onOpenBox={onOpenBox}
      t={t}
    />
  );
}

export function AuditPlannedWeekdayChange({
  entry,
  inline = false,
  t,
}: {
  entry: AuditEntryLike;
  inline?: boolean;
  t: Translator;
}) {
  const change = getAuditPlannedWeekdayChange(entry, t);
  if (!change) return null;

  const content = (
    <span className="audit-inline-business-item">
      <span className="sr-only">{t('auditPrevious')}: </span>
      <span className="audit-inline-value audit-inline-value-old">
        {change.before}
      </span>
      <span className="audit-change-arrow" aria-hidden="true">
        →
      </span>
      <span className="sr-only">{t('auditNew')}: </span>
      <span className="audit-inline-value audit-inline-value-new">
        {change.after}
      </span>
    </span>
  );
  return inline ? (
    <> {content}</>
  ) : (
    <p className="audit-inline-business-summary">{content}</p>
  );
}

export function AuditInlineBusinessSummary({
  description,
  details,
  entry,
  t,
}: {
  description?: string;
  details: AuditBusinessDetails | null | undefined;
  entry?: AuditEntryLike;
  t: Translator;
}) {
  const dnaDetails = getDnaAuditDetails(entry, t);
  if (dnaDetails) {
    const { before, after, revoked } = dnaDetails;
    return (
      <p className="audit-inline-business-summary">
        <span>{t('dnaEvidenceUrl')} </span>
        <span className="sr-only">{t('auditPrevious')}: </span>
        {before ? (
          <DnaEvidenceLink url={before} />
        ) : (
          <span>{t('dnaMissing')}</span>
        )}
        <span className="audit-change-arrow" aria-hidden="true">
          →
        </span>
        <span className="sr-only">{t('auditNew')}: </span>
        {revoked ? (
          <span>{t('dnaAuditRevoked')}</span>
        ) : after ? (
          <DnaEvidenceLink url={after} />
        ) : (
          <span>{t('dnaMissing')}</span>
        )}
      </p>
    );
  }
  const items = getAuditInlineBusinessItems(details, t, description, entry);
  return (
    <>
      {entry ? <AuditPlannedWeekdayChange entry={entry} t={t} /> : null}
      {items.length ? (
        <p className="audit-inline-business-summary">
          {items.map((item, index) => (
            <span className="audit-inline-business-item" key={item.key}>
              {index ? (
                <span className="audit-inline-separator" aria-hidden="true">
                  /
                </span>
              ) : null}
              {item.showLabel === false ? null : (
                <span className="audit-inline-label">{item.label} </span>
              )}
              {item.before !== undefined && item.after !== undefined ? (
                <>
                  <span className="sr-only">{t('auditPrevious')}: </span>
                  <span
                    className={
                      !item.isDelta
                        ? 'audit-inline-value'
                        : 'audit-inline-value audit-inline-value-old'
                    }
                  >
                    {item.before}
                  </span>
                  <span className="audit-change-arrow" aria-hidden="true">
                    →
                  </span>
                  <span className="sr-only">{t('auditNew')}: </span>
                  <span
                    className={
                      !item.isDelta
                        ? 'audit-inline-value'
                        : 'audit-inline-value audit-inline-value-new'
                    }
                  >
                    {item.after}
                  </span>
                </>
              ) : (
                <span className="audit-inline-value">{item.value}</span>
              )}
              {item.unit ? (
                <span className="audit-inline-unit">{item.unit}</span>
              ) : null}
            </span>
          ))}
        </p>
      ) : null}
    </>
  );
}

export function AuditBusinessNote({
  details,
  t,
}: {
  details: AuditBusinessDetails | null | undefined;
  t: Translator;
}) {
  const note = getAuditBusinessNote(details);
  if (!note) return null;
  const preview = note.length > 160 ? `${note.slice(0, 157).trimEnd()}…` : note;
  const label = t('auditBusinessNoteLabel');
  return (
    <p className="audit-business-note" aria-label={`${label} ${preview}`}>
      {label} {note}
    </p>
  );
}

export function AuditContextSummary({
  context,
  hidePrimaryResource = false,
  t,
}: {
  context: AuditContext | null | undefined;
  hidePrimaryResource?: boolean;
  t: Translator;
}) {
  if (!context) return null;

  if (context.subculture) {
    if (hidePrimaryResource) return null;
    const parentCode = (context.subculture.parent_global_code ?? '').trim();
    const children = context.subculture.children ?? [];
    // Never invent a relation when neither the parent nor any child is known.
    if (!parentCode && !children.length) return null;
    return (
      <div className="audit-relation" data-relation="subculture">
        {!parentCode ? null : (
          <p>
            {fillTemplate(t('auditRelationSubcultureFrom'), {
              code: parentCode,
            })}
          </p>
        )}
        {children.length ? (
          <ul>
            {children.map((child) => (
              <li key={child.global_code}>
                <span aria-hidden="true">↳</span>
                <span>{child.global_code}</span>
                {child.initial_polyp_count !== null ? (
                  <small>
                    {getAuditInitialPolypsLabel(child.initial_polyp_count, t)}
                  </small>
                ) : null}
              </li>
            ))}
          </ul>
        ) : null}
      </div>
    );
  }

  if (context.transfer) {
    const source =
      context.transfer.source_organization ||
      t('auditRelationUnknownOrganization');
    const destination =
      context.transfer.destination_organization ||
      t('auditRelationUnknownOrganization');
    return (
      <div className="audit-relation" data-relation="transfer">
        <p>
          {fillTemplate(t('auditRelationTransfer'), { source, destination })}
        </p>
        {context.transfer.source_global_code ? (
          <small>{context.transfer.source_global_code}</small>
        ) : null}
      </div>
    );
  }

  return null;
}
