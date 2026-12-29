import type { Translator } from '../i18n';
import type { MeasurementCorrectionHandle } from '../types';
import AuditJournalView from './AuditJournalView';
import styles from './AdminAuditSection.module.css';
import sectionStyles from './AdminSection.module.css';

export default function AdminAuditSection({
  activeOrganizationId,
  onEditMeasurement,
  onOpenBoxByCode,
  t,
}: {
  activeOrganizationId: number;
  onEditMeasurement: (measurement: MeasurementCorrectionHandle) => void;
  onOpenBoxByCode: (code: string) => void;
  t: Translator;
}) {
  return (
    <section
      className={`admin-section admin-audit-section admin-audit-page ${styles.root} ${sectionStyles.root}`}
      id="admin-history"
      aria-labelledby="admin-history-title"
    >
      <h2 className="sr-only" id="admin-history-title">
        {t('commonInstitutionActions')}
      </h2>
      <AuditJournalView
        activeOrganizationId={activeOrganizationId}
        mode="admin"
        onEditMeasurement={onEditMeasurement}
        onOpenBoxByCode={onOpenBoxByCode}
        t={t}
      />
    </section>
  );
}
