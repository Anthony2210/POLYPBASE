import type { Translator } from '../i18n';
import AuditJournalView from './AuditJournalView';

export default function AdminAuditSection({
  activeOrganizationId,
  onOpenBoxByCode,
  t,
}: {
  activeOrganizationId: number;
  onOpenBoxByCode: (code: string) => void;
  t: Translator;
}) {
  return (
    <section
      className="admin-section admin-audit-section admin-audit-page"
      id="admin-history"
      aria-labelledby="admin-history-title"
    >
      <h2 className="sr-only" id="admin-history-title">
        {t('commonInstitutionActions')}
      </h2>
      <AuditJournalView
        activeOrganizationId={activeOrganizationId}
        mode="admin"
        onOpenBoxByCode={onOpenBoxByCode}
        t={t}
      />
    </section>
  );
}
