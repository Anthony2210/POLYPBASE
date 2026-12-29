import { forwardRef, type ReactNode } from 'react';
import styles from './GroupHeading.module.css';

const GroupHeading = forwardRef<
  HTMLHeadingElement,
  {
    as?: 'h2' | 'h3';
    children: ReactNode;
    id?: string;
    tabIndex?: number;
  }
>(function GroupHeading({ as: Heading = 'h2', children, id, tabIndex }, ref) {
  return (
    <Heading ref={ref} className={styles.heading} id={id} tabIndex={tabIndex}>
      {children}
    </Heading>
  );
});

export default GroupHeading;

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
