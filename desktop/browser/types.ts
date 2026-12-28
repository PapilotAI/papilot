export const BROWSER_PARTITION = 'persist:papilot-browser';

export const BROWSER_URL_MAX = 4096;
export const BROWSER_TITLE_MAX = 512;
export const BROWSER_FAVICON_MAX = 128 * 1024;
export const BROWSER_DOWNLOADS_MAX = 100;
export const BROWSER_DEFAULT_WIDTH = 1280;
export const BROWSER_DEFAULT_HEIGHT = 720;

export const BROWSER_ZOOM_MIN = 0.5;
export const BROWSER_ZOOM_MAX = 3.0;
export const BROWSER_ZOOM_DEFAULT = 1;
export const BROWSER_ZOOM_STEPS = [0.5, 0.67, 0.75, 0.8, 0.9, 1, 1.1, 1.25, 1.5, 1.75, 2, 2.5, 3] as const;

export type BrowserZoomDirection = 'in' | 'out' | 'reset';

export interface BrowserFindOptions {
  forward?: boolean;
  findNext?: boolean;
  matchCase?: boolean;
}

export function findBrowserText(
  contents: { findInPage(text: string, options: BrowserFindOptions): number },
  text: string,
  options: BrowserFindOptions,
): number {
  return contents.findInPage(text, {
    forward: options.forward ?? true,
    findNext: options.findNext ?? false,
    matchCase: options.matchCase ?? false,
  });
}

export interface BrowserFindState {
  requestId: number;
  activeMatchOrdinal: number;
  matches: number;
  finalUpdate: boolean;
}

export interface BrowserFindResult extends BrowserFindState {
  projectId: string;
  tabId: string;
}

export type BrowserShortcutEvent =
  | { projectId: string; tabId: string; action: 'find' }
  | { projectId: string; tabId: string; action: 'zoom'; direction: BrowserZoomDirection; zoomFactor: number };

export interface BrowserBounds {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface BrowserTabState {
  tabId: string;
  projectId: string;
  url: string;
  title: string;
  favicon?: string;
  loading: boolean;
  documentGeneration?: number;
  canGoBack: boolean;
  canGoForward: boolean;
  error?: string;
  zoomFactor: number;
  visible: boolean;
}

export interface ProjectBrowserSnapshot {
  projectId: string;
  tabs: BrowserTabState[];
  activeTabId: string | null;
}

export type BrowserDownloadStatus = 'progressing' | 'completed' | 'cancelled' | 'interrupted';

export interface BrowserDownloadRecord {
  id: string;
  projectId: string | null;
  tabId: string | null;
  url: string;
  filename: string;
  mimeType: string;
  savePath: string | null;
  status: BrowserDownloadStatus;
  receivedBytes: number;
  totalBytes: number;
  startedAt: number;
  finishedAt?: number;
}

export interface BrowserPanelLayout {
  projectId: string | null;
  tabId: string | null;
  visible: boolean;
  occluded?: boolean;
  bounds: BrowserBounds;
}

export type BrowserTabAction = 'back' | 'forward' | 'reload' | 'stop';
export type BrowserLoadState = 'committed' | 'dom_ready' | 'complete';

export interface CreateTabOptions {
  url?: string;
  background?: boolean;
}

const RESERVED_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

export function isValidBrowserKey(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= 160 && !RESERVED_KEYS.has(value) && !/[\u0000-\u001f\u007f]/.test(value);
}

export function isBrowserZoomFactor(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0.25 && value <= 5;
}

export function clampBrowserZoom(factor: number): number {
  if (!Number.isFinite(factor)) return BROWSER_ZOOM_DEFAULT;
  const clamped = Math.min(BROWSER_ZOOM_MAX, Math.max(BROWSER_ZOOM_MIN, factor));
  return Math.round(clamped * 100) / 100;
}

export function stepBrowserZoom(current: number, direction: BrowserZoomDirection): number {
  if (direction === 'reset') return BROWSER_ZOOM_DEFAULT;
  const value = clampBrowserZoom(current);
  if (direction === 'in') {
    return BROWSER_ZOOM_STEPS.find(step => step > value + 0.005) ?? BROWSER_ZOOM_MAX;
  }
  for (let i = BROWSER_ZOOM_STEPS.length - 1; i >= 0; i -= 1) {
    if (BROWSER_ZOOM_STEPS[i]! < value - 0.005) return BROWSER_ZOOM_STEPS[i]!;
  }
  return BROWSER_ZOOM_MIN;
}

export interface ZoomableWebContents {
  setZoomMode?(mode: 'default' | 'isolated' | 'manual' | 'disabled'): void;
  getZoomMode?(): 'default' | 'isolated' | 'manual' | 'disabled';
  setZoomFactor(factor: number): void;
  getZoomFactor(): number;
}

/**
 * Enforces per-WebContents isolated zoom mode before setting the zoom factor so
 * zooming one tab never leaks to same-origin tabs or drifts across navigations.
 */
export function applyIsolatedTabZoom(contents: ZoomableWebContents, zoomFactor: number): number {
  const target = clampBrowserZoom(zoomFactor);
  if (contents.setZoomMode && contents.getZoomMode?.() !== 'isolated') {
    contents.setZoomMode('isolated');
  }
  contents.setZoomFactor(target);
  return target;
}

/**
 * Merges a Chromium `found-in-page` event into the active find state.
 * Chromium reports `-1` for unchanged fields (`activeMatchOrdinal` / `matches`)
 * and may deliver updates from superseded `requestId`s.
 */
export function mergeBrowserFindResult(
  previous: BrowserFindState | null,
  incoming: { requestId: number; activeMatchOrdinal: number; matches: number; finalUpdate: boolean },
  expectedRequestId?: number | null,
): BrowserFindState | null {
  if (typeof expectedRequestId === 'number' && expectedRequestId > 0 && incoming.requestId !== expectedRequestId) {
    return previous;
  }
  const matches = incoming.matches >= 0 ? incoming.matches : (previous?.matches ?? 0);
  let activeMatchOrdinal = incoming.activeMatchOrdinal >= 0 ? incoming.activeMatchOrdinal : (previous?.activeMatchOrdinal ?? 0);
  if (matches === 0) activeMatchOrdinal = 0;
  return {
    requestId: incoming.requestId,
    activeMatchOrdinal,
    matches,
    finalUpdate: Boolean(incoming.finalUpdate),
  };
}

export function asBrowserFavicon(value: unknown): string | undefined {
  if (typeof value !== 'string' || value.length === 0 || value.length > BROWSER_FAVICON_MAX) return undefined;
  if (value.startsWith('data:image/')) return value;
  try {
    const protocol = new URL(value).protocol;
    return protocol === 'http:' || protocol === 'https:' ? value : undefined;
  } catch {
    return undefined;
  }
}

export function asBrowserBounds(value: unknown): BrowserBounds | null {
  if (!value || typeof value !== 'object') return null;
  const raw = value as Record<string, unknown>;
  const { x, y, width, height } = raw;
  if (
    typeof x !== 'number' || !Number.isFinite(x) ||
    typeof y !== 'number' || !Number.isFinite(y) ||
    typeof width !== 'number' || !Number.isFinite(width) || width < 0 ||
    typeof height !== 'number' || !Number.isFinite(height) || height < 0
  ) {
    return null;
  }
  return { x: Math.round(x), y: Math.round(y), width: Math.round(width), height: Math.round(height) };
}

/** Scales renderer CSS bounds by the host window's interface zoom factor. */
export function scaleBrowserBounds(bounds: BrowserBounds, zoomFactor: number): BrowserBounds {
  const zoom = Number.isFinite(zoomFactor) && zoomFactor > 0 ? zoomFactor : 1;
  if (Math.abs(zoom - 1) < 0.001) return { ...bounds };
  const left = Math.floor(bounds.x * zoom);
  const top = Math.floor(bounds.y * zoom);
  return {
    x: left,
    y: top,
    width: Math.max(0, Math.ceil((bounds.x + bounds.width) * zoom) - left),
    height: Math.max(0, Math.ceil((bounds.y + bounds.height) * zoom) - top),
  };
}
