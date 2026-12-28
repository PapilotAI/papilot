import {
  SHARE_LIMITS,
  shareDisplayName,
  type ShareCommentKind,
  type ShareGuestComment,
  type ShareMark,
  type ShareRect,
} from '../../share-contract.ts';
import type { Annotation, MarkKind } from '../../shared.ts';
import { t } from '../i18n.ts';

const clampUnit = (value: number): number => {
  if (!Number.isFinite(value)) return 0;
  return Math.min(1, Math.max(0, value));
};

export function normalizeRect(rect: ShareRect): ShareRect {
  const x0 = clampUnit(rect[0]);
  const y0 = clampUnit(rect[1]);
  const x1 = clampUnit(rect[2]);
  const y1 = clampUnit(rect[3]);
  return [Math.min(x0, x1), Math.min(y0, y1), Math.max(x0, x1), Math.max(y0, y1)];
}

export function normalizeRects(rects: ShareRect[]): ShareRect[] {
  return rects.slice(0, SHARE_LIMITS.rectsPerComment).map(normalizeRect);
}

// The service counts characters by code point and rejects NUL and unpaired surrogates.
const wellFormed = (raw: string): string => raw.replace(/[\u0000\uD800-\uDFFF]/gu, '');
const codePoints = (raw: string): string[] => Array.from(raw);

export function characterCount(raw: string): number {
  return codePoints(raw).length;
}

/** The name as the service will store it, so an empty result is refused before sending. */
export function normalizeDisplayName(raw: string): string {
  return shareDisplayName(wellFormed(raw), SHARE_LIMITS.displayNameChars);
}

/** Quotes are generated from the PDF, so they are shortened rather than refused. */
export function normalizeQuote(raw: string): string {
  return codePoints(wellFormed(raw).trim()).slice(0, SHARE_LIMITS.quoteChars).join('');
}

/** The reviewer's text is never shortened; callers check bodyTooLong first. */
export function normalizeBody(raw: string): string {
  return wellFormed(raw).trim();
}

export function bodyTooLong(raw: string): boolean {
  return characterCount(normalizeBody(raw)) > SHARE_LIMITS.bodyChars;
}

export function bodyLengthMessage(): string {
  return t('Shorten this comment to {max} characters or fewer.', { max: SHARE_LIMITS.bodyChars.toLocaleString() });
}

export function toShareKind(kind?: MarkKind): ShareCommentKind {
  if (kind === 'delete' || kind === 'point') return kind;
  return null;
}

/** The mark and text of a comment, as a save sends them. */
export function markOf(comment: ShareMark): ShareMark {
  return { kind: comment.kind, page: comment.page, rect: comment.rect, rects: comment.rects, quote: comment.quote, body: comment.body };
}

/** Where a mark is on the PDF, whatever its text: two saves from one composer name the same place. */
export function markPlace(mark: ShareMark): string {
  return JSON.stringify([mark.kind, mark.page, mark.rect, mark.rects]);
}

export function commentToAnnotation(comment: ShareGuestComment): Annotation {
  return {
    id: comment.clientId,
    projectId: '',
    document: '',
    key: '',
    page: comment.page,
    rect: comment.rect,
    rects: comment.rects,
    quote: comment.quote,
    comment: comment.body,
    source: null,
    ...(comment.kind ? { kind: comment.kind } : {}),
    createdAt: Date.parse(comment.createdAt) || 0,
  };
}

/**
 * The list with a saved comment in it, once: in the place of `replaced` (by default the comment itself) when that is
 * there, at the end (the newest) otherwise.
 */
export function withComment(comments: ShareGuestComment[], saved: ShareGuestComment, replaced = saved.clientId): ShareGuestComment[] {
  const others = comments.filter(comment => comment.clientId === replaced || comment.clientId !== saved.clientId);
  return others.some(comment => comment.clientId === replaced)
    ? others.map(comment => (comment.clientId === replaced ? saved : comment))
    : [...others, saved];
}

/**
 * The clientId a deleted comment is written again under, since the service never takes a deleted one again: by an edit
 * saved after another tab deleted it, or by undoing the deletion. It follows from the deleted one, so trying again after
 * an answer was lost names the comment that did land. The two differ, so neither overwrites the other's text.
 */
export async function nextClientId(clientId: string, by: 'edit' | 'undo'): Promise<string> {
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(`${by}:${clientId}`))).slice(0, 16);
  // Marked as a UUID of version 8, whose other bits are the application's.
  digest[6] = (digest[6] & 0x0f) | 0x80;
  digest[8] = (digest[8] & 0x3f) | 0x80;
  return Array.from(digest, byte => byte.toString(16).padStart(2, '0')).join('').replace(/^(.{8})(.{4})(.{4})(.{4})/, '$1-$2-$3-$4-');
}

/**
 * A loaded comment list, shown in place of the one on screen. Two kinds of comment stay as they are on screen:
 * - `touched`: a save was in flight for it at some time during the load, so the list may predate that save's
 *   answer. What this tab has (present, changed or gone) is at least as new.
 * - `held`: the reviewer has an editor open on it, or text for it that is not saved, and the server no longer lists it
 *   (another tab deleted it). It stays so that text is not lost; saving it adds it as a new comment.
 * Every other comment is the server's.
 */
export function mergeLoaded(
  loaded: ShareGuestComment[],
  shown: ShareGuestComment[],
  touched: ReadonlySet<string>,
  held: ReadonlySet<string>,
): ShareGuestComment[] {
  const onScreen = new Map(shown.map(comment => [comment.clientId, comment]));
  const listed = new Set(loaded.map(comment => comment.clientId));
  const merged = loaded.flatMap(comment => (touched.has(comment.clientId) ? onScreen.get(comment.clientId) ?? [] : comment));
  const unlisted = shown.filter(comment => !listed.has(comment.clientId) && (touched.has(comment.clientId) || held.has(comment.clientId)));
  // Oldest first, like the server's list; the sort is stable, so the server's order stands among equal times.
  return unlisted.length === 0 ? merged : [...merged, ...unlisted].sort((a, b) => Date.parse(a.createdAt) - Date.parse(b.createdAt));
}
