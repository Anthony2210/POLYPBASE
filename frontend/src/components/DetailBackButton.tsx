import { ArrowLeft } from 'lucide-react';
import styles from './DetailBackButton.module.css';

type DetailBackButtonProps = {
  label: string;
  onBack: () => void;
};

export default function DetailBackButton({
  label,
  onBack,
}: DetailBackButtonProps) {
  return (
    <button
      className={`secondary-button button-icon-label ${styles.button}`}
      type="button"
      onClick={onBack}
    >
      <ArrowLeft aria-hidden="true" className={styles.arrow} size={20} />
      {label}
    </button>
  );
}
