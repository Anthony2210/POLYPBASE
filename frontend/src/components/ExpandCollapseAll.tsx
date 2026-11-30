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
    <div className={styles.root} role="group" aria-label={label}>
      <button
        type="button"
        className={styles.button}
        disabled={disabled || allExpanded}
        onClick={onExpandAll}
      >
        {expandLabel}
      </button>
      <button
        type="button"
        className={styles.button}
        disabled={disabled || !anyExpanded}
        onClick={onCollapseAll}
      >
        {collapseLabel}
      </button>
    </div>
  );
}
