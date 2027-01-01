import type { ComponentPropsWithoutRef, ReactNode } from 'react';
import type { BoxStatusTone } from '../boxStatus';
import styles from './BoxHeader.module.css';

export type SheetHeaderLayout = 'desktop' | 'tablet' | 'phone';

type SheetHeaderProps = {
  layout: SheetHeaderLayout;
  title: string;
  titleAs?: 'h1' | 'h2';
  subtitle?: ReactNode;
  fields: ReactNode;
  /** Keep summary fields beside the identity except on phones. */
  fieldsPlacement?: 'aside';
  actions?: ReactNode;
  /** A full-width row under the fields; nothing is rendered when absent. */
  footer?: ReactNode;
  tools?: ReactNode;
  tone?: BoxStatusTone;
  temperatureLevel?: 'normal' | 'watch' | 'out';
  titleProps?: Omit<ComponentPropsWithoutRef<'h2'>, 'className' | 'children'>;
  titleCompanion?: ReactNode;
  identityExtra?: ReactNode;
  hooks?: Partial<
    Record<
      'identity' | 'title' | 'fields' | 'tools' | 'actions' | 'footer',
      string
    >
  >;
};

export default function SheetHeader({
  layout,
  title,
  titleAs = 'h2',
  subtitle,
  fields,
  fieldsPlacement,
  actions,
  footer,
  tools,
  tone,
  temperatureLevel,
  titleProps,
  titleCompanion,
  identityExtra,
  hooks,
}: SheetHeaderProps) {
  const Heading = titleAs;
  const className = (style: string, hook?: string) =>
    hook ? `${style} ${hook}` : style;
  return (
    <header
      className={styles.header}
      data-layout={layout}
      data-fields-placement={fieldsPlacement}
      data-tone={tone}
      data-temperature-level={temperatureLevel}
    >
      <div className={styles.grid}>
        <div className={className(styles.identity, hooks?.identity)}>
          <div className={className(styles.codeLine, hooks?.title)}>
            <Heading className={styles.code} {...titleProps}>
              {title}
            </Heading>
            {titleCompanion}
          </div>
          {subtitle ? <p className={styles.speciesLine}>{subtitle}</p> : null}
          {identityExtra}
        </div>
        {tools && (
          <div className={className(styles.tools, hooks?.tools)}>{tools}</div>
        )}
        <dl className={className(styles.fields, hooks?.fields)}>{fields}</dl>
        {actions && (
          <div className={className(styles.actions, hooks?.actions)}>
            {actions}
          </div>
        )}
        {footer && (
          <div className={className(styles.footer, hooks?.footer)}>
            {footer}
          </div>
        )}
      </div>
    </header>
  );
}

export function SheetHeaderField({
  label,
  labelFor,
  children,
}: {
  label: string;
  labelFor?: string;
  children: ReactNode;
}) {
  return (
    <div className={styles.field}>
      <dt className={styles.label}>
        {labelFor ? <label htmlFor={labelFor}>{label}</label> : label}
      </dt>
      <dd className={styles.value}>{children}</dd>
    </div>
  );
}

export function SheetHeaderMore({
  children,
  className,
}: {
  children: ReactNode;
  className?: string;
}) {
  return (
    <span className={className ? `${styles.more} ${className}` : styles.more}>
      {children}
    </span>
  );
}
