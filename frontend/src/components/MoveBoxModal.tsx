import { type FormEvent, type ReactNode, useMemo, useState } from 'react';

import type { BoxDetail, BoxItem, BoxMovePayload, ThermalZone } from '../types';
import { createTranslator, type Language } from '../i18n';
import useMutationDialog from '../hooks/useMutationDialog';
import BoxDialogIdentity from './BoxDialogIdentity';
import ModalPortal from './ModalPortal';
import PolypbaseIcon from './PolypbaseIcon';
import surfaceStyles from './DialogSurface.module.css';
import styles from './MoveBoxModal.module.css';
import layoutStyles from './MoveDialogLayout.module.css';

type Props = {
  box: BoxItem | BoxDetail;
  zones: ThermalZone[];
  language: Language;
  isSaving: boolean;
  error: string | null;
  /** A notice shown in the error's place, such as an ended session. */
  notice?: ReactNode;
  onClose: () => void;
  onSubmit: (payload: BoxMovePayload) => Promise<void>;
};

export default function MoveBoxModal({
  box,
  zones,
  language,
  isSaving,
  error,
  notice,
  onClose,
  onSubmit,
}: Props) {
  const t = createTranslator(language);
  const { dialogRef, initialFocusRef, isBusy, close, submit } =
    useMutationDialog<HTMLSelectElement>(isSaving, onClose);
  const availableZones = useMemo(
    () =>
      zones.filter(
        (zone) =>
          zone.organization.id === box.organization.id &&
          zone.is_active &&
          zone.id !== box.thermal_zone?.id,
      ),
    [box.organization.id, box.thermal_zone?.id, zones],
  );
  const [targetZoneId, setTargetZoneId] = useState('');

  const [notes, setNotes] = useState('');
  const selectedZoneId = availableZones.some(
    (zone) => String(zone.id) === targetZoneId,
  )
    ? targetZoneId
    : String(availableZones[0]?.id ?? '');

  async function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (isBusy || !selectedZoneId) return;

    await submit(() =>
      onSubmit({
        expected_thermal_zone_id: box.thermal_zone?.id ?? null,
        thermal_zone_id: Number(selectedZoneId),

        notes: notes.trim(),
      }),
    );
  }

  return (
    <ModalPortal>
      {/* biome-ignore lint/a11y/noStaticElementInteractions: The backdrop is a presentation layer that closes the dialog on click. */}
      <div
        className="modal-backdrop box-dialog-backdrop"
        role="presentation"
        onClick={close}
      >
        {/* biome-ignore lint/a11y/useKeyWithClickEvents: Clicks inside the dialog must not reach the backdrop; Escape closes via the dialog key handler. */}
        <section
          ref={dialogRef}
          tabIndex={-1}
          aria-busy={isBusy}
          className={`move-modal box-dialog box-dialog--move ${surfaceStyles.root} ${layoutStyles.root} ${styles.dialog}`}
          role="dialog"
          aria-modal="true"
          aria-labelledby="move-title"
          onClick={(event) => event.stopPropagation()}
        >
          <header className="subculture-heading box-dialog-heading">
            <div>
              <h2 id="move-title">{t('moveDialogTitle')}</h2>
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

          <form className="move-form box-dialog-form" onSubmit={handleSubmit}>
            <div className="box-dialog-body">
              <BoxDialogIdentity
                code={box.local_code}
                species={box.species.scientific_name}
                fact={{
                  label: t('commonCurrentLocation'),
                  value: box.thermal_zone?.name ?? t('noZone'),
                }}
              />
              <div
                className={`box-dialog-location-flow ${styles.locationFlow}`}
              >
                <label className={`move-destination ${styles.destination}`}>
                  {t('moveDialogNewZone')}
                  <select
                    ref={initialFocusRef}
                    disabled={isBusy}
                    required
                    name="thermal_zone_id"
                    value={selectedZoneId}
                    onChange={(event) => setTargetZoneId(event.target.value)}
                  >
                    {!availableZones.length ? (
                      <option value="">{t('noZone')}</option>
                    ) : null}
                    {availableZones.map((zone) => (
                      <option key={zone.id} value={zone.id}>
                        {zone.name}
                      </option>
                    ))}
                  </select>
                </label>
              </div>

              <div className={`move-fields ${styles.fields}`}>
                <label className="move-notes">
                  {t('moveDialogNote')}
                  <textarea
                    name="notes"
                    rows={2}
                    disabled={isBusy}
                    placeholder={t('moveDialogNotePlaceholder')}
                    value={notes}
                    onChange={(event) => setNotes(event.target.value)}
                  />
                </label>
              </div>

              {error ? (
                <p className="inline-error subculture-error" role="alert">
                  {error}
                </p>
              ) : null}
              {notice}
            </div>

            <footer className="subculture-actions box-dialog-actions">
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
                disabled={isBusy || !availableZones.length}
              >
                {isSaving ? t('saving') : t('moveAction')}
              </button>
            </footer>
          </form>
        </section>
      </div>
    </ModalPortal>
  );
}
