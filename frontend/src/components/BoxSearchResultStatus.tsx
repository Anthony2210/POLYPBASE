import { getBoxStatusPresentation } from '../boxStatus';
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
      return <span className="sr-only">{t('commonActiveBoxFilter')}</span>;
    case 'inactive':
      return <span className="sr-only">{t('commonInactiveBoxFilter')}</span>;
    case 'pending_review':
      return <span className="sr-only">{t('boxInventoryStatusPending')}</span>;
    case 'transferred':
      return (
        <span className="sr-only">
          {getBoxStatusPresentation(status, t.language).label}
        </span>
      );
    default:
      return null;
  }
}
