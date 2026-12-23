import type { ReactNode } from 'react';
import styles from './GroupHeading.module.css';

export default function GroupHeading({
  as: Heading = 'h2',
  children,
  id,
}: {
  as?: 'h2' | 'h3';
  children: ReactNode;
  id?: string;
}) {
  return (
    <Heading className={styles.heading} id={id}>
      {children}
    </Heading>
  );
}

export function GroupHeadingCount({
  children,
  title,
}: {
  children: ReactNode;
  title?: string;
}) {
  return (
    <small className={styles.count} title={title}>
      {children}
    </small>
  );
}
