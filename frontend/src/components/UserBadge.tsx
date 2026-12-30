import { useState } from 'react';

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
 * name. The owner can set `--user-badge-background`, `--user-badge-ink`,
 * `--user-badge-size` and `--user-badge-initials-size`.
 */
export default function UserBadge({
  initials,
  imageUrl,
  className,
}: UserBadgeProps) {
  const [failedUrl, setFailedUrl] = useState<string | null>(null);

  return (
    <span
      className={className ? `${styles.badge} ${className}` : styles.badge}
      aria-hidden="true"
    >
      {imageUrl && imageUrl !== failedUrl ? (
        <img
          key={imageUrl}
          className={styles.photo}
          src={imageUrl}
          alt=""
          onError={() => setFailedUrl(imageUrl)}
        />
      ) : initials ? (
        <span className={styles.initials}>{initials}</span>
      ) : (
        <PolypbaseIcon name="user" size={16} />
      )}
    </span>
  );
}
