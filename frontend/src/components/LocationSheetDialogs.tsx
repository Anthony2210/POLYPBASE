import { type ReactNode, useId, useState } from 'react';
import { ApiError, ApiResourceCancelledError } from '../api/client';
import useLiveWindowEnd from '../hooks/useLiveWindowEnd';
import { useLocationSheetResource } from '../hooks/useLocationSheetResource';
import useMutationDialog from '../hooks/useMutationDialog';
import type { Translator } from '../i18n';
import type { LocationProbeAssignment, LocationProbeCandidate } from '../types';
import { formatDisplayDate, getDocumentLocale } from '../utils/dateFormat';
import { createOneDecimalFormatter } from '../utils/environmentFormat';
import {
  formatLocationProbeAge,
  formatLocationReading,
} from './LocationSheetHeader';
import ModalPortal from './ModalPortal';
import PolypbaseIcon from './PolypbaseIcon';
import styles from './LocationSheetDialogs.module.css';

// The type parameter is the element that receives the initial focus.
export function SheetDialog<T extends HTMLElement = HTMLInputElement>({
  title,
  onClose,
  t,
  children,
}: {
  title: string;
  onClose: () => void;
  t: Translator;
  children: (controls: ReturnType<typeof useMutationDialog<T>>) => ReactNode;
}) {
  const id = useId();
  const controls = useMutationDialog<T>(false, onClose);
  return (
    <ModalPortal>
      <div className="modal-backdrop" role="presentation">
        <section
          ref={controls.dialogRef}
          tabIndex={-1}
          role="dialog"
          aria-modal="true"
          aria-labelledby={id}
          aria-busy={controls.isBusy || undefined}
          className={styles.dialog}
        >
          <header className={styles.heading}>
            <h2 id={id}>{title}</h2>
            <button
              type="button"
              className="modal-close-button"
              disabled={controls.isBusy}
              onClick={controls.close}
              aria-label={t('close')}
            >
              <PolypbaseIcon name="close" size={18} />
            </button>
          </header>
          {children(controls)}
        </section>
      </div>
    </ModalPortal>
  );
}

export function RenameLocationDialog({
  name,
  onRename,
  onClose,
  t,
}: {
  name: string;
  onRename: (name: string) => Promise<void>;
  onClose: () => void;
  t: Translator;
}) {
  const [value, setValue] = useState(name);
  const [error, setError] = useState<string | null>(null);
  const errorId = useId();
  return (
    <SheetDialog title={t('zoneSheetRename')} onClose={onClose} t={t}>
      {({ initialFocusRef, isBusy, close, submit }) => (
        <form
          className={`fake-form ${styles.form}`}
          onSubmit={(event) => {
            event.preventDefault();
            const trimmed = value.trim();
            if (!trimmed || trimmed === name) return;
            void submit(async () => {
              setError(null);
              try {
                await onRename(trimmed);
                onClose();
              } catch (reason) {
                if (reason instanceof ApiResourceCancelledError) return;
                setError(
                  reason instanceof ApiError &&
                    reason.status === 400 &&
                    reason.data &&
                    typeof reason.data === 'object' &&
                    'name' in reason.data
                    ? t('zoneSheetRenameNameError')
                    : t('commonRequestFailed'),
                );
              }
            });
          }}
        >
          <label>
            {t('auditMetaName')}
            <input
              ref={initialFocusRef}
              value={value}
              onChange={(event) => {
                setValue(event.target.value);
                setError(null);
              }}
              required
              maxLength={120}
              disabled={isBusy}
              aria-invalid={Boolean(error)}
              aria-describedby={error ? errorId : undefined}
            />
          </label>
          {error && (
            <p id={errorId} className="inline-error" role="alert">
              {error}
            </p>
          )}
          <footer className={styles.actions}>
            <button
              type="button"
              className="secondary-button"
              disabled={isBusy}
              onClick={close}
            >
              {t('cancel')}
            </button>
            <button
              type="submit"
              className="primary-button"
              disabled={isBusy || !value.trim() || value.trim() === name}
            >
              {isBusy ? t('saving') : t('zoneSheetRenameSubmit')}
            </button>
          </footer>
        </form>
      )}
    </SheetDialog>
  );
}

export type ProbeAssignmentChange =
  | { probeId: number }
  | { assignmentId: number };

export function ManageLocationProbesDialog({
  zoneId,
  zoneName,
  assignments,
  onChange,
  onClose,
  t,
}: {
  zoneId: number;
  zoneName: string;
  assignments: ReturnType<
    typeof useLocationSheetResource<{ probes: LocationProbeAssignment[] }>
  >;
  onChange: (change: ProbeAssignmentChange) => Promise<void>;
  onClose: () => void;
  t: Translator;
}) {
  const candidates = useLocationSheetResource<{
    probes: LocationProbeCandidate[];
  }>(`/api/thermal-zones/${zoneId}/probe-candidates/`);
  const [selectedId, setSelectedId] = useState('');
  const [error, setError] = useState<string | null>(null);
  const warningId = useId();
  const used = assignments.data?.probes ?? [];
  const available =
    candidates.data?.probes.filter(
      (probe) =>
        !probe.locations.some((location) => location.id === zoneId) &&
        !used.some((assignment) => assignment.id === probe.id),
    ) ?? [];
  const selected = available.find((probe) => String(probe.id) === selectedId);
  const otherLocations = (probe: LocationProbeCandidate) =>
    probe.locations.map((location) => location.name).join(', ');
  const loading = assignments.loading || candidates.loading;
  const readError = assignments.error || candidates.error;
  // Share the header's live clock so an open dialog keeps the ages current.
  const now = useLiveWindowEnd(60_000, used.length > 0);
  const number = createOneDecimalFormatter(getDocumentLocale());

  async function changeAssignment(change: ProbeAssignmentChange) {
    setError(null);
    try {
      await onChange(change);
      setSelectedId('');
      candidates.refresh();
    } catch (reason) {
      if (reason instanceof ApiResourceCancelledError) return;
      setError(t('commonRequestFailed'));
    }
  }

  return (
    <SheetDialog
      title={t('zoneSheetProbeTitle').replace('{location}', () => zoneName)}
      onClose={onClose}
      t={t}
    >
      {({ isBusy, close, submit }) => (
        <div className={styles.form}>
          <h3>{t('zoneSheetProbesUsedHere')}</h3>
          {loading && <p role="status">{t('loading')}</p>}
          {readError && (
            <div className={styles.actions} role="alert">
              <p>{t('commonRequestFailed')}</p>
              <button
                className="secondary-button"
                type="button"
                onClick={() => {
                  assignments.refresh();
                  candidates.refresh();
                }}
              >
                {t('commonRetry')}
              </button>
            </div>
          )}
          {!assignments.loading && !assignments.error && !used.length && (
            <p className="muted">{t('zoneNoProbe')}</p>
          )}
          {used.length > 0 && (
            <ul className={styles.probes}>
              {used.map((probe) => {
                const placement = probe.placed_in;
                const age = formatLocationProbeAge(
                  probe.last_reading_at,
                  now,
                  t,
                );
                const last = formatLocationReading(
                  probe.last_temperature_c,
                  '°C',
                  number,
                );
                const place = !placement
                  ? '—'
                  : placement.id === zoneId
                    ? t('zoneSheetProbePlacedHere')
                    : t('zoneSheetProbePlacedElsewhere').replace(
                        '{location}',
                        placement.name,
                      );
                return (
                  <li key={probe.assignment_id}>
                    <div className={styles.probeFacts}>
                      <strong>{probe.code}</strong>{' '}
                      <span>
                        {last}{' '}
                        <span className={styles.age}>
                          {age === '—'
                            ? age
                            : t('probeReadingAgo').replace('{duration}', age)}
                        </span>
                      </span>
                      <small>
                        {probe.locations.length
                          ? t('zoneSheetProbeShared').replace(
                              '{placement}',
                              place,
                            )
                          : place}{' '}
                        {t('zoneSheetProbeSince').replace(
                          '{date}',
                          formatDisplayDate(probe.valid_from),
                        )}
                      </small>
                    </div>
                    <button
                      type="button"
                      className="secondary-button"
                      aria-label={`${t('zoneSheetRemoveProbe')} ${probe.code}`}
                      disabled={
                        isBusy ||
                        loading ||
                        readError ||
                        probe.valid_to !== null
                      }
                      onClick={() =>
                        void submit(() =>
                          changeAssignment({
                            assignmentId: probe.assignment_id,
                          }),
                        )
                      }
                    >
                      {t('zoneSheetRemoveProbe')}
                    </button>
                  </li>
                );
              })}
            </ul>
          )}
          <form
            className={`fake-form ${styles.form}`}
            onSubmit={(event) => {
              event.preventDefault();
              if (selected && !loading && !readError)
                void submit(() => changeAssignment({ probeId: selected.id }));
            }}
          >
            <div className={styles.addPanel}>
              <h3>{t('zoneSheetAddProbe')}</h3>
              <label>
                {t('zoneSheetProbeSelect')}
                <select
                  value={selectedId}
                  onChange={(event) => setSelectedId(event.target.value)}
                  aria-describedby={
                    selected?.locations.length ? warningId : undefined
                  }
                  disabled={isBusy || loading || readError || !available.length}
                >
                  <option value="" disabled>
                    {t('zoneSheetProbeSelectPrompt')}
                  </option>
                  {available.map((probe) => (
                    <option key={probe.id} value={probe.id}>
                      {probe.code}
                      {probe.locations.length
                        ? ` (${otherLocations(probe)})`
                        : ''}
                    </option>
                  ))}
                </select>
              </label>
              {selected && selected.locations.length > 0 && (
                <p id={warningId} className={styles.warning}>
                  {t('zoneSheetProbeSharedWarning')
                    .replace('{locations}', () => otherLocations(selected))
                    .replace('{probe}', () => selected.code)}
                </p>
              )}
            </div>
            {error && (
              <p className="inline-error" role="alert">
                {error}
              </p>
            )}
            <footer className={styles.actions}>
              <button
                className="secondary-button"
                type="button"
                disabled={isBusy}
                onClick={close}
              >
                {t('cancel')}
              </button>
              <button
                type="submit"
                className="primary-button"
                disabled={isBusy || !selected || loading || readError}
              >
                {t('adminAddProbe')}
              </button>
            </footer>
          </form>
        </div>
      )}
    </SheetDialog>
  );
}
