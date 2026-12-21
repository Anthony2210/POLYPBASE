import { type ReactNode, type Ref, useId } from 'react';
import styles from './ProfileView.module.css';

export function ProfileSettingsCard({
  title,
  titleRef,
  children,
}: {
  title: string;
  titleRef?: Ref<HTMLHeadingElement>;
  children: ReactNode;
}) {
  const id = useId();
  return (
    <section
      className={`profile-block ${styles.preferencesCard}`}
      aria-labelledby={id}
    >
      <div className="section-title">
        <h2 id={id} ref={titleRef} tabIndex={titleRef ? -1 : undefined}>
          {title}
        </h2>
      </div>
      {children}
    </section>
  );
}

export function ProfileSettingRow({
  label,
  children,
}: {
  label: ReactNode;
  children?: ReactNode;
}) {
  return (
    <div className={styles.searchDeviceRow}>
      {label}
      {children}
    </div>
  );
}
