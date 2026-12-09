import styles from './BoxDialogIdentity.module.css';

export default function BoxDialogIdentity({
  code,
  species,
  fact,
}: {
  code: string;
  species: string;
  fact?: { label: string; value: string };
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
          <dd>{fact.value}</dd>
        </dl>
      ) : null}
    </div>
  );
}
