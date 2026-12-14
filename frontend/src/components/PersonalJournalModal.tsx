import { X } from 'lucide-react';
import { useEffect, useId, useRef } from 'react';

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

  useEffect(() => {
    if (!isOpen) return;
    const previouslyFocused =
      document.activeElement instanceof HTMLElement
        ? document.activeElement
        : null;
    closeButtonRef.current?.focus({ preventScroll: true });

    function handleKeyDown(event: KeyboardEvent) {
      if (event.key === 'Escape' && !event.defaultPrevented) {
        event.preventDefault();
        onClose();
      }
    }

    document.addEventListener('keydown', handleKeyDown);
    return () => {
      document.removeEventListener('keydown', handleKeyDown);
      previouslyFocused?.focus({ preventScroll: true });
    };
  }, [isOpen, onClose]);

  if (!isOpen) return null;

  function handleOpenBox(code: string) {
    onClose();
    onOpenBoxByCode(code);
  }

  return (
    <ModalPortal>
      <div className={`${styles.backdrop} modal-backdrop`}>
        <div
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
