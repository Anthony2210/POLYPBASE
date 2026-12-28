import { getBoxStatusPresentation } from '../boxStatus';
import type { Language, Translator } from '../i18n';
import type { LineageGraphNode } from '../types';
import { type Family, findRelatives } from '../utils/familyTimeline';
import type { FamilyFormat } from './FamilyTimeline';
import styles from './FamilyTimeline.module.css';

/** Phone family: direct relatives only, each opening its box. */
export default function FamilyList({
  family,
  format,
  language,
  t,
  onOpenBox,
}: {
  family: Family;
  format: FamilyFormat;
  language: Language;
  t: Translator;
  onOpenBox: (boxId: number, globalCode: string) => void;
}) {
  const { mothers, sisters, daughters } = findRelatives(family);
  const section = (
    title: string,
    nodes: LineageGraphNode[],
    emptyText: string | null,
  ) =>
    nodes.length || emptyText ? (
      <section className={styles.listSection}>
        <h3 className={styles.listTitle}>{title}</h3>
        {nodes.length ? (
          <ul className={styles.listItems}>
            {nodes.map((node) => {
              const status = getBoxStatusPresentation(node.status, language);
              const dates = [
                format.date(node.first_record_on),
                format.date(node.last_record_on),
              ]
                .filter(Boolean)
                .join(' – ');
              return (
                <li key={node.id}>
                  <button
                    type="button"
                    className={styles.listItem}
                    onClick={() => onOpenBox(node.id, node.global_code)}
                  >
                    <strong>{node.global_code}</strong>
                    <span className={`box-life-status is-${status.tone}`}>
                      {status.label}
                    </span>
                    <small className={styles.listDates}>
                      {dates || t('boxInventoryNoMeasurement')}
                    </small>
                  </button>
                </li>
              );
            })}
          </ul>
        ) : (
          <p className={styles.listEmpty}>{emptyText}</p>
        )}
      </section>
    ) : null;

  return (
    <div className={styles.list}>
      {section(t('familyMother'), mothers, t('familyMotherUnknown'))}
      {section(t('familySisters'), sisters, null)}
      {section(t('familyDaughters'), daughters, t('familyNoTransplant'))}
    </div>
  );
}
