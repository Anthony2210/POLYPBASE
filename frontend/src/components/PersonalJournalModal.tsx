import { useId, useRef } from 'react';

import { useDialogFocusTrap } from '../hooks/useDialogFocusTrap';
import type { Translator } from '../i18n';
import AuditJournalView from './AuditJournalView';
import ModalPortal from './ModalPortal';
import styles from './PersonalJournalModal.module.css';
import PolypbaseIcon from './PolypbaseIcon';

export default function PersonalJournalModal({
  activeOrganizationId,
  organizationName = null,
  isOpen,
  onClose,
  onOpenBoxByCode,
  t,
}: {
  activeOrganizationId: number | null;
  organizationName?: string | null;
  isOpen: boolean;
  onClose: () => void;
  onOpenBoxByCode: (code: string) => void;
  t: Translator;
}) {
  const titleId = useId();
  const closeButtonRef = useRef<HTMLButtonElement>(null);
  const { dialogRef } = useDialogFocusTrap({
    isOpen,
    onClose,
    initialFocusRef: closeButtonRef,
  });

  if (!isOpen) return null;

  function handleOpenBox(code: string) {
    onClose();
    onOpenBoxByCode(code);
  }

  const subtitle = organizationName
    ? t('auditJournalPersonalSubtitle').replace(
        '{organization}',
        organizationName,
      )
    : t('auditJournalPersonalSubtitleFallback');

  return (
    <ModalPortal>
      {/* biome-ignore lint/a11y/noStaticElementInteractions: The backdrop closes the modal when clicked directly. */}
      <div
        className="modal-backdrop"
        role="presentation"
        onMouseDown={(event) => {
          if (event.target === event.currentTarget) onClose();
        }}
      >
        <section
          ref={dialogRef}
          tabIndex={-1}
          className={styles.dialog}
          role="dialog"
          aria-modal="true"
          aria-labelledby={titleId}
          onMouseDown={(event) => event.stopPropagation()}
        >
          <header className="modal-heading">
            <div>
              <h2 id={titleId}>{t('auditJournalPersonalTitle')}</h2>
              <p>{subtitle}</p>
            </div>
            <button
              ref={closeButtonRef}
              type="button"
              className={`modal-close-button ${styles.closeButton}`}
              aria-label={t('close')}
              title={t('close')}
              onClick={onClose}
            >
              <PolypbaseIcon name="close" size={18} aria-hidden="true" />
            </button>
          </header>
          <div className={styles.body}>
            <AuditJournalView
              activeOrganizationId={activeOrganizationId}
              mode="personal"
              onOpenBoxByCode={handleOpenBox}
              t={t}
            />
          </div>
        </section>
      </div>
    </ModalPortal>
  );
}
