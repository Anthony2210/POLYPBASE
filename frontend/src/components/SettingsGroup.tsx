import { type ReactNode, type Ref, useId } from 'react';

import styles from './SettingsGroup.module.css';

export function SettingsGroup({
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
    <section className={styles.card} aria-labelledby={id}>
      <h3
        className={`exchange-heading ${styles.title}`}
        id={id}
        ref={titleRef}
        tabIndex={titleRef ? -1 : undefined}
      >
        {title}
      </h3>
      {children}
    </section>
  );
}

export function SettingRow({
  title,
  description,
  children,
}: {
  title: string;
  description?: string;
  children: ReactNode;
}) {
  const id = useId();
  return (
    <div
      className={styles.row}
      role="group"
      aria-labelledby={id}
      aria-describedby={description ? `${id}-description` : undefined}
    >
      <div className={styles.label}>
        <strong id={id}>{title}</strong>
        {description ? (
          <small id={`${id}-description`}>{description}</small>
        ) : null}
      </div>
      {children}
    </div>
  );
}
