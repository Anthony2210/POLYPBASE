import type { BoxItem } from '../types';

export type BoxSearchFilter = 'active' | 'inactive' | 'all';
export type BoxSearchSnapshot = { query: string; filter: BoxSearchFilter };
export const DEFAULT_BOX_SEARCH_FILTER: BoxSearchFilter = 'active';

/** Typed-search page size, shared by Lab Tracking and the QR reader search. */
export function getBoxSearchPageSize(isPhoneLayout: boolean) {
  return isPhoneLayout ? 5 : 15;
}
export const MIN_BOX_SEARCH_QUERY_LENGTH = 2;

export function hasBoxSearchSuggestionsQuery(query: string): boolean {
  return query.trim().length >= MIN_BOX_SEARCH_QUERY_LENGTH;
}

function getStatusRank(status: string): number {
  switch (status) {
    case 'active':
      return 0;
    case 'pending_review':
      return 1;
    case 'inactive':
      return 2;
    case 'transferred':
      return 3;
    default:
      return 4;
  }
}

type BoxMatch = {
  rank: number;
  matchedFormerCode: string | null;
};

type RankedBox = {
  box: BoxItem;
  index: number;
  rank: number;
};

function normalize(value: string): string {
  return value.trim().toLocaleLowerCase();
}

function getFormerCodes(box: BoxItem): string[] {
  const seen = new Set<string>();
  const current = box.global_code.trim();
  if (current) seen.add(current);
  const codes: string[] = [];
  const candidates = [
    ...(box.former_codes ?? []),
    ...(box.previous_global_code ? [box.previous_global_code] : []),
  ];
  for (const candidate of candidates) {
    const trimmed = candidate.trim();
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    codes.push(trimmed);
  }
  return codes;
}

function evaluateBoxMatch(box: BoxItem, query: string): BoxMatch | null {
  const globalCode = normalize(box.global_code);
  const localCode = normalize(box.local_code);
  const boxNumber = normalize(box.box_number);
  const species = normalize(box.species.scientific_name);
  const strain = normalize(box.strain.code);
  const zone = normalize(box.thermal_zone?.name ?? '');
  const formerCodes = getFormerCodes(box).map((raw) => ({
    raw,
    normalized: normalize(raw),
  }));

  if (globalCode === query) return { rank: 0, matchedFormerCode: null };
  const exactFormer = formerCodes.find((item) => item.normalized === query);
  if (exactFormer) return { rank: 0, matchedFormerCode: exactFormer.raw };
  if (boxNumber === query) return { rank: 1, matchedFormerCode: null };
  if (localCode === query) return { rank: 2, matchedFormerCode: null };

  if (globalCode.startsWith(query))
    return { rank: 10, matchedFormerCode: null };
  const prefixFormer = formerCodes.find((item) =>
    item.normalized.startsWith(query),
  );
  if (prefixFormer) return { rank: 10, matchedFormerCode: prefixFormer.raw };

  const otherFields = [boxNumber, localCode, strain, species, zone];
  const prefixIndex = otherFields.findIndex((field) => field.startsWith(query));
  if (prefixIndex >= 0)
    return { rank: 11 + prefixIndex, matchedFormerCode: null };

  if (globalCode.includes(query)) return { rank: 20, matchedFormerCode: null };
  const substringFormer = formerCodes.find((item) =>
    item.normalized.includes(query),
  );
  if (substringFormer)
    return { rank: 20, matchedFormerCode: substringFormer.raw };

  const substringIndex = otherFields.findIndex((field) =>
    field.includes(query),
  );
  return substringIndex >= 0
    ? { rank: 21 + substringIndex, matchedFormerCode: null }
    : null;
}

export function getMatchedFormerCode(
  box: BoxItem,
  query: string,
): string | null {
  const value = normalize(query);
  if (!value) return null;
  return evaluateBoxMatch(box, value)?.matchedFormerCode ?? null;
}

export function isExactBoxMatch(box: BoxItem, query: string): boolean {
  const value = normalize(query);
  if (!value) return false;
  const match = evaluateBoxMatch(box, value);
  return match != null && match.rank <= 2;
}

export function filterBoxes(boxes: BoxItem[], query: string): BoxItem[] {
  const value = normalize(query);
  if (!value) return boxes;

  return boxes
    .map<RankedBox | null>((box, index) => {
      const match = evaluateBoxMatch(box, value);
      return match == null ? null : { box, index, rank: match.rank };
    })
    .filter((match): match is RankedBox => match !== null)
    .sort((left, right) => left.rank - right.rank || left.index - right.index)
    .map(({ box }) => box);
}

/** Apply the status filter to relevance-ranked matches before capping results. */
export function filterBoxSearchResults(
  matches: BoxItem[],
  statusFilter: BoxSearchFilter = DEFAULT_BOX_SEARCH_FILTER,
): BoxItem[] {
  if (statusFilter !== 'all')
    return matches.filter((box) => box.status === statusFilter);
  // Stable sort preserves relevance and its tie order within each status.
  return [...matches].sort(
    (left, right) => getStatusRank(left.status) - getStatusRank(right.status),
  );
}
