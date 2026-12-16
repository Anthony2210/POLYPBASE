import { ChevronsDown, ChevronsUp } from 'lucide-react';
import styles from './ExpandCollapseAll.module.css';

export default function ExpandCollapseAll({
  allExpanded,
  anyExpanded,
  collapseLabel,
  disabled,
  expandLabel,
  label,
  onCollapseAll,
  onExpandAll,
}: {
  allExpanded: boolean;
  anyExpanded: boolean;
  collapseLabel: string;
  disabled?: boolean;
  expandLabel: string;
  label: string;
  onCollapseAll: () => void;
  onExpandAll: () => void;
}) {
  return (
    <fieldset className={styles.root} aria-label={label}>
      <button
        type="button"
        className={styles.button}
        aria-label={expandLabel}
        title={expandLabel}
        disabled={disabled || allExpanded}
        onClick={onExpandAll}
      >
        <ChevronsDown size={16} aria-hidden="true" />
      </button>
      <button
        type="button"
        className={styles.button}
        aria-label={collapseLabel}
        title={collapseLabel}
        disabled={disabled || !anyExpanded}
        onClick={onCollapseAll}
      >
        <ChevronsUp size={16} aria-hidden="true" />
      </button>
    </fieldset>
  );
}
