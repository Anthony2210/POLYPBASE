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
 * name. Colors and size follow `--user-badge-background`, `--user-badge-ink`
 * and `--user-badge-size` set by the owner.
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
