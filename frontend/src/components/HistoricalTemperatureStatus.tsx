import { createTranslator, type Language } from '../i18n';
import { InlineError } from './states';

export default function HistoricalTemperatureStatus({
  loading,
  failed,
  retry,
  language,
}: {
  loading: boolean;
  failed: boolean;
  retry: () => void;
  language: Language;
}) {
  const t = createTranslator(language);
  return (
    <>
      <span className="sr-only" role="status">
        {loading ? t('historicalTemperatureLoading') : null}
      </span>
      {failed ? (
        <InlineError
          compact
          className="bio-trend-series-status"
          title={t('commonTemperatureUnavailableTitle')}
          message={t('historicalTemperatureFailed')}
          retryLabel={t('commonRetry')}
          onRetry={retry}
        />
      ) : null}
    </>
  );
}
