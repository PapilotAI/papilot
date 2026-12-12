import './browser-panel.css';
import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState, type FormEvent, type KeyboardEvent as ReactKeyboardEvent } from 'react';
import { Icon } from './icons.tsx';
import { t } from './i18n.ts';
import type { BrowserTabAction, BrowserTabState, ProjectBrowserSnapshot } from '../../desktop/browser/types.ts';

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

function tabLabel(tab: BrowserTabState): string {
  if (tab.title) return tab.title;
  if (tab.url) {
    try { return new URL(tab.url).hostname; } catch { return tab.url; }
  }
  return t('New tab');
}

export function BrowserPanel({ projectId, visible }: { projectId: string; visible: boolean }) {
  const api = window.papilotDesktop?.browser;
  const addressId = useId();
  const [snapshot, setSnapshot] = useState<ProjectBrowserSnapshot>({ projectId, tabs: [], activeTabId: null });
  const [address, setAddress] = useState('');
  const [editingAddress, setEditingAddress] = useState(false);
  const [navError, setNavError] = useState('');
  const [toolbarIndex, setToolbarIndex] = useState(0);

  const viewportRef = useRef<HTMLDivElement>(null);
  const tabRefs = useRef(new Map<string, HTMLButtonElement>());
  const navRefs = useRef<Array<HTMLButtonElement | null>>([]);
  const lastLayoutKey = useRef('');

  const currentTabs = snapshot.projectId === projectId ? snapshot.tabs : [];
  const activeTab = snapshot.projectId === projectId
    ? (currentTabs.find(tab => tab.tabId === snapshot.activeTabId) ?? currentTabs[0] ?? null)
    : null;
  const activeTabId = activeTab?.tabId ?? null;
  const activeUrl = activeTab?.url ?? '';

  // Load and subscribe to this project's isolated tab state.
  useEffect(() => {
    if (!api) return;
    let alive = true;
    setNavError('');
    setEditingAddress(false);
    void api.list(projectId).then(next => {
      if (alive) setSnapshot(next);
    }).catch(() => {});
    const unsub = api.onState(next => {
      if (alive && next.projectId === projectId) setSnapshot(next);
    });
    return () => {
      alive = false;
      unsub();
    };
  }, [api, projectId]);

  // Keep address bar aligned with the active tab unless the user is typing.
  useEffect(() => {
    if (!editingAddress) setAddress(activeUrl);
  }, [activeTabId, activeUrl, editingAddress]);

  // Keep the selected webpage tab scrolled into view when selection changes.
  useEffect(() => {
    if (!activeTabId) return;
    tabRefs.current.get(activeTabId)?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
  }, [activeTabId]);

  // Synchronize native WebContentsView geometry, visibility, and occlusion.
  const syncLayout = useCallback(() => {
    if (!api) return;
    const viewport = viewportRef.current;
    const hasPage = Boolean(activeTab && activeTab.url);
    const inMainWindow = Boolean(viewport && viewport.isConnected && viewport.ownerDocument === document);
    const occluded = isDocumentOccluded(viewport);
    const rect = inMainWindow && visible && hasPage && !occluded ? viewport!.getBoundingClientRect() : null;
    const bounds = rect && rect.width > 0 && rect.height > 0
      ? { x: Math.round(rect.left), y: Math.round(rect.top), width: Math.round(rect.width), height: Math.round(rect.height) }
      : { x: 0, y: 0, width: 0, height: 0 };
    const shouldShow = Boolean(visible && hasPage && inMainWindow && !occluded && bounds.width > 0 && bounds.height > 0);
    const key = `${projectId}|${activeTabId ?? ''}|${shouldShow}|${occluded}|${bounds.x},${bounds.y},${bounds.width},${bounds.height}`;
    if (key === lastLayoutKey.current) return;
    lastLayoutKey.current = key;
    void api.setLayout({
      projectId,
      tabId: activeTabId,
      visible: shouldShow,
      occluded,
      bounds,
    });
  }, [api, projectId, activeTab, activeTabId, visible]);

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
    const onToggle = () => syncLayout();
    window.addEventListener('resize', syncLayout);
    document.addEventListener('toggle', onToggle, true);
    return () => {
      resizeObserver.disconnect();
      mutationObserver.disconnect();
      window.removeEventListener('resize', syncLayout);
      document.removeEventListener('toggle', onToggle, true);
    };
  }, [api, syncLayout]);

  // Park the view in background when leaving the panel or unmounting.
  useEffect(() => () => {
    lastLayoutKey.current = '';
    if (!api) return;
    void api.setLayout({
      projectId,
      tabId: null,
      visible: false,
      occluded: false,
      bounds: { x: 0, y: 0, width: 0, height: 0 },
    });
  }, [api, projectId]);

  const openUrl = async (target: string) => {
    if (!api) return;
    setNavError('');
    setEditingAddress(false);
    try {
      if (!activeTab) {
        await api.createTab(projectId, { url: target });
      } else {
        await api.navigate(projectId, activeTab.tabId, target);
      }
    } catch (error) {
      setNavError(error instanceof Error ? error.message : String(error));
    }
  };

  const handleSubmit = (event: FormEvent) => {
    event.preventDefault();
    if (!address.trim()) return;
    void openUrl(address);
  };

  const handleAction = (action: BrowserTabAction, disabled: boolean) => {
    if (disabled || !api || !activeTab) return;
    setNavError('');
    void api.action(projectId, activeTab.tabId, action);
  };

  const handleTablistKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    if (!currentTabs.length || !api) return;
    const index = currentTabs.findIndex(tab => tab.tabId === activeTabId);
    const next = event.key === 'ArrowRight' ? (index + 1) % currentTabs.length
      : event.key === 'ArrowLeft' ? (index - 1 + currentTabs.length) % currentTabs.length
      : event.key === 'Home' ? 0
      : event.key === 'End' ? currentTabs.length - 1
      : -1;
    if (next < 0) return;
    event.preventDefault();
    const chosen = currentTabs[next]!;
    void api.selectTab(projectId, chosen.tabId);
    tabRefs.current.get(chosen.tabId)?.focus();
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

  const canGoBack = Boolean(activeTab?.canGoBack);
  const canGoForward = Boolean(activeTab?.canGoForward);
  const loading = Boolean(activeTab?.loading);
  const errorText = navError || activeTab?.error || '';
  const poppedOut = Boolean(viewportRef.current && viewportRef.current.ownerDocument !== document);

  return (
    <div className="browser-panel">
      <div className="browser-tabbar">
        <div
          className="browser-tablist"
          role="tablist"
          aria-label={t('Browser tabs')}
          onKeyDown={handleTablistKeyDown}
        >
          {currentTabs.map(tab => {
            const selected = tab.tabId === activeTabId;
            const label = tabLabel(tab);
            return (
              <div key={tab.tabId} className="browser-tab-item" data-selected={selected || undefined}>
                <button
                  ref={el => { if (el) tabRefs.current.set(tab.tabId, el); else tabRefs.current.delete(tab.tabId); }}
                  type="button"
                  role="tab"
                  aria-selected={selected}
                  tabIndex={selected ? 0 : -1}
                  className="browser-tab-btn"
                  title={tab.url ? `${label}\n${tab.url}` : label}
                  onClick={() => void api.selectTab(projectId, tab.tabId)}
                  onAuxClick={event => {
                    if (event.button === 1) {
                      event.preventDefault();
                      void api.closeTab(projectId, tab.tabId);
                    }
                  }}
                >
                  {tab.favicon
                    ? <img className="browser-tab-favicon" src={tab.favicon} alt=""/>
                    : <Icon name="globe" size={13}/>}
                  <span className="browser-tab-title">{label}</span>
                </button>
                <button
                  type="button"
                  className="browser-tab-close"
                  aria-label={t('Close tab: {title}', { title: label })}
                  title={t('Close tab')}
                  onClick={() => void api.closeTab(projectId, tab.tabId)}
                >
                  <Icon name="close" size={12}/>
                </button>
              </div>
            );
          })}
        </div>
        <button
          type="button"
          className="browser-new-tab"
          aria-label={t('New browser tab')}
          title={t('New browser tab')}
          onClick={() => void api.createTab(projectId)}
        >
          <Icon name="plus" size={15}/>
        </button>
      </div>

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
            aria-disabled={!activeTab || !activeTab.url || undefined}
            tabIndex={toolbarIndex === 2 ? 0 : -1}
            onFocus={() => setToolbarIndex(2)}
            onClick={() => handleAction(loading ? 'stop' : 'reload', !activeTab || !activeTab.url)}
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
                setAddress(activeUrl);
                setEditingAddress(false);
                event.currentTarget.blur();
              }
            }}
          />
        </form>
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
        ) : !activeTab || !activeTab.url ? (
          <div className="browser-start">
            <h2>{t('Built-in Browser')}</h2>
            <p>{t('Sign in to university portals and academic publishers once across all documents. Tabs belong to this document and stay active in the background when hidden.')}</p>
            <ul className="browser-shortcuts" aria-label={t('Academic shortcuts')}>
              {ACADEMIC_SHORTCUTS.map(site => (
                <li key={site.url}>
                  <button type="button" className="browser-shortcut" onClick={() => void openUrl(site.url)}>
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
