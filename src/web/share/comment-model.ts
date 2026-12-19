import {
  SHARE_LIMITS,
  type ShareCommentKind,
  type ShareRect,
} from '../../share-contract.ts';
import type { Annotation, MarkKind } from '../../shared.ts';
import type { ViewerComment } from './storage.ts';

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

export function normalizeDisplayName(raw: string): string {
  return raw
    .replace(/[\u0000-\u001f\u007f]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, SHARE_LIMITS.displayNameChars);
}

export function normalizeQuote(raw: string): string {
  return raw.trim().slice(0, SHARE_LIMITS.quoteChars);
}

export function normalizeBody(raw: string): string {
  return raw.trim().slice(0, SHARE_LIMITS.bodyChars);
}

export function toShareKind(kind?: MarkKind): ShareCommentKind {
  if (kind === 'delete' || kind === 'point') return kind;
  return null;
}

export function commentToAnnotation(comment: ViewerComment): Annotation {
  return {
    id: comment.clientId,
    projectId: '',
    document: '',
    key: comment.snapshotId,
    page: comment.page,
    rect: comment.rect,
    rects: comment.rects,
    quote: comment.quote,
    comment: comment.body,
    source: null,
    ...(comment.kind ? { kind: comment.kind } : {}),
    createdAt: Date.parse(comment.createdAt) || Date.now(),
  };
}

export function newClientId(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID();
  }
  const bytes = new Uint8Array(16);
  crypto.getRandomValues(bytes);
  bytes[6] = (bytes[6] & 0x0f) | 0x40;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = Array.from(bytes, b => b.toString(16).padStart(2, '0')).join('');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}
