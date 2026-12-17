import './browser-panel.css';
import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState, type FormEvent, type KeyboardEvent as ReactKeyboardEvent } from 'react';
import { Icon } from './icons.tsx';
import { t } from './i18n.ts';
import type { BrowserDownloadRecord, BrowserTabAction, BrowserTabState } from '../../desktop/browser/types.ts';
import type { BrowserActivityKey, BrowserControlTabState, BrowserPendingDialog } from '../../desktop/browser/protocol.ts';

const ACADEMIC_SHORTCUTS = [
  { name: 'Google Scholar', host: 'scholar.google.com', url: 'https://scholar.google.com/' },
  { name: 'arXiv', host: 'arxiv.org', url: 'https://arxiv.org/' },
  { name: 'OpenReview', host: 'openreview.net', url: 'https://openreview.net/' },
  { name: 'Semantic Scholar', host: 'semanticscholar.org', url: 'https://www.semanticscholar.org/' },
  { name: 'IEEE Xplore', host: 'ieeexplore.ieee.org', url: 'https://ieeexplore.ieee.org/' },
  { name: 'ACM Digital Library', host: 'dl.acm.org', url: 'https://dl.acm.org/' },
];

function isDocumentOccluded(viewport: HTMLElement | null): boolean {
  if (!viewport || !viewport.isConnected || viewport.ownerDocument !== document) return true;
  if (viewport.closest('[hidden], [inert]')) return true;
  if (document.body.classList.contains('resizing')) return true;
  if (document.querySelector('dialog[open], .dock-preview')) return true;
  try {
    if (document.querySelector('[popover]:popover-open')) return true;
  } catch { /* older engine without :popover-open */ }
  return false;
}

export function browserTabLabel(tab: BrowserTabState): string {
  if (tab.title) return tab.title;
  if (tab.url) {
    try { return new URL(tab.url).hostname; } catch { return tab.url; }
  }
  return t('New tab');
}

export type BrowserPdfImportState =
  | { status: 'idle' }
  | { status: 'importing' }
  | { status: 'added' }
  | { status: 'unmatched' }
  | { status: 'error'; message: string };

function activityLabel(activity: BrowserActivityKey | undefined): string {
  switch (activity) {
    case 'navigating': return t('Navigating…');
    case 'loading': return t('Loading page…');
    case 'reading': return t('Reading page…');
    case 'waiting': return t('Waiting for page…');
    case 'clicking': return t('Clicking…');
    case 'typing': return t('Typing…');
    case 'updating_form': return t('Updating form…');
    case 'pressing_keys': return t('Pressing keys…');
    case 'scrolling': return t('Scrolling…');
    case 'handling_dialog': return t('Handling dialog…');
    case 'browsing': return t('Browsing…');
    default: return '';
  }
}

function cleanIpcError(error: unknown): string {
  const raw = error instanceof Error ? error.message : String(error);
  return raw.replace(/^Error invoking remote method '[^']+':\s*(?:Error:\s*)?/i, '').trim() || raw;
}

export function BrowserTabView({
  projectId,
  tab,
  visible,
  onNewTab,
  control,
  dialogs = [],
  recentPdf,
  pdfImportState,
  onTakeOver,
  onRespondDialog,
  onImportPdf,
  onShowDownload,
  onDismissDownload,
  onOpenLibrary,
}: {
  projectId: string;
  tab: BrowserTabState;
  visible: boolean;
  onNewTab: () => void;
  control?: BrowserControlTabState;
  dialogs?: BrowserPendingDialog[];
  recentPdf?: BrowserDownloadRecord;
  pdfImportState?: BrowserPdfImportState;
  onTakeOver?: () => void;
  onRespondDialog?: (dialogId: string, accept: boolean, text?: string) => void;
  onImportPdf?: (download: BrowserDownloadRecord) => void;
  onShowDownload?: (download: BrowserDownloadRecord) => void;
  onDismissDownload?: (downloadId: string) => void;
  onOpenLibrary?: () => void;
}) {
  const api = window.papilotDesktop?.browser;
  const addressId = useId();
  const promptInputId = useId();
  const [address, setAddress] = useState(tab.url);
  const [editingAddress, setEditingAddress] = useState(false);
  const [navError, setNavError] = useState('');
  const [toolbarIndex, setToolbarIndex] = useState(0);
  const [poppedOut, setPoppedOut] = useState(false);
  const activeDialog = dialogs[0];
  const [promptValue, setPromptValue] = useState(activeDialog?.defaultValue ?? '');

  const viewportRef = useRef<HTMLDivElement>(null);
  const navRefs = useRef<Array<HTMLButtonElement | null>>([]);
  const lastLayoutKey = useRef('');
  const syncRaf = useRef<number | null>(null);

  useEffect(() => {
    if (!editingAddress) setAddress(tab.url);
  }, [tab.tabId, tab.url, editingAddress]);

  useEffect(() => {
    setPromptValue(activeDialog?.defaultValue ?? '');
  }, [activeDialog?.dialogId, activeDialog?.defaultValue]);

  const syncLayout = useCallback(() => {
    if (!api) return;
    const viewport = viewportRef.current;
    const hasPage = Boolean(tab.url);
    const isPopped = Boolean(viewport && viewport.isConnected && viewport.ownerDocument !== document);
    setPoppedOut(current => current === isPopped ? current : isPopped);
    const inMainWindow = Boolean(viewport && viewport.isConnected && viewport.ownerDocument === document);
    const occluded = isDocumentOccluded(viewport);
    const rect = inMainWindow && visible && hasPage && !occluded ? viewport!.getBoundingClientRect() : null;
    const bounds = rect && rect.width > 0 && rect.height > 0
      ? { x: Math.round(rect.left), y: Math.round(rect.top), width: Math.round(rect.width), height: Math.round(rect.height) }
      : { x: 0, y: 0, width: 0, height: 0 };
    const shouldShow = Boolean(visible && hasPage && inMainWindow && !occluded && bounds.width > 0 && bounds.height > 0);
    const key = `${projectId}|${tab.tabId}|${shouldShow}|${occluded}|${bounds.x},${bounds.y},${bounds.width},${bounds.height}`;
    if (key === lastLayoutKey.current) return;
    lastLayoutKey.current = key;
    void api.setLayout({
      projectId,
      tabId: tab.tabId,
      visible: shouldShow,
      occluded,
      bounds,
    });
  }, [api, projectId, tab.tabId, tab.url, visible]);

  useLayoutEffect(() => {
    syncLayout();
    const viewport = viewportRef.current;
    if (!api || !viewport || !visible || !tab.url) return;
    const scheduleSync = () => {
      if (syncRaf.current !== null) return;
      syncRaf.current = requestAnimationFrame(() => {
        syncRaf.current = null;
        syncLayout();
      });
    };
    const resizeObserver = new ResizeObserver(scheduleSync);
    resizeObserver.observe(viewport);
    const mutationObserver = new MutationObserver(scheduleSync);
    mutationObserver.observe(document.documentElement, {
      subtree: true,
      childList: true,
      attributes: true,
      attributeFilter: ['open', 'class', 'hidden', 'inert', 'style'],
    });
    window.addEventListener('resize', scheduleSync);
    document.addEventListener('toggle', scheduleSync, true);
    document.addEventListener('scroll', scheduleSync, true);
    return () => {
      if (syncRaf.current !== null) {
        cancelAnimationFrame(syncRaf.current);
        syncRaf.current = null;
      }
      resizeObserver.disconnect();
      mutationObserver.disconnect();
      window.removeEventListener('resize', scheduleSync);
      document.removeEventListener('toggle', scheduleSync, true);
      document.removeEventListener('scroll', scheduleSync, true);
    };
  }, [api, syncLayout, tab.url, visible]);

  // Park only this tab's view in the hidden background window when unmounted.
  useEffect(() => () => {
    lastLayoutKey.current = '';
    if (!api) return;
    void api.setLayout({
      projectId,
      tabId: tab.tabId,
      visible: false,
      occluded: false,
      bounds: { x: 0, y: 0, width: 0, height: 0 },
    });
  }, [api, projectId, tab.tabId]);

  const navigateTo = async (target: string) => {
    if (!api) return;
    setNavError('');
    setEditingAddress(false);
    try {
      await api.navigate(projectId, tab.tabId, target);
    } catch (error) {
      setNavError(cleanIpcError(error));
    }
  };

  const handleSubmit = (event: FormEvent) => {
    event.preventDefault();
    if (!address.trim()) return;
    void navigateTo(address);
  };

  const handleAction = (action: BrowserTabAction, disabled: boolean) => {
    if (disabled || !api) return;
    setNavError('');
    void api.action(projectId, tab.tabId, action);
  };

  const handleToolbarKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    const items = navRefs.current.filter((el): el is HTMLButtonElement => Boolean(el));
    if (!items.length) return;
    const current = items.indexOf(event.target as HTMLButtonElement);
    if (current < 0) return;
    const next = event.key === 'ArrowRight' ? (current + 1) % items.length
      : event.key === 'ArrowLeft' ? (current - 1 + items.length) % items.length
      : event.key === 'Home' ? 0
      : event.key === 'End' ? items.length - 1
      : -1;
    if (next < 0) return;
    event.preventDefault();
    setToolbarIndex(next);
    items[next]?.focus();
  };

  if (!api) return null;

  const canGoBack = Boolean(tab.canGoBack);
  const canGoForward = Boolean(tab.canGoForward);
  const loading = Boolean(tab.loading);
  const errorText = navError || tab.error || '';
  const importStatus = pdfImportState ?? { status: 'idle' as const };
  const controlDetail = activityLabel(control?.activity);

  return (
    <div className="browser-panel">
      <div className="browser-toolbar" role="toolbar" aria-label={t('Browser navigation')} onKeyDown={handleToolbarKeyDown}>
        <div className="browser-nav-group" role="group" aria-label={t('Page navigation')}>
          <button
            ref={el => { navRefs.current[0] = el; }}
            type="button"
            className="browser-nav-btn"
            aria-label={t('Go back')}
            title={t('Go back')}
            aria-disabled={!canGoBack || undefined}
            tabIndex={toolbarIndex === 0 ? 0 : -1}
            onFocus={() => setToolbarIndex(0)}
            onClick={() => handleAction('back', !canGoBack)}
          >
            <Icon name="arrowLeft" size={15}/>
          </button>
          <button
            ref={el => { navRefs.current[1] = el; }}
            type="button"
            className="browser-nav-btn"
            aria-label={t('Go forward')}
            title={t('Go forward')}
            aria-disabled={!canGoForward || undefined}
            tabIndex={toolbarIndex === 1 ? 0 : -1}
            onFocus={() => setToolbarIndex(1)}
            onClick={() => handleAction('forward', !canGoForward)}
          >
            <Icon name="arrowRight" size={15}/>
          </button>
          <button
            ref={el => { navRefs.current[2] = el; }}
            type="button"
            className="browser-nav-btn"
            aria-label={loading ? t('Stop loading') : t('Reload page')}
            title={loading ? t('Stop loading') : t('Reload page')}
            aria-disabled={!tab.url || undefined}
            tabIndex={toolbarIndex === 2 ? 0 : -1}
            onFocus={() => setToolbarIndex(2)}
            onClick={() => handleAction(loading ? 'stop' : 'reload', !tab.url)}
          >
            <Icon name={loading ? 'stop' : 'refresh'} size={14}/>
          </button>
        </div>

        <form className="browser-address-form" onSubmit={handleSubmit}>
          <label htmlFor={addressId} className="sr-only">{t('Address or search')}</label>
          <input
            id={addressId}
            type="text"
            className="browser-address"
            value={address}
            placeholder={t('Enter URL, DOI, arXiv ID, or search…')}
            spellCheck={false}
            autoComplete="off"
            onFocus={event => {
              setEditingAddress(true);
              event.currentTarget.select();
            }}
            onBlur={() => setEditingAddress(false)}
            onChange={event => setAddress(event.target.value)}
            onKeyDown={event => {
              if (event.key === 'Escape') {
                setAddress(tab.url);
                setEditingAddress(false);
                event.currentTarget.blur();
              }
            }}
          />
        </form>

        <button
          ref={el => { navRefs.current[3] = el; }}
          type="button"
          className="browser-nav-btn"
          aria-label={t('New browser tab')}
          title={t('New browser tab')}
          tabIndex={toolbarIndex === 3 ? 0 : -1}
          onFocus={() => setToolbarIndex(3)}
          onClick={onNewTab}
        >
          <Icon name="plus" size={15}/>
        </button>
      </div>

      {control && (
        <div className="browser-banner browser-banner-control" role="status">
          <span className="browser-control-dot" aria-hidden="true"/>
          <span className="browser-banner-text">
            <strong>{t('Papilot Writer is browsing')}</strong>
            {controlDetail ? <span className="browser-banner-detail">{controlDetail}</span> : null}
          </span>
          {onTakeOver && (
            <button type="button" className="button secondary compact browser-banner-btn" onClick={onTakeOver}>
              {t('Take over')}
            </button>
          )}
        </div>
      )}

      {activeDialog && onRespondDialog && (
        <div className="browser-banner browser-banner-dialog" role="region" aria-label={t('Page dialog')}>
          <div className="browser-dialog-main">
            <span className="browser-dialog-origin">{activeDialog.origin || t('Page dialog')}</span>
            {activeDialog.message && <span className="browser-dialog-message">{activeDialog.message}</span>}
            {activeDialog.kind === 'prompt' && (
              <>
                <label htmlFor={promptInputId} className="sr-only">{t('Prompt response')}</label>
                <input
                  id={promptInputId}
                  type="text"
                  className="browser-dialog-input"
                  value={promptValue}
                  onChange={event => setPromptValue(event.target.value)}
                  onKeyDown={event => {
                    if (event.key === 'Enter') {
                      event.preventDefault();
                      onRespondDialog(activeDialog.dialogId, true, promptValue);
                    } else if (event.key === 'Escape') {
                      event.preventDefault();
                      onRespondDialog(activeDialog.dialogId, false);
                    }
                  }}
                />
              </>
            )}
          </div>
          <div className="browser-banner-actions">
            {activeDialog.kind !== 'alert' && (
              <button
                type="button"
                className="button ghost compact browser-banner-btn"
                onClick={() => onRespondDialog(activeDialog.dialogId, false)}
              >
                {t('Cancel')}
              </button>
            )}
            <button
              type="button"
              className="button primary compact browser-banner-btn"
              onClick={() => onRespondDialog(activeDialog.dialogId, true, activeDialog.kind === 'prompt' ? promptValue : undefined)}
            >
              {t('OK')}
            </button>
          </div>
        </div>
      )}

      {recentPdf && (
        <div className="browser-banner browser-banner-download" role="status">
          <Icon name="pdf" size={14}/>
          <span className="browser-banner-text">
            <span className="browser-download-name" title={recentPdf.filename}>
              {t('Downloaded {name}', { name: recentPdf.filename })}
            </span>
            {importStatus.status === 'added' && <span className="browser-banner-ok">{t('Added to Library')}</span>}
            {importStatus.status === 'unmatched' && <span className="browser-banner-detail">{t('No matching bibliography entry')}</span>}
            {importStatus.status === 'error' && <span className="browser-banner-error-inline">{importStatus.message}</span>}
          </span>
          <div className="browser-banner-actions">
            {onImportPdf && importStatus.status !== 'added' && (
              <button
                type="button"
                className="button secondary compact browser-banner-btn"
                disabled={importStatus.status === 'importing'}
                onClick={() => onImportPdf(recentPdf)}
              >
                {importStatus.status === 'importing' ? t('Adding…') : t('Add to Library')}
              </button>
            )}
            {importStatus.status === 'unmatched' && onOpenLibrary && (
              <button type="button" className="button ghost compact browser-banner-btn" onClick={onOpenLibrary}>
                {t('Open Library')}
              </button>
            )}
            {onShowDownload && (
              <button type="button" className="button ghost compact browser-banner-btn" onClick={() => onShowDownload(recentPdf)}>
                {t('Show in folder')}
              </button>
            )}
            {onDismissDownload && (
              <button
                type="button"
                className="browser-nav-btn browser-banner-close"
                aria-label={t('Dismiss')}
                title={t('Dismiss')}
                onClick={() => onDismissDownload(recentPdf.id)}
              >
                <Icon name="close" size={13}/>
              </button>
            )}
          </div>
        </div>
      )}

      {errorText && (
        <div className="browser-error" role="alert">
          <Icon name="alert" size={14}/>
          <span>{errorText}</span>
        </div>
      )}

      <div ref={viewportRef} className="browser-viewport">
        {poppedOut ? (
          <div className="browser-start">
            <h2>{t('Browser stays in the main window')}</h2>
            <p>{t('Move this panel back into the main window to display the live webpage.')}</p>
          </div>
        ) : !tab.url ? (
          <div className="browser-start">
            <h2>{t('Built-in Browser')}</h2>
            <p>{t('Sign in to university portals and academic publishers once across all documents. Tabs belong to this document and stay active in the background when hidden.')}</p>
            <ul className="browser-shortcuts" aria-label={t('Academic shortcuts')}>
              {ACADEMIC_SHORTCUTS.map(site => (
                <li key={site.url}>
                  <button type="button" className="browser-shortcut" onClick={() => void navigateTo(site.url)}>
                    <span className="browser-shortcut-name">{site.name}</span>
                    <span className="browser-shortcut-host">{site.host}</span>
                  </button>
                </li>
              ))}
            </ul>
          </div>
        ) : null}
      </div>
    </div>
  );
}
