import styles from './BoxHistoryStatus.module.css';
import { createTranslator, type Language } from '../i18n';
import type { BoxHistoryState } from '../hooks/useBoxHistory';

export default function BoxHistoryStatus({
  history,
  language,
  showLoading = true,
}: {
  history: BoxHistoryState;
  language: Language;
  showPartial?: boolean;
  showLoading?: boolean;
}) {
  const t = createTranslator(language);
  if (!history.failed && (!history.loading || !showLoading)) return null;
  return (
    <div className={styles.status} role="status">
      <p>{t(history.failed ? 'historyFailed' : 'historyLoading')}</p>
      {history.failed ? (
        <button
          type="button"
          className="secondary-button compact-button"
          onClick={history.retry}
        >
          {t('reloadAction')}
        </button>
      ) : null}
    </div>
  );
}
