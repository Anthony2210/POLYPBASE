import { CirclePause, CirclePlay, GitFork, Route } from 'lucide-react';
import type { MouseEvent, ReactNode } from 'react';

import type { BoxStatusTone } from '../boxStatus';
import type { Translator } from '../i18n';
import { formatSalinity, formatTemperature } from '../utils/environmentFormat';
import { memberSpeciesPath } from '../utils/memberSpecies';
import type { QrLabelItem } from '../utils/qrLabels';
import PolypbaseIcon from './PolypbaseIcon';
import QrLabel from './QrLabel';
import { RowActionMenu, type RowActionMenuItem } from './RowActionMenu';
import styles from './BoxHeader.module.css';

// Plain left-clicks stay in the app; modified clicks keep the browser behavior.
function followInApp(
  event: MouseEvent<HTMLAnchorElement>,
  navigate: () => void,
) {
  if (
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

export type BoxHeaderAction = 'qr' | 'move' | 'subculture' | 'tracking';
export type BoxHeaderLayout = 'desktop' | 'tablet' | 'phone';

export interface BoxHeaderField {
  label: string;
  value: string;
  /** Present only when the field opens something (location, record day). */
  onActivate?: () => void;
}

export interface BoxHeaderProps {
  layout: BoxHeaderLayout;
  code: string;
  speciesName: string;
  /** Shared Species reference; when set with onOpenSpecies, the name links to the member species page. */
  speciesId?: number | null;
  onOpenSpecies?: (speciesId: number) => void;
  statusTone: BoxStatusTone;
  /** The DNA validation badge, rendered unchanged next to the code. */
  dnaBadge?: ReactNode;
  /** The QR to show in the header; null when the QR action is unavailable. */
  qr: { item: QrLabelItem; scanUrl: string } | null;
  actions: RowActionMenuItem<BoxHeaderAction>[];
  onAction: (action: BoxHeaderAction) => void;
  isBoxActive: boolean;
  isChangingBoxStatus: boolean;
  date: BoxHeaderField;
  location: BoxHeaderField;
  plannedWeekday: BoxHeaderField;
  /** Raw values: `0` is a measurement, null or undefined is no reading. */
  salinityPsu: string | number | null | undefined;
  temperatureC: string | number | null | undefined;
  t: Translator;
}

// The `box-*` names next to module classes are stable hooks for the visual and
// browser QA scripts; they carry no styles.
export default function BoxHeader({
  layout,
  code,
  speciesName,
  speciesId,
  onOpenSpecies,
  statusTone,
  dnaBadge,
  qr,
  actions,
  onAction,
  isBoxActive,
  isChangingBoxStatus,
  date,
  location,
  plannedWeekday,
  salinityPsu,
  temperatureC,
  t,
}: BoxHeaderProps) {
  const buttonActions = actions.filter((item) => item.action !== 'qr');
  const fields: (BoxHeaderField & { hook?: string })[] = [
    date,
    { ...location, hook: 'box-zone-link' },
    { ...plannedWeekday, hook: 'box-planned-weekday-link' },
    { label: t('zoneSalinity'), value: formatSalinity(salinityPsu) },
    { label: t('temperature'), value: formatTemperature(temperatureC) },
  ];

  return (
    <header
      className={styles.header}
      data-layout={layout}
      data-status={statusTone}
    >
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
          </div>
          <p className={styles.species}>
            {speciesId != null && onOpenSpecies ? (
              // Same shared class as the box links in Administration > Inventaire.
              <a
                className="box-tracking-preview-link"
                href={memberSpeciesPath(speciesId)}
                onClick={(event) =>
                  followInApp(event, () => onOpenSpecies(speciesId))
                }
              >
                {speciesName}
              </a>
            ) : (
              speciesName
            )}
          </p>
        </div>

        <div className={`${styles.tools} box-header-tools`}>
          {layout !== 'phone' && qr ? (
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
          {layout === 'tablet' && buttonActions.length > 0 ? (
            <div className={`${styles.tabletActions} box-tablet-actions`}>
              {buttonActions.map((item) => {
                const labeled = item.action !== 'tracking';
                return (
                  <button
                    key={item.action}
                    className={`icon-button ${styles.compactAction}${labeled ? ` ${styles.compactActionLabeled}` : ''}`}
                    type="button"
                    aria-label={item.label}
                    title={item.label}
                    disabled={item.disabled}
                    onClick={() => onAction(item.action)}
                  >
                    {item.action === 'move' ? (
                      <>
                        <Route aria-hidden="true" size={20} />
                        <span>{item.label}</span>
                      </>
                    ) : item.action === 'subculture' ? (
                      <>
                        <GitFork
                          className={styles.subcultureGlyph}
                          aria-hidden="true"
                          size={20}
                        />
                        <span>{item.label}</span>
                      </>
                    ) : isBoxActive ? (
                      <CirclePause aria-hidden="true" size={36} />
                    ) : (
                      <CirclePlay aria-hidden="true" size={36} />
                    )}
                  </button>
                );
              })}
            </div>
          ) : null}
          {layout === 'phone' && actions.length > 0 ? (
            <RowActionMenu
              actions={actions}
              onAction={onAction}
              ariaLabel={`${t('boxInventoryActions')} ${code}`}
            />
          ) : null}
        </div>

        <div className={styles.fields}>
          {fields.map((field) =>
            field.onActivate ? (
              <button
                key={field.label}
                className={`${styles.field} ${styles.fieldButton}${field.hook ? ` ${field.hook}` : ''}`}
                type="button"
                onClick={field.onActivate}
              >
                <span className={styles.label}>{field.label}</span>
                <strong className={styles.value}>{field.value}</strong>
              </button>
            ) : (
              <div key={field.label} className={styles.field}>
                <span className={styles.label}>{field.label}</span>
                <strong className={styles.value}>{field.value}</strong>
              </div>
            ),
          )}
        </div>

        {layout === 'desktop' && buttonActions.length > 0 ? (
          <div className={styles.actions}>
            {buttonActions.map((item) => (
              <button
                key={item.action}
                className={
                  item.action === 'tracking'
                    ? isBoxActive
                      ? 'archive-box-trigger'
                      : 'activate-box-trigger'
                    : `${item.action}-trigger`
                }
                type="button"
                disabled={item.disabled}
                onClick={() => onAction(item.action)}
              >
                {item.action === 'tracking' ? (
                  <span className="button-icon-label">
                    {!isChangingBoxStatus ? (
                      <PolypbaseIcon
                        name={isBoxActive ? 'archive' : 'restore'}
                        size={17}
                      />
                    ) : null}
                    {item.label}
                  </span>
                ) : (
                  item.label
                )}
              </button>
            ))}
          </div>
        ) : null}
      </div>
    </header>
  );
}
