import './browser-panel.css';
import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState, type FormEvent, type KeyboardEvent as ReactKeyboardEvent } from 'react';
import { Icon } from './icons.tsx';
import { t } from './i18n.ts';
import type { BrowserTabAction, BrowserTabState } from '../../desktop/browser/types.ts';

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

export function BrowserTabView({
  projectId,
  tab,
  visible,
  onNewTab,
}: {
  projectId: string;
  tab: BrowserTabState;
  visible: boolean;
  onNewTab: () => void;
}) {
  const api = window.papilotDesktop?.browser;
  const addressId = useId();
  const [address, setAddress] = useState(tab.url);
  const [editingAddress, setEditingAddress] = useState(false);
  const [navError, setNavError] = useState('');
  const [toolbarIndex, setToolbarIndex] = useState(0);

  const viewportRef = useRef<HTMLDivElement>(null);
  const navRefs = useRef<Array<HTMLButtonElement | null>>([]);
  const lastLayoutKey = useRef('');

  useEffect(() => {
    if (!editingAddress) setAddress(tab.url);
  }, [tab.tabId, tab.url, editingAddress]);

  const syncLayout = useCallback(() => {
    if (!api) return;
    const viewport = viewportRef.current;
    const hasPage = Boolean(tab.url);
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
    if (!api || !viewport) return;
    const resizeObserver = new ResizeObserver(syncLayout);
    resizeObserver.observe(viewport);
    const mutationObserver = new MutationObserver(syncLayout);
    mutationObserver.observe(document.documentElement, {
      subtree: true,
      childList: true,
      attributes: true,
      attributeFilter: ['open', 'class', 'hidden', 'inert', 'style'],
    });
    window.addEventListener('resize', syncLayout);
    document.addEventListener('toggle', syncLayout, true);
    document.addEventListener('scroll', syncLayout, true);
    return () => {
      resizeObserver.disconnect();
      mutationObserver.disconnect();
      window.removeEventListener('resize', syncLayout);
      document.removeEventListener('toggle', syncLayout, true);
      document.removeEventListener('scroll', syncLayout, true);
    };
  }, [api, syncLayout]);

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
      setNavError(error instanceof Error ? error.message : String(error));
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
  const poppedOut = Boolean(viewportRef.current && viewportRef.current.ownerDocument !== document);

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
            placeholder={t('Enter URL or search academic sites…')}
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
