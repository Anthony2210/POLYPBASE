import { type MouseEvent, type ReactNode, useId } from 'react';

import type { BoxStatusTone } from '../boxStatus';
import type { Translator } from '../i18n';
import type { PlannedWeekday } from '../types';
import { formatSalinity, formatTemperature } from '../utils/environmentFormat';
import type { QrLabelItem } from '../utils/qrLabels';
import PlannedWeekdaySelect from './PlannedWeekdaySelect';
import QrLabel from './QrLabel';
import { RowActionMenu, type RowActionMenuItem } from './RowActionMenu';
import styles from './BoxHeader.module.css';

export type BoxHeaderAction = 'qr' | 'move' | 'subculture' | 'tracking';
export type BoxHeaderLayout = 'desktop' | 'tablet' | 'phone';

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
  /** Text alternative for the colored tracking rule. */
  statusLabel: string;
  /** The DNA proof control or read-only state, next to the code. */
  dnaBadge?: ReactNode;
  /** The QR to show in the header; null when the QR action is unavailable. */
  qr: { item: QrLabelItem; scanUrl: string } | null;
  actions: RowActionMenuItem<BoxHeaderAction>[];
  onAction: (action: BoxHeaderAction) => void;
  isBoxActive: boolean;
  date: BoxHeaderField;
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
  /** Phone label; the full label stays available to assistive technology. */
  shortLabel?: string;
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
  location,
  plannedWeekday,
  salinityPsu,
  temperatureC,
  t,
}: BoxHeaderProps) {
  const isPhone = layout === 'phone';
  const weekdayId = useId();
  const weekdayEditor = plannedWeekday.editor;
  const buttonActions = actions.filter(
    (item) =>
      item.action !== 'qr' && !(item.action === 'tracking' && isBoxActive),
  );
  // Deactivation is destructive and stays behind the more-actions menu.
  const menuActions = actions
    .filter((item) => item.action === 'tracking' && isBoxActive)
    .map((item) => ({ ...item, danger: true }));
  const fields: HeaderField[] = [
    {
      ...location,
      key: 'location',
      shortLabel: t('boxHeaderLocationShort'),
      hook: 'box-zone-link',
    },
    {
      ...plannedWeekday,
      key: 'planned-weekday',
      shortLabel: t('boxHeaderRecordDayShort'),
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
      shortLabel: t('boxHeaderTemperatureShort'),
      value: formatTemperature(temperatureC, { includeUnit: false }),
    },
    {
      key: 'salinity',
      label: t('boxHeaderSalinity'),
      shortLabel: t('boxHeaderSalinityShort'),
      value: formatSalinity(salinityPsu),
    },
    { ...date, key: 'date' },
  ];

  const species = speciesHref ? (
    <a
      className={`entity-link ${styles.species} box-species-link`}
      href={speciesHref}
      onClick={(event) => handleLinkClick(event, onOpenSpecies)}
    >
      {speciesName}
    </a>
  ) : (
    <span className={styles.species}>{speciesName}</span>
  );

  const moreMenu =
    menuActions.length > 0 ? (
      <span className={`${styles.more} box-header-more`}>
        <RowActionMenu
          actions={menuActions}
          onAction={onAction}
          ariaLabel={`${t('boxHeaderMoreActions')} ${code}`}
          orientation="horizontal"
        />
      </span>
    ) : null;

  const actionButtons = buttonActions.map((item) => {
    const hook =
      item.action === 'tracking'
        ? 'activate-box-trigger'
        : `${item.action}-trigger`;
    return layout === 'tablet' ? (
      <button
        key={item.action}
        className={`icon-button ${styles.compactAction} ${styles.compactActionLabeled} ${hook}`}
        type="button"
        aria-label={item.label}
        title={item.label}
        disabled={item.disabled}
        onClick={() => onAction(item.action)}
      >
        <span>{item.label}</span>
      </button>
    ) : (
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

  const hasTabletActions =
    layout === 'tablet' && (actionButtons.length > 0 || moreMenu !== null);
  const hasTools = isPhone
    ? actions.length > 0
    : qr != null || hasTabletActions;
  const trackingText = `${t('boxHeaderTracking')} : ${statusLabel}`;

  return (
    <header className={styles.header} data-layout={layout}>
      <div className={styles.grid}>
        <div className={`${styles.identity} box-sheet-identity`}>
          <div className={`${styles.codeLine} box-code-line`}>
            <h2
              className={styles.code}
              data-box-page-focus-target
              tabIndex={-1}
            >
              {code}
            </h2>
            {dnaBadge}
            {layout === 'desktop' ? species : null}
          </div>
          {layout !== 'desktop' ? (
            <p className={styles.speciesLine}>{species}</p>
          ) : null}
          <div
            className={`${styles.statusRule} box-tracking-rule`}
            data-tone={statusTone}
            title={trackingText}
          >
            <span className="sr-only">{trackingText}</span>
          </div>
        </div>

        {hasTools ? (
          <div className={`${styles.tools} box-header-tools`}>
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
            {hasTabletActions ? (
              <div className={`${styles.tabletActions} box-tablet-actions`}>
                {actionButtons}
                {moreMenu}
              </div>
            ) : null}
            {isPhone && actions.length > 0 ? (
              <RowActionMenu
                actions={actions}
                onAction={onAction}
                ariaLabel={`${t('boxInventoryActions')} ${code}`}
              />
            ) : null}
          </div>
        ) : null}

        <dl className={styles.fields}>
          {fields.map((field) => {
            const label =
              isPhone && field.shortLabel ? (
                <>
                  <span aria-hidden="true">{field.shortLabel}</span>
                  <span className="sr-only">{field.label}</span>
                </>
              ) : (
                field.label
              );
            const hook = field.hook ? ` ${field.hook}` : '';
            return (
              <div key={field.key} className={styles.field}>
                <dt className={styles.label}>
                  {field.controlId ? (
                    <label htmlFor={field.controlId}>{label}</label>
                  ) : (
                    label
                  )}
                </dt>
                <dd className={styles.value}>
                  {field.href ? (
                    <a
                      className={`entity-link${hook}`}
                      href={field.href}
                      onClick={(event) =>
                        handleLinkClick(event, field.onNavigate)
                      }
                    >
                      {field.value}
                    </a>
                  ) : (
                    (field.content ?? field.value)
                  )}
                </dd>
              </div>
            );
          })}
        </dl>

        {layout === 'desktop' && (actionButtons.length > 0 || moreMenu) ? (
          <div className={styles.actions}>
            {actionButtons}
            {moreMenu}
          </div>
        ) : null}
      </div>
    </header>
  );
}
