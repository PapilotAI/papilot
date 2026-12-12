export { BrowserManager, type BrowserManagerOptions } from './manager.js';
export { BrowserDownloadStore, BrowserSessionStore, type SavedBrowserPage, type SavedProjectLayout } from './store.js';
export { attachDownloadHandler, reserveDownloadPath, type ReservedDownload } from './downloads.js';
export { browserOriginOf, isAllowedBrowserUrl, isRestorableBrowserUrl, normalizeBrowserAddress } from './url.js';
export { chromeVersionFromUserAgent, rewriteBrowserHeaders, stripElectronUserAgent } from './user-agent.js';
export {
  asBrowserBounds,
  asBrowserFavicon,
  BROWSER_DEFAULT_HEIGHT,
  BROWSER_DEFAULT_WIDTH,
  BROWSER_DOWNLOADS_MAX,
  BROWSER_FAVICON_MAX,
  BROWSER_PARTITION,
  BROWSER_TITLE_MAX,
  BROWSER_URL_MAX,
  isBrowserZoomFactor,
  isValidBrowserKey,
  scaleBrowserBounds,
  type BrowserBounds,
  type BrowserDownloadRecord,
  type BrowserDownloadStatus,
  type BrowserLoadState,
  type BrowserPanelLayout,
  type BrowserTabAction,
  type BrowserTabState,
  type CreateTabOptions,
  type ProjectBrowserSnapshot,
} from './types.js';
