import {
  SHARE_LIMITS,
  shareDisplayName,
  type ShareCommentKind,
  type ShareGuestComment,
  type ShareGuestCommentPut,
  type ShareGuestVersion,
  type SharePlace,
  type ShareRect,
} from '../../share-contract.ts';
import type { Annotation, MarkKind } from '../../shared.ts';
import { locale, t } from '../i18n.ts';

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

/** The mark and text of a comment with the version it was made on, as a save sends them. */
export function markOf(comment: ShareGuestCommentPut): ShareGuestCommentPut {
  return { version: comment.version, kind: comment.kind, page: comment.page, rect: comment.rect, rects: comment.rects, quote: comment.quote, body: comment.body };
}

/** Where a mark is in the paper, whatever its text: two saves from one composer name the same place. */
export function markPlace(mark: ShareGuestCommentPut): string {
  return JSON.stringify([mark.version, mark.kind, mark.page, mark.rect, mark.rects]);
}

/** The version a link opens on: the newest one. null until the author's first upload has finished. */
export function latestVersion(versions: readonly ShareGuestVersion[]): number | null {
  return versions.at(-1)?.version ?? null;
}

/** One entry of the version menu. */
export interface VersionOption { version: number; createdAt: string; latest: boolean }

/** What the version menu offers: every version, newest first. With one entry there is nothing to choose, and the page shows no menu. */
export function versionOptions(versions: readonly ShareGuestVersion[]): VersionOption[] {
  const latest = latestVersion(versions);
  return versions.map(version => ({ version: version.version, createdAt: version.createdAt, latest: version.version === latest })).reverse();
}

/** A time as the page says it: the day, and the time of day too with `withTime`. A time that cannot be read says nothing. */
export function formatWhen(iso: string, withTime = false): string {
  const time = Date.parse(iso);
  if (!Number.isFinite(time)) return '';
  return new Intl.DateTimeFormat(locale(), withTime ? { dateStyle: 'medium', timeStyle: 'short' } : { dateStyle: 'medium' }).format(time);
}

/** Where a comment shows on one version. `from` is the version it was made on when that is another one: the place is then where the author's Papilot found its passage. */
export interface CommentPlace extends SharePlace { from: number | null }

/** Where a comment shows on `version`: at its mark when it was made there, at its placement when it has one for that version, and nowhere (null) otherwise. */
export function placeOn(comment: ShareGuestComment, version: number): CommentPlace | null {
  if (comment.version === version) return { page: comment.page, rect: comment.rect, rects: comment.rects, from: null };
  const placement = comment.placements.find(item => item.version === version);
  return placement ? { page: placement.page, rect: placement.rect, rects: placement.rects, from: comment.version } : null;
}

/** A comment as the panel lists it on one version. `place` is null for a comment that is on other versions only. */
export interface ListedComment { comment: ShareGuestComment; number: number; place: CommentPlace | null }

/**
 * The reviewer's comments as one version shows them: `here` have a place on it and are marked on its pages,
 * `elsewhere` are on other versions only. Each group keeps the list's order (oldest first). The numbers run through
 * both, so the marks on the pages count from 1 and a new comment takes the number after them.
 */
export function commentsOn(comments: readonly ShareGuestComment[], version: number): { here: ListedComment[]; elsewhere: ListedComment[] } {
  const listed = comments.map(comment => ({ comment, place: placeOn(comment, version) }));
  const here = listed.filter(item => item.place !== null).map((item, index) => ({ ...item, number: index + 1 }));
  const elsewhere = listed.filter(item => item.place === null).map((item, index) => ({ ...item, number: here.length + index + 1 }));
  return { here, elsewhere };
}

/** How a comment stands with the author: 'new' was never sent, 'edited' was sent with another text, 'sent' is what the author has. */
export function sendState(comment: Pick<ShareGuestComment, 'pending' | 'sentAt'>): 'new' | 'edited' | 'sent' {
  if (!comment.pending) return 'sent';
  return comment.sentAt === null ? 'new' : 'edited';
}

/** What a send would deliver: the comments the author does not have as they are now, and the deletions it has not received. */
export function unsentCount(comments: readonly ShareGuestComment[], unsentDeletions: number): number {
  return comments.filter(comment => comment.pending).length + unsentDeletions;
}

/** The comments as a send that succeeded leaves them: the author has each one as it is, since `sentAt`. */
export function afterSend(comments: readonly ShareGuestComment[], sentAt: string | null): ShareGuestComment[] {
  return comments.map(comment => (comment.pending ? { ...comment, pending: false, sentAt: sentAt ?? comment.sentAt } : comment));
}

/**
 * The comments the author does not have, as text to copy once the link has ended and they can no longer be sent:
 * where each one is, the passage it quotes and what it says. `versioned` names the version too, for a paper with several.
 */
export function unsentText(comments: readonly ShareGuestComment[], versioned: boolean): string {
  return comments.filter(comment => comment.pending).map(comment => {
    const page = t('Page {n}', { n: comment.page + 1 });
    const where = versioned ? `${t('Version {n}', { n: comment.version })} · ${page}` : page;
    const quote = comment.quote ? comment.quote.split('\n').map(line => `> ${line}`).join('\n') : '';
    const body = comment.kind !== 'delete' ? comment.body : comment.body ? t('Replace with: {text}', { text: comment.body }) : t('Delete this text');
    return [where, quote, body].filter(part => part).join('\n');
  }).join('\n\n');
}

/** A comment as the PDF marks it: at `place`, where it shows on the version on screen, or at its own mark. */
export function commentToAnnotation(comment: ShareGuestComment, place: SharePlace = comment): Annotation {
  return {
    id: comment.clientId,
    projectId: '',
    document: '',
    key: '',
    page: place.page,
    rect: place.rect,
    rects: place.rects,
    quote: comment.quote,
    comment: comment.body,
    source: null,
    ...(comment.kind ? { kind: comment.kind } : {}),
    createdAt: Date.parse(comment.createdAt) || 0,
  };
}

/**
 * The list with a saved comment in it, once: in the place of `replaced` (by default the comment itself) when that is
 * there, and otherwise where the service lists it, in the order the comments were made. That is the end for a new
 * comment, and the place it had for one whose deletion was taken back.
 */
export function withComment(comments: ShareGuestComment[], saved: ShareGuestComment, replaced = saved.clientId): ShareGuestComment[] {
  const others = comments.filter(comment => comment.clientId === replaced || comment.clientId !== saved.clientId);
  if (others.some(comment => comment.clientId === replaced)) return others.map(comment => (comment.clientId === replaced ? saved : comment));
  const made = Date.parse(saved.createdAt);
  const later = others.findIndex(comment => Date.parse(comment.createdAt) > made);
  return later < 0 ? [...others, saved] : [...others.slice(0, later), saved, ...others.slice(later)];
}

/**
 * The clientId a comment is written again under when the service keeps it deleted: by an edit saved after another tab
 * deleted it, or by undoing the deletion. It follows from the deleted one, so trying again after an answer was lost
 * names the comment that did land. The two differ, so neither overwrites the other's text.
 */
export async function nextClientId(clientId: string, by: 'edit' | 'undo'): Promise<string> {
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(`${by}:${clientId}`))).slice(0, 16);
  // Marked as a UUID of version 8, whose other bits are the application's.
  digest[6] = (digest[6] & 0x0f) | 0x80;
  digest[8] = (digest[8] & 0x3f) | 0x80;
  return Array.from(digest, byte => byte.toString(16).padStart(2, '0')).join('').replace(/^(.{8})(.{4})(.{4})(.{4})/, '$1-$2-$3-$4-');
}

/**
 * The clientId Undo saves a deleted comment under. A comment the author has is saved as itself: while its deletion is
 * not sent, the service takes the deletion back, and the comment returns with its mark, its placements and nothing
 * for a send to deliver. A comment the author never had is gone for good, so it is written again as a new one, and
 * no request is spent on the old one.
 */
export async function undoClientId(comment: { clientId: string; sentAt?: string | null }): Promise<string> {
  return comment.sentAt != null ? comment.clientId : nextClientId(comment.clientId, 'undo');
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
