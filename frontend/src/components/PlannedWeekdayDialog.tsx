import { type FormEvent, useState } from 'react';

import { createTranslator, getLanguageLocale, type Language } from '../i18n';

import type { BoxDetail, BoxItem, PlannedWeekday } from '../types';

import { formatWeekdayName, PLANNED_WEEKDAYS } from '../utils/weekday';

import useMutationDialog from '../hooks/useMutationDialog';

import ModalPortal from './ModalPortal';

import PolypbaseIcon from './PolypbaseIcon';

import styles from './PlannedWeekdayDialog.module.css';

type Props = {
  box: BoxItem | BoxDetail;
  language: Language;
  isSaving: boolean;
  error: string | null;
  onClose: () => void;
  onSubmit: (plannedWeekday: PlannedWeekday | null) => Promise<void>;
};

export default function PlannedWeekdayDialog({
  box,
  language,
  isSaving,
  error,
  onClose,
  onSubmit,
}: Props) {
  const t = createTranslator(language);
  const locale = getLanguageLocale(language);
  const { dialogRef, initialFocusRef, isBusy, close, submit } =
    useMutationDialog<HTMLSelectElement>(isSaving, onClose);
  // null means no planned day: the select's empty option, never a coerced zero.
  const currentValue = box.planned_weekday ?? null;
  const currentKey = currentValue == null ? '' : String(currentValue);
  const [selected, setSelected] = useState(currentKey);
  const isUnchanged = selected === currentKey;

  async function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (isBusy || isUnchanged) return;
    const plannedWeekday =
      selected === '' ? null : (Number(selected) as PlannedWeekday);
    await submit(() => onSubmit(plannedWeekday));
  }

  return (
    <ModalPortal>
      {/* biome-ignore lint/a11y/noStaticElementInteractions: The backdrop is an optional pointer shortcut; the close button and Escape provide keyboard dismissal. */}
      <div
        className="modal-backdrop box-dialog-backdrop"
        role="presentation"
        onMouseDown={(event) => {
          if (event.target === event.currentTarget) close();
        }}
      >
        {/* biome-ignore lint/a11y/useKeyWithClickEvents: Clicks inside the dialog must not reach the backdrop; keyboard dismissal stays on the close button and Escape. */}
        <section
          ref={dialogRef}
          tabIndex={-1}
          aria-busy={isBusy}
          className={`box-dialog ${styles.dialog}`}
          role="dialog"
          aria-modal="true"
          aria-labelledby="planned-weekday-title"
          onClick={(event) => event.stopPropagation()}
        >
          <header className="box-dialog-heading">
            <div>
              <h2 id="planned-weekday-title">
                {t('plannedWeekdayDialogTitle')}
              </h2>
            </div>
            <button
              className="icon-button box-dialog-close"
              type="button"
              aria-label={t('cancel')}
              title={t('cancel')}
              disabled={isBusy}
              onClick={close}
            >
              <PolypbaseIcon name="close" size={19} aria-hidden="true" />
            </button>
          </header>

          <form className="box-dialog-form" onSubmit={handleSubmit}>
            <div className="box-dialog-body">
              <p className="box-dialog-context">
                <strong>{box.global_code}</strong>
                <small>{box.species.scientific_name}</small>
              </p>
              <p className={styles.help}>{t('plannedWeekdayDialogHelp')}</p>
              <label className={styles.field}>
                {t('plannedWeekdayLabel')}
                <select
                  ref={initialFocusRef}
                  name="planned_weekday"
                  disabled={isBusy}
                  value={selected}
                  onChange={(event) => setSelected(event.target.value)}
                >
                  <option value="">{t('plannedWeekdayNone')}</option>
                  {PLANNED_WEEKDAYS.map((weekday) => (
                    <option key={weekday} value={String(weekday)}>
                      {formatWeekdayName(weekday, locale)}
                    </option>
                  ))}
                </select>
              </label>
              {error ? (
                <p className="inline-error" role="alert">
                  {error}
                </p>
              ) : null}
            </div>

            <footer className="box-dialog-actions">
              <button
                className="secondary-button"
                type="button"
                disabled={isBusy}
                onClick={close}
              >
                {t('cancel')}
              </button>
              <button
                className="primary-button"
                type="submit"
                disabled={isBusy || isUnchanged}
              >
                {isSaving ? t('saving') : t('adminSaveZone')}
              </button>
            </footer>
          </form>
        </section>
      </div>
    </ModalPortal>
  );
}
