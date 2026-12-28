export type SortDirection = 'ascending' | 'descending';
export type SortKind = 'text' | 'number' | 'date';
export type TableSort<Key extends string> = {
  key: Key;
  direction: SortDirection;
};

export function nextTableSort<Key extends string>(
  current: TableSort<Key> | null,
  key: Key,
  kind: SortKind,
): TableSort<Key> {
  const direction =
    current?.key === key
      ? current.direction === 'ascending'
        ? 'descending'
        : 'ascending'
      : kind === 'text'
        ? 'ascending'
        : 'descending';
  return { key, direction };
}

type SortValue = string | number | Date | null | undefined;
type SortKey<Row> = (row: Row) => SortValue;

function isMissing(value: SortValue) {
  return (
    value == null ||
    value === '' ||
    (typeof value !== 'string' && !Number.isFinite(Number(value)))
  );
}

/** Sort a complete list without mutating it. Supply raw values (not display copy),
 * in priority order, with the same value type for every row of each key. */
export function sortLoadedRows<Row>(
  rows: readonly Row[],
  direction: SortDirection,
  keys: readonly SortKey<Row>[],
  locale?: string,
): Row[] {
  const text = new Intl.Collator(locale, {
    numeric: true,
    sensitivity: 'accent',
  });
  const sign = direction === 'ascending' ? 1 : -1;
  return [...rows].sort((a, b) => {
    for (const key of keys) {
      const left = key(a);
      const right = key(b);
      if (isMissing(left)) {
        if (isMissing(right)) continue;
        return 1;
      }
      if (isMissing(right)) return -1;
      const difference =
        typeof left === 'string' && typeof right === 'string'
          ? text.compare(left, right)
          : Number(left) - Number(right);
      if (difference) return sign * difference;
    }
    return 0;
  });
}
