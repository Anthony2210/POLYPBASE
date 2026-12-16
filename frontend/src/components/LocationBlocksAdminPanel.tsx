import { type FormEvent, useEffect, useRef, useState } from 'react';

import type { LocationBlock } from '../types/admin';
import { getErrorMessage } from '../utils/errors';
import type { Translator, TranslationKey } from '../i18n';
import PolypbaseIcon from './PolypbaseIcon';
import { LoadingState } from './states/LoadingBlock';
import styles from './LocationBlocksAdminPanel.module.css';

function tAnticipated(t: Translator, key: string) {
  return t(key as TranslationKey);
}

type LocationBlockPayload = Pick<LocationBlock, 'name' | 'display_order'>;
type LocationBlockDraft = { name: string; display_order: string };

type Props = {
  blocks: LocationBlock[];
  loadStatus: 'loading' | 'error' | 'ready';
  loadError: string | null;
  onRetry: () => void;
  onCreate: (payload: LocationBlockPayload) => Promise<LocationBlock>;
  onUpdate: (
    blockId: number,
    payload: Partial<LocationBlockPayload>,
  ) => Promise<LocationBlock>;
  onDelete: (blockId: number) => Promise<void>;
  t: Translator;
};

export default function LocationBlocksAdminPanel({
  blocks,
  loadStatus,
  loadError,
  onRetry,
  onCreate,
  onUpdate,
  onDelete,
  t,
}: Props) {
  const [newName, setNewName] = useState('');
  const [newOrder, setNewOrder] = useState('');
  const [editingId, setEditingId] = useState<number | null>(null);
  const [draft, setDraft] = useState<LocationBlockDraft | null>(null);
  const [busy, setBusy] = useState(false);
  const [nameRequired, setNameRequired] = useState(false);
  const [mutationError, setMutationError] = useState<string | null>(null);
  const [announcement, setAnnouncement] = useState('');
  const addButtonRef = useRef<HTMLButtonElement>(null);
  const editButtonsRef = useRef(new Map<number, HTMLButtonElement>());
  const returnFocusBlockIdRef = useRef<number | null>(null);

  useEffect(() => {
    if (editingId !== null || returnFocusBlockIdRef.current === null) return;
    const blockId = returnFocusBlockIdRef.current;
    returnFocusBlockIdRef.current = null;
    const button = editButtonsRef.current.get(blockId);
    if (button?.isConnected) button.focus();
  }, [editingId]);

  async function createBlock(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const name = newName.trim();
    if (!name) {
      setNameRequired(true);
      return;
    }
    const displayOrder = newOrder.trim() ? Number(newOrder) : null;
    if (displayOrder !== null && !Number.isInteger(displayOrder)) return;

    setBusy(true);
    setMutationError(null);
    setAnnouncement('');
    try {
      await onCreate({ name, display_order: displayOrder });
      setNewName('');
      setNewOrder('');
      setNameRequired(false);
      setAnnouncement(tAnticipated(t, 'adminLabBlockSaved'));
    } catch (error) {
      setMutationError(getErrorMessage(error, t('commonRequestFailed')));
    } finally {
      setBusy(false);
    }
  }

  function beginEdit(block: LocationBlock) {
    setEditingId(block.id);
    setDraft({
      name: block.name,
      display_order:
        block.display_order === null ? '' : String(block.display_order),
    });
    setMutationError(null);
    setNameRequired(false);
    setAnnouncement('');
  }

  async function saveEdit(event: FormEvent<HTMLFormElement>, blockId: number) {
    event.preventDefault();
    if (!draft) return;
    const name = draft.name.trim();
    if (!name) {
      setNameRequired(true);
      return;
    }
    const displayOrder = draft.display_order.trim()
      ? Number(draft.display_order)
      : null;
    if (displayOrder !== null && !Number.isInteger(displayOrder)) return;

    setBusy(true);
    setMutationError(null);
    setAnnouncement('');
    try {
      await onUpdate(blockId, {
        name,
        display_order: displayOrder,
      });
      returnFocusBlockIdRef.current = blockId;
      setEditingId(null);
      setDraft(null);
      setNameRequired(false);
      setAnnouncement(tAnticipated(t, 'adminLabBlockSaved'));
    } catch (error) {
      setMutationError(getErrorMessage(error, t('commonRequestFailed')));
    } finally {
      setBusy(false);
    }
  }

  async function deleteBlock(block: LocationBlock) {
    setBusy(true);
    setMutationError(null);
    setAnnouncement('');
    try {
      await onDelete(block.id);
      if (editingId === block.id) {
        setEditingId(null);
        setDraft(null);
      }
      addButtonRef.current?.focus();
      setAnnouncement(tAnticipated(t, 'adminLabBlockDeleted'));
    } catch (error) {
      setMutationError(getErrorMessage(error, t('commonRequestFailed')));
    } finally {
      setBusy(false);
    }
  }

  const nameLabel = tAnticipated(t, 'adminLabBlockName');
  const orderLabel = tAnticipated(t, 'adminLabBlockOrder');

  return (
    <section
      className={styles.section}
      aria-labelledby="location-blocks-title"
      aria-busy={loadStatus === 'loading' || undefined}
    >
      <h3 id="location-blocks-title">
        {tAnticipated(t, 'adminLabBlocksTitle')}
      </h3>
      <form className={styles.createForm} onSubmit={createBlock}>
        <label className={styles.field}>
          <span>{nameLabel}</span>
          <input
            autoComplete="off"
            aria-invalid={(nameRequired && editingId === null) || undefined}
            aria-describedby={
              nameRequired && editingId === null
                ? 'location-block-create-name-error'
                : undefined
            }
            disabled={busy}
            required
            value={newName}
            onChange={(event) => {
              setNewName(event.target.value);
              setNameRequired(false);
            }}
            onInvalid={(event) => {
              if (event.currentTarget.validity.valueMissing)
                setNameRequired(true);
            }}
          />
          {nameRequired && editingId === null ? (
            <span
              className={styles.fieldError}
              id="location-block-create-name-error"
            >
              {tAnticipated(t, 'adminLabBlockNameRequired')}
            </span>
          ) : null}
        </label>
        <label className={styles.field}>
          <span>{orderLabel}</span>
          <input
            inputMode="numeric"
            type="number"
            step="1"
            disabled={busy}
            value={newOrder}
            onChange={(event) => setNewOrder(event.target.value)}
          />
        </label>
        <button
          ref={addButtonRef}
          className="secondary-button"
          disabled={busy}
          type="submit"
        >
          {tAnticipated(t, 'adminLabAddBlock')}
        </button>
      </form>

      <p className={styles.feedback} role="status" aria-live="polite">
        {announcement}
      </p>
      {mutationError ? (
        <p className={styles.error} role="alert">
          {mutationError}
        </p>
      ) : null}

      {loadStatus === 'loading' ? (
        <LoadingState label={t('loading')} shape="row" count={2} />
      ) : loadStatus === 'error' ? (
        <div className={styles.error} role="alert">
          <p>{loadError}</p>
          <button className="secondary-button" type="button" onClick={onRetry}>
            {t('commonRetry')}
          </button>
        </div>
      ) : blocks.length === 0 ? (
        <p className="muted compact-text">
          {tAnticipated(t, 'adminLabNoBlocks')}
        </p>
      ) : (
        <div className="member-table-shell">
          <table className={`member-table ${styles.table}`}>
            <thead>
              <tr>
                <th scope="col">{nameLabel}</th>
                <th scope="col">{orderLabel}</th>
                <th scope="col" className="member-action-heading" />
              </tr>
            </thead>
            <tbody>
              {blocks.map((block) =>
                editingId === block.id && draft ? (
                  <tr key={block.id}>
                    <td colSpan={3}>
                      <form
                        className={styles.editForm}
                        onSubmit={(event) => saveEdit(event, block.id)}
                      >
                        <label className={styles.field}>
                          <span>{nameLabel}</span>
                          <input
                            autoComplete="off"
                            aria-invalid={nameRequired || undefined}
                            aria-describedby={
                              nameRequired
                                ? `location-block-${block.id}-name-error`
                                : undefined
                            }
                            required
                            disabled={busy}
                            value={draft.name}
                            onChange={(event) => {
                              setDraft({ ...draft, name: event.target.value });
                              setNameRequired(false);
                            }}
                            onInvalid={(event) => {
                              if (event.currentTarget.validity.valueMissing)
                                setNameRequired(true);
                            }}
                          />
                          {nameRequired ? (
                            <span
                              className={styles.fieldError}
                              id={`location-block-${block.id}-name-error`}
                            >
                              {tAnticipated(t, 'adminLabBlockNameRequired')}
                            </span>
                          ) : null}
                        </label>
                        <label className={styles.field}>
                          <span>{orderLabel}</span>
                          <input
                            inputMode="numeric"
                            type="number"
                            step="1"
                            disabled={busy}
                            value={draft.display_order}
                            onChange={(event) =>
                              setDraft({
                                ...draft,
                                display_order: event.target.value,
                              })
                            }
                          />
                        </label>
                        <span className={styles.actions}>
                          <button
                            className="secondary-button"
                            disabled={busy}
                            type="submit"
                          >
                            {t('commonSave')}
                          </button>
                          <button
                            className="secondary-button"
                            disabled={busy}
                            type="button"
                            onClick={() => {
                              returnFocusBlockIdRef.current = block.id;
                              setEditingId(null);
                              setDraft(null);
                              setNameRequired(false);
                            }}
                          >
                            {t('cancel')}
                          </button>
                        </span>
                      </form>
                    </td>
                  </tr>
                ) : (
                  <tr key={block.id}>
                    <td>{block.name}</td>
                    <td className={styles.order}>
                      {block.display_order ?? ''}
                    </td>
                    <td className="member-action-cell">
                      <span className={styles.actions}>
                        <button
                          ref={(node) => {
                            if (node)
                              editButtonsRef.current.set(block.id, node);
                            else editButtonsRef.current.delete(block.id);
                          }}
                          className="secondary-button"
                          disabled={busy || editingId !== null}
                          type="button"
                          onClick={() => beginEdit(block)}
                        >
                          <PolypbaseIcon name="edit" size={16} />
                          {t('adminLabEditLocation')}
                        </button>
                        <button
                          className="secondary-button"
                          disabled={busy || editingId !== null}
                          type="button"
                          onClick={() => void deleteBlock(block)}
                        >
                          {t('adminLabDeleteLocation')}
                        </button>
                      </span>
                    </td>
                  </tr>
                ),
              )}
            </tbody>
          </table>
        </div>
      )}
    </section>
  );
}
