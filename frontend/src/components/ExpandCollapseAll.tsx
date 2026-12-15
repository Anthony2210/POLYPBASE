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
        className="secondary-button"
        disabled={disabled || allExpanded}
        onClick={onExpandAll}
      >
        {expandLabel}
      </button>
      <button
        type="button"
        className="secondary-button"
        disabled={disabled || !anyExpanded}
        onClick={onCollapseAll}
      >
        {collapseLabel}
      </button>
    </fieldset>
  );
}
