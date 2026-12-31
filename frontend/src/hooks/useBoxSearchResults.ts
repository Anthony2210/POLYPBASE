import { type KeyboardEvent, useEffect, useState } from 'react';

import type { BoxItem } from '../types';
import type { BoxCollectionStatus } from '../utils/boxCollection';
import {
  type BoxSearchSnapshot,
  hasBoxSearchSuggestionsQuery,
  isExactBoxMatch,
} from '../utils/boxLookup';

export function useBoxSearchResults({
  search,
  matches,
  status,
  pageSize,
  resultIdPrefix,
  onSelect,
}: {
  search: BoxSearchSnapshot;
  matches: BoxItem[];
  status: BoxCollectionStatus;
  pageSize: number;
  resultIdPrefix: string;
  onSelect: (id: number) => void;
}) {
  const key = `${search.query}\0${search.filter}`;
  const hasSuggestions = hasBoxSearchSuggestionsQuery(search.query);
  const [cursor, setCursor] = useState({
    key,
    pages: 1,
    id: null as number | null,
  });
  const pages = cursor.key === key ? cursor.pages : 1;
  const visible =
    hasSuggestions && status !== 'error'
      ? matches.slice(0, pages * pageSize)
      : [];
  const needsMore = status === 'idle' || status === 'loading';
  const defaultId = !needsMore ? (visible[0]?.id ?? null) : null;
  const selection = cursor.key === key ? (cursor.id ?? defaultId) : defaultId;
  // Pin the identity, not its index: later pages can outrank this result.
  if (cursor.key !== key || cursor.id !== selection)
    setCursor({ key, pages, id: selection });
  const index = visible.findIndex((box) => box.id === selection);
  const selectedId = index === -1 ? null : selection;
  const [pendingEnter, setPendingEnter] = useState<string | null>(null);
  const needle = search.query.trim().toLocaleLowerCase();
  const knownCurrentCode =
    needsMore && needle
      ? matches.find(
          (box) => box.global_code.trim().toLocaleLowerCase() === needle,
        )
      : undefined;

  function submit() {
    if (!needle || status === 'error') return;
    // A selected row can fall outside the cap; do not silently substitute one.
    if (selection != null && selectedId == null) return;
    if (needsMore) {
      const id = selectedId ?? knownCurrentCode?.id;
      if (id != null) onSelect(id);
      else setPendingEnter(key);
      return;
    }
    const id =
      selectedId ?? matches.find((box) => isExactBoxMatch(box, needle))?.id;
    if (id != null) onSelect(id);
  }

  useEffect(() => {
    if (!pendingEnter) return;
    if (pendingEnter !== key || status === 'error') {
      setPendingEnter(null);
      return;
    }
    if (needsMore && !knownCurrentCode) return;
    setPendingEnter(null);
    // Enter without an explicit partial selection can only resolve an exact code.
    const exact =
      knownCurrentCode ?? matches.find((box) => isExactBoxMatch(box, needle));
    if (exact) onSelect(exact.id);
  }, [
    key,
    knownCurrentCode,
    matches,
    needle,
    needsMore,
    onSelect,
    pendingEnter,
    status,
  ]);

  function highlight(nextIndex: number) {
    const box = visible[nextIndex];
    setPendingEnter(null);
    setCursor({ key, pages, id: box.id });
    document
      .getElementById(`${resultIdPrefix}-${box.id}`)
      ?.scrollIntoView?.({ block: 'nearest', inline: 'nearest' });
  }

  function onKeyDown(event: KeyboardEvent<HTMLInputElement>) {
    if (!visible.length) return;
    if (event.key === 'ArrowDown') {
      event.preventDefault();
      highlight((index + 1) % visible.length);
    } else if (event.key === 'ArrowUp') {
      event.preventDefault();
      highlight(index <= 0 ? visible.length - 1 : index - 1);
    }
  }

  return {
    visible,
    selectedId,
    onKeyDown,
    submit,
    showResults:
      hasSuggestions &&
      status !== 'error' &&
      (!needsMore || visible.length > 0),
    showError: hasSuggestions && status === 'error',
    showProgress: hasSuggestions && needsMore && visible.length === 0,
    loadMore:
      !needsMore && matches.length > visible.length
        ? () =>
            setCursor({ key, pages: pages + 1, id: matches[visible.length].id })
        : undefined,
  };
}
