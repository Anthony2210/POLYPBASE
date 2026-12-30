export type ReadableUserIdentity = {
  first_name: string;
  last_name: string;
  email: string;
};

export function formatFirstName(value: string): string {
  return value
    .trim()
    .replace(/\s+/g, ' ')
    .toLocaleLowerCase('fr-FR')
    .replace(
      /(^|[\s'’-])(\p{L})/gu,
      (_match, separator: string, letter: string) =>
        `${separator}${letter.toLocaleUpperCase('fr-FR')}`,
    );
}

export function formatLastName(value: string): string {
  return value.trim().replace(/\s+/g, ' ').toLocaleUpperCase('fr-FR');
}

/** Only structured identity fields are displayable; legacy usernames are not. */
export function formatReadableUserIdentity(
  identity: ReadableUserIdentity | null | undefined,
): string {
  if (!identity) return '';
  const firstName = formatFirstName(identity.first_name ?? '');
  const lastName = formatLastName(identity.last_name ?? '');
  return (
    [firstName, lastName].filter(Boolean).join(' ') ||
    (identity.email ?? '').trim()
  );
}

// A letter with its combining marks, so a decomposed accent stays attached.
const FIRST_LETTER = /\p{L}\p{M}*/u;

function firstLetter(value: string): string {
  const letter = value.normalize('NFC').match(FIRST_LETTER)?.[0] ?? '';
  const upper = letter.toLocaleUpperCase('fr-FR');
  // Keep one glyph per name: some letters expand when uppercased (ß -> SS).
  return [...upper].length === [...letter].length ? upper : letter;
}

/**
 * Initials for a user badge: the first letter of the first name and of the
 * last name. Without either, falls back to the first letter of the e-mail
 * local part, the identifier shown in place of a name (legacy usernames are
 * not displayable). Returns an empty string when nothing is usable.
 */
export function getUserInitials(
  identity: ReadableUserIdentity | null | undefined,
): string {
  if (!identity) return '';
  const initials =
    firstLetter(identity.first_name ?? '') +
    firstLetter(identity.last_name ?? '');
  if (initials) return initials;
  const [localPart = ''] = (identity.email ?? '').trim().split('@');
  return firstLetter(localPart);
}

/** Initials derived from a pre-formatted display name (e.g. journal snapshots). */
export function getInitialsFromName(name: string | null | undefined): string {
  const parts = (name ?? '').trim().split(/\s+/).filter(Boolean);
  if (parts.length === 0) return '';
  if (parts.length === 1) return firstLetter(parts[0]);
  return firstLetter(parts[0]) + firstLetter(parts[parts.length - 1]);
}
