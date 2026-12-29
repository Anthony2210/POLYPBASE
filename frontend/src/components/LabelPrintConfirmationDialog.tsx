import { useId, useLayoutEffect, useMemo, useRef, useState } from 'react';

import { Printer } from 'lucide-react';

import useMutationDialog from '../hooks/useMutationDialog';
import type { QrLabelItem } from '../utils/qrLabels';
import ModalPortal from './ModalPortal';

import confirmStyles from './ConfirmActionModal.module.css';
import styles from './LabelPrintConfirmationDialog.module.css';
import searchLabelStyles from './SearchLabel.module.css';

export type LabelPrintConfirmationCopy = {
  question: string;
  listTitle: string;
  confirmAll: string;
  confirmExceptions: string;
  no: string;
  search: string;
  confirmSelected: string;
  noMatches: string;
  saveError: string;
};

export default function LabelPrintConfirmationDialog({
  labels,
  copy,
  error,
  isSaving,
  onClose,
  onConfirm,
}: {
  labels: QrLabelItem[];
  copy: LabelPrintConfirmationCopy;
  error: string | null;
  isSaving: boolean;
  onClose: () => void;
  onConfirm: (boxIds: number[]) => Promise<boolean>;
}) {
  const titleId = useId();
  const searchRef = useRef<HTMLInputElement | null>(null);
  const [mode, setMode] = useState<'question' | 'exceptions'>('question');
  const [search, setSearch] = useState('');
  const [selectedIds, setSelectedIds] = useState(
    () => new Set(labels.map((label) => label.id)),
  );
  const { dialogRef, initialFocusRef, isBusy, close, submit } =
    useMutationDialog<HTMLButtonElement>(isSaving, onClose);
  const normalizedSearch = search.trim().toLocaleLowerCase();
  const visibleLabels = useMemo(
    () =>
      labels.filter((label) =>
        [label.globalCode, label.speciesName, label.strainName, label.zoneName]
          .filter(Boolean)
          .some((value) =>
            value?.toLocaleLowerCase().includes(normalizedSearch),
          ),
      ),
    [labels, normalizedSearch],
  );

  useLayoutEffect(() => {
    if (mode === 'exceptions') searchRef.current?.focus();
  }, [mode]);

  async function confirm(boxIds: number[]) {
    if (!boxIds.length) {
      close();
      return;
    }
    let saved = false;
    await submit(async () => {
      saved = await onConfirm(boxIds);
    });
    if (saved) close();
  }

  return (
    <ModalPortal>
      {/* biome-ignore lint/a11y/noStaticElementInteractions: The backdrop dismisses on pointer input; the No button and Escape key also dismiss the dialog. */}
      <div
        className={`modal-backdrop confirm-action-backdrop ${confirmStyles.root}`}
        role="presentation"
        onMouseDown={close}
      >
        <section
          ref={dialogRef}
          tabIndex={-1}
          aria-busy={isBusy}
          className="confirm-action-modal"
          role="dialog"
          aria-modal="true"
          aria-labelledby={titleId}
          onMouseDown={(event) => event.stopPropagation()}
        >
          <header className="confirm-action-heading">
            <span className="confirm-action-mark" aria-hidden="true">
              <Printer size={18} />
            </span>
            <div>
              <h2 id={titleId}>
                {mode === 'question' ? copy.question : copy.listTitle}
              </h2>
            </div>
          </header>

          {mode === 'question' ? (
            <>
              {error ? (
                <p className={`inline-error ${styles.error}`} role="alert">
                  {error}
                </p>
              ) : null}
              <footer className={`confirm-action-footer ${styles.actions}`}>
                <button
                  ref={initialFocusRef}
                  className="confirm-action-submit"
                  type="button"
                  disabled={isBusy}
                  onClick={() => void confirm(labels.map((label) => label.id))}
                >
                  {copy.confirmAll}
                </button>
                {labels.length >= 2 ? (
                  <button
                    className="confirm-action-cancel"
                    type="button"
                    disabled={isBusy}
                    onClick={() => setMode('exceptions')}
                  >
                    {copy.confirmExceptions}
                  </button>
                ) : null}
                <button
                  className="confirm-action-cancel"
                  type="button"
                  disabled={isBusy}
                  onClick={close}
                >
                  {copy.no}
                </button>
              </footer>
            </>
          ) : (
            <>
              <label className={`${searchLabelStyles.field} ${styles.search}`}>
                <span>{copy.search}</span>
                <input
                  ref={searchRef}
                  type="search"
                  value={search}
                  onChange={(event) => setSearch(event.target.value)}
                  disabled={isBusy}
                />
              </label>
              <div className={styles.list}>
                {visibleLabels.map((label) => (
                  <label className={styles.row} key={label.id}>
                    <input
                      type="checkbox"
                      checked={selectedIds.has(label.id)}
                      disabled={isBusy}
                      onChange={() =>
                        setSelectedIds((current) => {
                          const next = new Set(current);
                          if (next.has(label.id)) next.delete(label.id);
                          else next.add(label.id);
                          return next;
                        })
                      }
                    />
                    <span>
                      <strong>{label.globalCode}</strong>
                      <span>{label.speciesName}</span>
                      {label.strainName ? (
                        <small>{label.strainName}</small>
                      ) : null}
                    </span>
                  </label>
                ))}
                {!visibleLabels.length ? <p>{copy.noMatches}</p> : null}
              </div>
              {error ? (
                <p className={`inline-error ${styles.error}`} role="alert">
                  {error}
                </p>
              ) : null}
              <footer className={`confirm-action-footer ${styles.actions}`}>
                <button
                  className="confirm-action-cancel"
                  type="button"
                  disabled={isBusy}
                  onClick={close}
                >
                  {copy.no}
                </button>
                <button
                  className="confirm-action-submit"
                  type="button"
                  disabled={isBusy}
                  onClick={() =>
                    void confirm(
                      labels
                        .filter((label) => selectedIds.has(label.id))
                        .map((label) => label.id),
                    )
                  }
                >
                  {copy.confirmSelected}
                </button>
              </footer>
            </>
          )}
        </section>
      </div>
    </ModalPortal>
  );
}
