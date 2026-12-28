import type { Translator } from '../i18n';
import type { BoxCollectionState } from '../utils/boxCollection';
import styles from './BoxSearchResults.module.css';

export default function BoxSearchStatus({
  status,
  onRetry,
  t,
}: {
  status: BoxCollectionState['status'];
  onRetry: () => void;
  t: Translator;
}) {
  if (status === 'error') {
    return (
      <section className={`suggestion-panel ${styles.root}`} role="alert">
        <p className="muted compact-text">{t('boxCollectionLoadError')}</p>
        <button className="secondary-button" type="button" onClick={onRetry}>
          {t('commonTryAgain')}
        </button>
      </section>
    );
  }

  return (
    <section className={`suggestion-panel ${styles.root}`} role="status">
      <p className="muted compact-text">{t('loading')}</p>
    </section>
  );
}
