import { type FormEvent, type ReactNode, useMemo, useState } from 'react';

import useMutationDialog from '../hooks/useMutationDialog';
import { getLanguageLocale, type Translator } from '../i18n';
import type { ThermalZone } from '../types';
import type { LocationBlock, LocationBlockPayload } from '../types/admin';
import { getErrorMessage } from '../utils/errors';
import Checkbox from './Checkbox';
import { useConfirmAction } from './ConfirmActionModal';
import ModalPortal from './ModalPortal';
import PolypbaseIcon from './PolypbaseIcon';
import { LoadingState } from './states/LoadingBlock';
import styles from './LocationBlocksAdminPanel.module.css';

type Props = {
  blocks: LocationBlock[];
  addLocation: ReactNode;
  renderLocations: (locations: ThermalZone[]) => ReactNode;
  locations: ThermalZone[];
  loadStatus: 'loading' | 'error' | 'ready';
  loadError: string | null;
  onRetry: () => void;
  onCreate: (payload: LocationBlockPayload) => Promise<LocationBlock>;
  onUpdate: (
    blockId: number,
    payload: Partial<LocationBlockPayload>,
  ) => Promise<LocationBlock>;
  onDelete: (blockId: number) => Promise<void>;
  onLocationsChanged: (blockId: number, locationIds: number[]) => Promise<void>;
  t: Translator;
};

export default function LocationBlocksAdminPanel({
  blocks,
  addLocation,
  renderLocations,
  locations,
  loadStatus,
  loadError,
  onRetry,
  onCreate,
  onUpdate,
  onDelete,
  onLocationsChanged,
  t,
}: Props) {
  const [dialog, setDialog] = useState<{
    block?: LocationBlock;
    membership?: LocationBlock;
  } | null>(null);
  const [name, setName] = useState('');
  const [query, setQuery] = useState('');
  const [selected, setSelected] = useState<number[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [announcement, setAnnouncement] = useState('');
  const { confirmAction, confirmActionModal } = useConfirmAction();
  const groups = useMemo(() => {
    const byBlock = new Map<number | null, ThermalZone[]>();
    const blockIds = new Set(blocks.map((block) => block.id));
    for (const zone of locations) {
      const id = zone.block?.id;
      const key = id !== undefined && blockIds.has(id) ? id : null;
      const group = byBlock.get(key) ?? [];
      group.push(zone);
      byBlock.set(key, group);
    }
    const collator = new Intl.Collator(getLanguageLocale(t.language), {
      sensitivity: 'accent',
    });
    return {
      blocks: [...blocks]
        .sort((a, b) => collator.compare(a.name, b.name) || a.id - b.id)
        .map((block) => ({ block, members: byBlock.get(block.id) ?? [] })),
      unassigned: byBlock.get(null) ?? [],
    };
  }, [blocks, locations, t.language]);
  const filteredLocations = locations.filter((zone) =>
    zone.name.toLocaleLowerCase().includes(query.toLocaleLowerCase()),
  );

  function openCreate() {
    setName('');
    setError(null);
    setDialog({});
  }
  function openEdit(block: LocationBlock) {
    setName(block.name);
    setError(null);
    setDialog({ block });
  }
  function openMembership(block: LocationBlock) {
    setQuery('');
    setError(null);
    setSelected(
      locations
        .filter((zone) => zone.block?.id === block.id)
        .map((zone) => zone.id),
    );
    setDialog({ membership: block });
  }
  async function saveName(event: FormEvent) {
    event.preventDefault();
    const clean = name.trim();
    if (!clean) {
      setError(t('adminLabBlockNameRequired'));
      return;
    }
    setBusy(true);
    setError(null);
    try {
      if (dialog?.block) await onUpdate(dialog.block.id, { name: clean });
      else await onCreate({ name: clean });
      setDialog(null);
      setAnnouncement(t('adminLabBlockSaved'));
    } catch (reason) {
      setError(getErrorMessage(reason, t('commonRequestFailed')));
    } finally {
      setBusy(false);
    }
  }
  async function saveMembership(event: FormEvent) {
    event.preventDefault();
    if (!dialog?.membership) return;
    setBusy(true);
    setError(null);
    try {
      await onLocationsChanged(dialog.membership.id, selected);
      setDialog(null);
      setAnnouncement(t('adminLabBlockSaved'));
    } catch (reason) {
      setError(getErrorMessage(reason, t('commonRequestFailed')));
    } finally {
      setBusy(false);
    }
  }
  async function removeBlock(block: LocationBlock) {
    if (busy) return;
    const confirmed = await confirmAction({
      title: t('adminLabDeleteTitle').replace('{zone}', block.name),
      message: t('adminLabDeleteBlockHelp'),
      confirmLabel: t('adminLabDeleteLocation'),
      cancelLabel: t('cancel'),
      variant: 'danger',
    });
    if (!confirmed) return;
    setBusy(true);
    setError(null);
    try {
      await onDelete(block.id);
      setAnnouncement(t('adminLabBlockDeleted'));
    } catch (reason) {
      setError(getErrorMessage(reason, t('commonRequestFailed')));
    } finally {
      setBusy(false);
    }
  }

  return (
    <>
      <div className="admin-section-toolbar">
        {addLocation}
        <button
          className="label-list-ghost-button button-icon-label"
          type="button"
          aria-haspopup="dialog"
          disabled={busy || loadStatus !== 'ready'}
          onClick={openCreate}
        >
          <PolypbaseIcon name="plus" size={16} />
          {t('adminLabAddBlock')}
        </button>
      </div>
      <p className="sr-only" role="status">
        {announcement}
      </p>
      {error && !dialog ? (
        <p className="inline-error" role="alert">
          {error}
        </p>
      ) : null}
      {loadStatus === 'loading' ? (
        <LoadingState label={t('loading')} shape="row" count={2} />
      ) : loadStatus === 'error' ? (
        <div>
          <p className="inline-error" role="alert">
            {loadError}
          </p>
          <button className="secondary-button" type="button" onClick={onRetry}>
            {t('commonRetry')}
          </button>
          {renderLocations(locations)}
        </div>
      ) : (
        <div className={styles.locationGroups}>
          {groups.blocks.map(({ block, members }) => (
            <section
              key={block.id}
              className={styles.locationGroup}
              aria-labelledby={`location-block-${block.id}`}
            >
              <header className={styles.groupHeading}>
                <div className={styles.groupTitleActions}>
                  <h3
                    id={`location-block-${block.id}`}
                    className="overview-group-heading"
                  >
                    {block.name}{' '}
                    <small className="overview-group-progress">
                      ({members.length})
                    </small>
                  </h3>
                  <span className="lab-location-actions">
                    <button
                      className="icon-button lab-location-action"
                      type="button"
                      aria-haspopup="dialog"
                      disabled={busy}
                      aria-label={t('adminLabEditTitle').replace(
                        '{zone}',
                        block.name,
                      )}
                      title={t('adminLabEditLocation')}
                      onClick={() => openEdit(block)}
                    >
                      <PolypbaseIcon name="edit" size={16} />
                    </button>
                    <button
                      className="icon-button lab-location-action"
                      type="button"
                      aria-haspopup="dialog"
                      disabled={busy}
                      aria-label={t('adminLabDeleteTitle').replace(
                        '{zone}',
                        block.name,
                      )}
                      title={t('adminLabDeleteLocation')}
                      onClick={() => void removeBlock(block)}
                    >
                      <PolypbaseIcon name="delete" size={16} />
                    </button>
                  </span>
                </div>
                <button
                  className="label-list-ghost-button"
                  type="button"
                  aria-haspopup="dialog"
                  disabled={busy}
                  onClick={() => openMembership(block)}
                >
                  {t('adminLabChooseLocations')}
                </button>
              </header>
              {renderLocations(members)}
            </section>
          ))}
          {groups.unassigned.length ? (
            <section
              className={styles.locationGroup}
              aria-labelledby="unassigned-location-block"
            >
              <header className={styles.groupHeading}>
                <h3
                  id="unassigned-location-block"
                  className="overview-group-heading"
                >
                  {t('adminLabNoBlock')}{' '}
                  <small className="overview-group-progress">
                    ({groups.unassigned.length})
                  </small>
                </h3>
              </header>
              {renderLocations(groups.unassigned)}
            </section>
          ) : !groups.blocks.length ? (
            renderLocations([])
          ) : null}
        </div>
      )}
      {dialog ? (
        <BlockDialog
          busy={busy}
          onClose={() => setDialog(null)}
          title={
            dialog.membership
              ? t('adminLabChooseLocations')
              : dialog.block
                ? t('adminLabEditBlock')
                : t('adminLabAddBlock')
          }
          t={t}
        >
          {({ initialFocusRef, close }) =>
            dialog.membership ? (
              <form className="lab-location-form" onSubmit={saveMembership}>
                <label className="lab-location-field">
                  <span>{t('commonSearch')}</span>
                  <input
                    ref={initialFocusRef}
                    type="search"
                    disabled={busy}
                    value={query}
                    onChange={(event) => setQuery(event.target.value)}
                  />
                </label>
                <div className={styles.locationChoices}>
                  {filteredLocations.map((zone) => (
                    <Checkbox
                      key={zone.id}
                      label={zone.name}
                      disabled={busy}
                      checked={selected.includes(zone.id)}
                      onChange={(checked) =>
                        setSelected((current) =>
                          checked
                            ? [...current, zone.id]
                            : current.filter((id) => id !== zone.id),
                        )
                      }
                    />
                  ))}
                </div>
                {error ? (
                  <p className="inline-error" role="alert">
                    {error}
                  </p>
                ) : null}
                <DialogActions busy={busy} close={close} t={t} />
              </form>
            ) : (
              <form className="lab-location-form" onSubmit={saveName}>
                <label className="lab-location-field lab-location-field-wide">
                  <span>{t('adminLabBlockName')}</span>
                  <input
                    ref={initialFocusRef}
                    autoComplete="off"
                    maxLength={120}
                    disabled={busy}
                    value={name}
                    onChange={(event) => setName(event.target.value)}
                  />
                </label>
                <DialogActions busy={busy} close={close} t={t} />
                {error ? (
                  <p className="inline-error" role="alert">
                    {error}
                  </p>
                ) : null}
              </form>
            )
          }
        </BlockDialog>
      ) : null}
      {confirmActionModal}
    </>
  );
}

function BlockDialog({
  busy,
  onClose,
  title,
  t,
  children,
}: {
  busy: boolean;
  onClose: () => void;
  title: string;
  t: Translator;
  children: (
    controls: Pick<
      ReturnType<typeof useMutationDialog<HTMLInputElement>>,
      'initialFocusRef' | 'close'
    >,
  ) => ReactNode;
}) {
  const controls = useMutationDialog<HTMLInputElement>(busy, onClose);
  return (
    <ModalPortal>
      <div className="modal-backdrop" role="presentation">
        <section
          ref={controls.dialogRef}
          tabIndex={-1}
          className="lab-location-modal"
          role="dialog"
          aria-modal="true"
          aria-labelledby="location-block-dialog-title"
          aria-busy={busy || undefined}
        >
          <header className="lab-location-modal-heading">
            <h2 id="location-block-dialog-title">{title}</h2>
            <button
              className="modal-close-button"
              type="button"
              aria-label={t('close')}
              disabled={busy}
              onClick={controls.close}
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

function DialogActions({
  busy,
  close,
  t,
}: {
  busy: boolean;
  close: () => void;
  t: Translator;
}) {
  return (
    <footer className="lab-location-form-actions">
      <button
        className="secondary-button"
        type="button"
        disabled={busy}
        onClick={close}
      >
        {t('cancel')}
      </button>
      <button className="primary-button" type="submit" disabled={busy}>
        {busy ? t('saving') : t('commonSave')}
      </button>
    </footer>
  );
}
