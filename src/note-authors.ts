import type { Annotation, Author } from './shared.ts';

// Who wrote a note, for avatars and the notes list's author filter. The local
// owner's notes carry no author (or kind 'owner') and keep their plain look;
// every other author is shown by initials on a color that follows their id.

export const OWNER_AUTHOR_KEY = 'owner';

type AuthoredNote = Pick<Annotation, 'author' | 'aiReview'>;

/** The author to show beside a note, or null for the owner's own notes and AI suggestions. */
export function noteReviewer(note: AuthoredNote): Author | null {
  return !note.aiReview && note.author && note.author.kind !== 'owner' ? note.author : null;
}

/** A stable key per person. PDF imports all share the id 'pdf-import', so their name tells them apart. */
export function authorKey(author: Author): string {
  return author.kind === 'pdf-import' || author.id === 'pdf-import' ? `pdf-import:${author.name.trim().toLowerCase()}` : `author:${author.id}`;
}

export function noteAuthorKey(note: AuthoredNote): string {
  const author = noteReviewer(note);
  return author ? authorKey(author) : OWNER_AUTHOR_KEY;
}

export interface NoteAuthorFacet { key: string; author: Author | null; count: number }

/** The distinct authors of a paper's notes (AI suggestions aside): the owner first, then reviewers in order of their first note. */
export function noteAuthors(notes: AuthoredNote[]): NoteAuthorFacet[] {
  const facets = new Map<string, NoteAuthorFacet>();
  for (const note of notes) {
    if (note.aiReview) continue;
    const author = noteReviewer(note), key = author ? authorKey(author) : OWNER_AUTHOR_KEY;
    const facet = facets.get(key);
    if (facet) facet.count++;
    else facets.set(key, { key, author, count: 1 });
  }
  return [...facets.values()].sort((a, b) => Number(Boolean(a.author)) - Number(Boolean(b.author)));
}

const CJK = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u;

/** One or two letters for a small round avatar: the first letters of two words, or one CJK character. */
export function authorInitials(name: string): string {
  const clean = name.trim();
  if (!clean) return '?';
  const first = [...clean][0]!;
  if (CJK.test(first)) return first;
  const words = clean.split(/[\s@._-]+/).filter(Boolean);
  const letters = words.length >= 2 ? [...words[0]!][0]! + [...words[words.length - 1]!][0]! : first;
  return letters.toLocaleUpperCase();
}

/** A hue (0–359) that stays the same for an author everywhere. */
export function authorHue(author: Author): number {
  let hash = 0x811c9dc5;
  for (const char of authorKey(author)) hash = Math.imul(hash ^ char.codePointAt(0)!, 0x01000193) >>> 0;
  return hash % 360;
}

/** Dark or white text on an explicit #rrggbb avatar color, at the WCAG luminance crossover. */
export function contrastOn(hex: string): '#18181b' | '#ffffff' {
  const channel = (offset: number) => {
    const value = Number.parseInt(hex.slice(offset, offset + 2), 16) / 255;
    return value <= 0.03928 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4;
  };
  return 0.2126 * channel(1) + 0.7152 * channel(3) + 0.0722 * channel(5) > 0.179 ? '#18181b' : '#ffffff';
}
