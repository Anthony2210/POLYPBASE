import type { Translator } from '../i18n';

export default function BoxSearchResultStatus({
  status,
  t,
}: {
  status: string;
  t: Translator;
}) {
  switch (status) {
    case 'active':
      return <span className="sr-only">{t('boxInventoryStatusActive')}</span>;
    case 'inactive':
      return <span className="sr-only">{t('boxInventoryStatusInactive')}</span>;
    case 'pending_review':
      return <span className="sr-only">{t('boxInventoryStatusPending')}</span>;
    default:
      return null;
  }
}
