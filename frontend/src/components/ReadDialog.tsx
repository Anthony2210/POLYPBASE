import { type ReactNode, useId, useLayoutEffect, useRef } from 'react';

import type { Translator } from '../i18n';
import ModalPortal from './ModalPortal';
import styles from './ReadDialog.module.css';

export default function ReadDialog({
  children,
  fullScreen,
  title,
  onClose,
  t,
}: {
  children: ReactNode;
  fullScreen?: boolean;
  title: string;
  onClose: () => void;
  t: Translator;
}) {
  const titleId = useId();
  const dialogRef = useRef<HTMLDialogElement>(null);

  useLayoutEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) return;
    const trigger = document.activeElement;
    dialog.showModal();
    return () => {
      dialog.close();
      if (trigger instanceof HTMLElement && trigger.isConnected)
        trigger.focus();
    };
  }, []);

  return (
    <ModalPortal>
      <dialog
        aria-labelledby={titleId}
        className={
          fullScreen ? `${styles.dialog} ${styles.fullScreen}` : styles.dialog
        }
        ref={dialogRef}
        onCancel={(event) => {
          event.preventDefault();
          onClose();
        }}
      >
        <header className={styles.header}>
          <h2 id={titleId}>{title}</h2>
          <button type="button" className="secondary-button" onClick={onClose}>
            {t('close')}
          </button>
        </header>
        <div className={styles.content}>{children}</div>
      </dialog>
    </ModalPortal>
  );
}
