import { X } from 'lucide-react';
import { useId, useRef } from 'react';

import { useDialogFocusTrap } from '../hooks/useDialogFocusTrap';
import type { Translator } from '../i18n';
import AuditJournalView from './AuditJournalView';
import ModalPortal from './ModalPortal';
import styles from './PersonalJournalModal.module.css';

export default function PersonalJournalModal({
  activeOrganizationId,
  isOpen,
  onClose,
  onOpenBoxByCode,
  t,
}: {
  activeOrganizationId: number | null;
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

  return (
    <ModalPortal>
      <div className={`${styles.backdrop} modal-backdrop`}>
        <div
          ref={dialogRef}
          tabIndex={-1}
          className={styles.dialog}
          role="dialog"
          aria-modal="true"
          aria-labelledby={titleId}
        >
          <header className={styles.header}>
            <h2 className={styles.title} id={titleId}>
              {t('auditJournalTitle')}
            </h2>
            <button
              ref={closeButtonRef}
              type="button"
              className={styles.closeButton}
              onClick={onClose}
            >
              <X size={18} aria-hidden="true" />
              <span>{t('close')}</span>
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
        </div>
      </div>
    </ModalPortal>
  );
}
