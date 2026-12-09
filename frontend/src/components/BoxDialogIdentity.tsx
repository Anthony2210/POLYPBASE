import type { ReactNode } from 'react';

import styles from './BoxDialogIdentity.module.css';

export default function BoxDialogIdentity({
  code,
  species,
  fact,
}: {
  code: string;
  species: string;
  fact?: { label: string; value: string; action?: ReactNode };
}) {
  return (
    <div className={styles.summary}>
      <div className={styles.identity}>
        <strong>{code}</strong>
        <small>{species}</small>
      </div>
      {fact ? (
        <dl className={styles.fact}>
          <dt>{fact.label}</dt>
          <dd>
            <span className={styles.factValue}>{fact.value}</span>
            {fact.action}
          </dd>
        </dl>
      ) : null}
    </div>
  );
}
