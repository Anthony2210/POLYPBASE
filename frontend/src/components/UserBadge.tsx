import PolypbaseIcon from './PolypbaseIcon';
import styles from './UserBadge.module.css';

type UserBadgeProps = {
  initials: string;
  /** Profile photo; when present it replaces the initials. */
  imageUrl?: string | null;
  className?: string;
};

/**
 * Decorative round identity badge. The owning control provides the accessible
 * name. Colors and size follow `--user-badge-background`, `--user-badge-ink`
 * and `--user-badge-size` set by the owner.
 */
export default function UserBadge({
  initials,
  imageUrl,
  className,
}: UserBadgeProps) {
  return (
    <span
      className={className ? `${styles.badge} ${className}` : styles.badge}
      aria-hidden="true"
    >
      {imageUrl ? (
        <img className={styles.photo} src={imageUrl} alt="" />
      ) : initials ? (
        <span className={styles.initials}>{initials}</span>
      ) : (
        <PolypbaseIcon name="user" size={16} />
      )}
    </span>
  );
}
