import {
  type MouseEvent,
  type ReactNode,
  useId,
  useLayoutEffect,
  useRef,
  useState,
} from 'react';

import type { BoxStatusTone } from '../boxStatus';
import type { Translator } from '../i18n';
import type { PlannedWeekday } from '../types';
import { formatSalinity, formatTemperature } from '../utils/environmentFormat';
import type { QrLabelItem } from '../utils/qrLabels';
import PlannedWeekdaySelect from './PlannedWeekdaySelect';
import QrLabel from './QrLabel';
import { RowActionMenu, type RowActionMenuItem } from './RowActionMenu';
import styles from './BoxHeader.module.css';
import SheetHeader, {
  SheetHeaderField,
  SheetHeaderMore,
  type SheetHeaderLayout,
} from './SheetHeader';

export type BoxHeaderAction =
  | 'qr'
  | 'move'
  | 'subculture'
  | 'details'
  | 'tracking';
export type BoxHeaderLayout = SheetHeaderLayout;

export interface BoxHeaderField {
  label: string;
  value: string;

  /** Same-origin page the field links to (location). */
  href?: string;
  /** Client-side navigation for a plain click on `href`. */
  onNavigate?: () => void;
}

export interface BoxHeaderProps {
  layout: BoxHeaderLayout;
  code: string;
  speciesName: string;
  /** The species page when the user may already open it, otherwise null. */
  speciesHref: string | null;
  onOpenSpecies?: () => void;
  statusTone: BoxStatusTone;
  /** Text alternative for the colored tracking border. */
  statusLabel: string;
  /** The DNA proof control or read-only state, next to the code. */
  dnaBadge?: ReactNode;
  /** The QR to show in the header; null when the QR action is unavailable. */
  qr: { item: QrLabelItem; scanUrl: string } | null;
  actions: RowActionMenuItem<BoxHeaderAction>[];
  onAction: (action: BoxHeaderAction) => void;
  isBoxActive: boolean;
  /** Tracking start: the entry date when known, otherwise the first record. */
  date: BoxHeaderField;
  /** Tracking end, shown only for an inactive box. */
  endDate?: BoxHeaderField;
  /** The box note; the row is shown only when the note has text. */
  note?: string;
  location: BoxHeaderField;
  plannedWeekday: {
    label: string;
    value: string;
    editor?: {
      boxId: number;
      value: PlannedWeekday | null;
      locale: string;
      onSave: (weekday: PlannedWeekday | null) => Promise<void>;
    };
  };
  /** Raw values: `0` is a measurement, null or undefined is no reading. */
  salinityPsu: string | number | null | undefined;
  temperatureC: string | number | null | undefined;
  t: Translator;
}

type HeaderField = BoxHeaderField & {
  key: string;
  hook?: string;
  controlId?: string;
  content?: ReactNode;
};

/** Keep browser behavior for modified clicks; navigate in-app otherwise. */
function handleLinkClick(event: MouseEvent, navigate?: () => void) {
  if (
    !navigate ||
    event.button !== 0 ||
    event.ctrlKey ||
    event.metaKey ||
    event.shiftKey ||
    event.altKey
  )
    return;
  event.preventDefault();
  navigate();
}

// The `box-*` names next to module classes are stable hooks for the visual and
// browser QA scripts; they carry no styles.
export default function BoxHeader({
  layout,
  code,
  speciesName,
  speciesHref,
  onOpenSpecies,
  statusTone,
  statusLabel,
  dnaBadge,
  qr,
  actions,
  onAction,
  isBoxActive,
  date,
  endDate,
  note,
  location,
  plannedWeekday,
  salinityPsu,
  temperatureC,
  t,
}: BoxHeaderProps) {
  const isPhone = layout === 'phone';
  const weekdayId = useId();
  const weekdayEditor = plannedWeekday.editor;
  const isMenuAction = (item: RowActionMenuItem<BoxHeaderAction>) =>
    item.action === 'details' || (item.action === 'tracking' && isBoxActive);
  const buttonActions = actions.filter(
    (item) => item.action !== 'qr' && !isMenuAction(item),
  );
  // Deactivation is destructive and stays behind the more-actions menu.
  const menuActions = actions
    .filter(isMenuAction)
    .map((item) =>
      item.action === 'tracking' ? { ...item, danger: true } : item,
    );
  const fields: HeaderField[] = [
    ...(isBoxActive
      ? [
          {
            ...location,
            key: 'location',
            hook: 'box-zone-link',
          },
          {
            ...plannedWeekday,
            key: 'planned-weekday',
            controlId: weekdayEditor ? weekdayId : undefined,
            content: weekdayEditor ? (
              <PlannedWeekdaySelect
                key={weekdayEditor.boxId}
                id={weekdayId}
                {...weekdayEditor}
                t={t}
              />
            ) : undefined,
          },
          {
            key: 'temperature',
            label: t('boxHeaderTemperature'),
            value: formatTemperature(temperatureC, { includeUnit: false }),
          },
          {
            key: 'salinity',
            label: t('commonSalinityPsu'),
            value: formatSalinity(salinityPsu),
          },
        ]
      : []),
    { ...date, key: 'date' },
    ...(endDate ? [{ ...endDate, key: 'end-date' }] : []),
  ];

  const species = speciesHref ? (
    <a
      className="box-species-name entity-link"
      href={speciesHref}
      onClick={(event) => handleLinkClick(event, onOpenSpecies)}
    >
      {speciesName}
    </a>
  ) : (
    <span className="box-species-name">{speciesName}</span>
  );

  const moreMenu =
    menuActions.length > 0 ? (
      <SheetHeaderMore className="box-header-more">
        <RowActionMenu
          actions={menuActions}
          onAction={onAction}
          ariaLabel={`${t('boxHeaderMoreActions')} ${code}`}
          orientation="horizontal"
        />
      </SheetHeaderMore>
    ) : null;

  const actionButtons = buttonActions.map((item) => {
    const hook =
      item.action === 'tracking'
        ? 'activate-box-trigger'
        : `${item.action}-trigger`;
    return (
      <button
        key={item.action}
        className={`secondary-button ${hook}`}
        type="button"
        disabled={item.disabled}
        onClick={() => onAction(item.action)}
      >
        {item.label}
      </button>
    );
  });

  const hasTools = isPhone ? actions.length > 0 : qr != null;
  const trackingText = `${t('boxHeaderTracking')} : ${statusLabel}`;
  const titleProps = { 'data-box-page-focus-target': true, tabIndex: -1 };

  return (
    <SheetHeader
      layout={layout}
      tone={statusTone}
      title={code}
      titleProps={titleProps}
      titleCompanion={dnaBadge}
      subtitle={species}
      identityExtra={<span className="sr-only">{trackingText}</span>}
      hooks={{
        identity: 'box-sheet-identity',
        title: 'box-code-line',
        fields: 'box-header-fields',
        tools: 'box-header-tools',
        actions: 'box-header-actions',
        footer: 'box-header-note',
      }}
      footer={
        note?.trim() ? <BoxHeaderNote key={note} note={note} t={t} /> : null
      }
      tools={
        hasTools ? (
          <>
            {!isPhone && qr ? (
              <button
                className={`${styles.qr} box-hero-qr`}
                type="button"
                aria-label={`${t('qrLabelTitle')} ${code}`}
                title={qr.scanUrl}
                onClick={() => onAction('qr')}
              >
                <QrLabel
                  altLabel={t('qrCode')}
                  item={qr.item}
                  showMetadata={false}
                  variant="trigger"
                />
              </button>
            ) : null}
            {isPhone && actions.length > 0 ? (
              <RowActionMenu
                actions={actions}
                onAction={onAction}
                ariaLabel={`${t('boxInventoryActions')} ${code}`}
              />
            ) : null}
          </>
        ) : null
      }
      fields={fields.map((field) => {
        const hook = field.hook ? ` ${field.hook}` : '';
        return (
          <SheetHeaderField
            key={field.key}
            label={field.label}
            labelFor={field.controlId}
          >
            {field.href ? (
              <a
                className={`entity-link${hook}`}
                href={field.href}
                onClick={(event) => handleLinkClick(event, field.onNavigate)}
              >
                {field.value}
              </a>
            ) : (
              (field.content ?? field.value)
            )}
          </SheetHeaderField>
        );
      })}
      actions={
        !isPhone && (actionButtons.length > 0 || moreMenu) ? (
          <>
            {actionButtons}
            {moreMenu}
          </>
        ) : null
      }
    />
  );
}

/** The box note: two lines, then the shared "Show more" control. */
function BoxHeaderNote({ note, t }: { note: string; t: Translator }) {
  const textRef = useRef<HTMLParagraphElement>(null);
  const textId = useId();
  const [isExpanded, setIsExpanded] = useState(false);
  const [isLong, setIsLong] = useState(false);
  useLayoutEffect(() => {
    const text = textRef.current;
    // An expanded note keeps its toggle so it can be collapsed again.
    if (!text || isExpanded) return;
    const measure = () => setIsLong(text.scrollHeight > text.clientHeight + 1);
    measure();
    if (typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(measure);
    observer.observe(text);
    return () => observer.disconnect();
  }, [isExpanded]);
  return (
    <dl className={styles.note}>
      <SheetHeaderField label={t('auditMetaNote')}>
        <p
          ref={textRef}
          id={textId}
          className={styles.noteText}
          data-expanded={isExpanded || undefined}
        >
          {note}
        </p>
        {isLong ? (
          <button
            className="text-button"
            type="button"
            aria-expanded={isExpanded}
            aria-controls={textId}
            onClick={() => setIsExpanded((value) => !value)}
          >
            {t(isExpanded ? 'boxHeaderNoteShowLess' : 'searchShowMore')}
          </button>
        ) : null}
      </SheetHeaderField>
    </dl>
  );
}
