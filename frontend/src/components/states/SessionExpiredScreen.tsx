import { LogIn } from 'lucide-react';

import type { Translator } from '../../i18n';
import styles from './StateComponents.module.css';

export function SessionExpiredScreen({
  onReconnect,
  t,
  className,
}: {
  onReconnect: () => void;
  t: Translator;
  className?: string;
}) {
  return (
    <section
      className={[styles.sessionExpired, className].filter(Boolean).join(' ')}
      role="alert"
    >
      <div className={styles.screenHeader}>
        <span className={styles.screenIconSession} aria-hidden="true">
          <LogIn size={24} />
        </span>
        <h2 className={styles.screenTitle}>{t('commonSessionExpiredTitle')}</h2>
      </div>
      <p className={styles.screenMessage}>{t('commonSessionExpiredText')}</p>
      <div className={styles.screenActions}>
        <button
          type="button"
          className={[styles.actionButton, styles.actionPrimary].join(' ')}
          onClick={onReconnect}
        >
          {t('commonSessionExpiredAction')}
        </button>
      </div>
    </section>
  );
}
