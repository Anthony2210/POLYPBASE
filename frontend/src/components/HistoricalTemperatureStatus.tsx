import { createTranslator, type Language } from '../i18n';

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
        <span className="bio-trend-series-status" role="alert">
          {t('historicalTemperatureFailed')}{' '}
          <button
            type="button"
            className="bio-trend-series-retry"
            onClick={retry}
          >
            {t('commonTryAgain')}
          </button>
        </span>
      ) : null}
    </>
  );
}
