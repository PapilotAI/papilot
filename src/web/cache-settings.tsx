import { useEffect, useState } from 'react';
import type { CacheClearResult, CacheSettingsState, Project } from '../shared.ts';
import { FolderField } from './folder-browser.tsx';
import { t } from './i18n.ts';
import './cache-settings.css';

type CacheApi = <T>(route: string, body?: unknown, signal?: AbortSignal) => Promise<T>;
export interface CacheSettingsOptions { api: CacheApi; project?: Pick<Project, 'id' | 'name'> }

function formatBytes(bytes: number) {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

export function CacheSettings({ api, project }: { api: CacheApi; project?: Pick<Project, 'id' | 'name'> }) {
  const [state, setState] = useState<CacheSettingsState | null>(null);
  const [enabled, setEnabled] = useState(true);
  const [interval, setInterval] = useState('10');
  const [directory, setDirectory] = useState('');
  const [keepOnClose, setKeepOnClose] = useState(true);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [busy, setBusy] = useState(false);
  const [clearing, setClearing] = useState<'project' | 'system' | null>(null);
  const [error, setError] = useState('');
  const [message, setMessage] = useState('');

  const applyState = (value: Partial<CacheSettingsState>) => {
    const next: CacheSettingsState = {
      enabled: typeof value.enabled === 'boolean' ? value.enabled : true,
      intervalMinutes: Number.isInteger(value.intervalMinutes) ? value.intervalMinutes! : 10,
      directory: typeof value.directory === 'string' ? value.directory : '',
      keepOnClose: typeof value.keepOnClose === 'boolean' ? value.keepOnClose : true,
      defaultDirectory: typeof value.defaultDirectory === 'string' ? value.defaultDirectory : '',
      resolvedDirectory: typeof value.resolvedDirectory === 'string' ? value.resolvedDirectory : '',
      draftCount: Number.isFinite(value.draftCount) ? value.draftCount! : 0,
      draftSize: Number.isFinite(value.draftSize) ? value.draftSize! : 0,
    };
    setState(next);
    setEnabled(next.enabled);
    setInterval(String(next.intervalMinutes));
    setDirectory(next.directory);
    setKeepOnClose(next.keepOnClose);
  };

  useEffect(() => {
    const controller = new AbortController();
    setLoading(true); setError('');
    void api<CacheSettingsState>('/cache-settings', undefined, controller.signal)
      .then(applyState)
      .catch(failure => { if (!controller.signal.aborted) setError(failure instanceof Error ? failure.message : String(failure)); })
      .finally(() => { if (!controller.signal.aborted) setLoading(false); });
    return () => controller.abort();
  }, [api]);

  async function save() {
    const minutes = Number(interval);
    if (!Number.isInteger(minutes) || minutes < 1 || minutes > 120) {
      setError(t('Enter a whole number of minutes from 1 to 120.'));
      return;
    }
    setSaving(true); setError(''); setMessage('');
    try {
      const next = await api<CacheSettingsState>('/cache-settings', { enabled, intervalMinutes: minutes, directory, keepOnClose });
      applyState(next);
      setMessage(t('Cache settings saved.'));
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : String(failure));
    } finally { setSaving(false); }
  }

  async function clearDrafts() {
    if (!window.confirm(t('Delete all cached drafts? Unsaved recovery copies will be removed.'))) return;
    setBusy(true); setError(''); setMessage('');
    try {
      const next = await api<CacheSettingsState>('/cache-settings/clear', {});
      setState(next);
      setMessage(t('Cached drafts cleared.'));
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : String(failure));
    } finally { setBusy(false); }
  }

  async function clearProject() {
    if (!project) return;
    if (!window.confirm(t('Clear the project cache? Cached builds and previews will be removed. Source files and the open PDF are kept.'))) return;
    setClearing('project'); setError(''); setMessage('');
    try {
      const result = await api<CacheClearResult>(`/projects/${encodeURIComponent(project.id)}/cache/clear`, {});
      setMessage(t('Project cache cleared. Freed {size}.', { size: formatBytes(result?.freedBytes ?? 0) }));
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : String(failure));
    } finally { setClearing(null); }
  }

  async function clearSystem() {
    if (!window.confirm(t('Clear the system cache? Derived caches will be removed. Papers, settings and AutoRecover drafts are kept.'))) return;
    setClearing('system'); setError(''); setMessage('');
    try {
      const result = await api<CacheClearResult>('/cache-settings/system/clear', {});
      setMessage(t('System cache cleared. Freed {size}.', { size: formatBytes(result?.freedBytes ?? 0) }));
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : String(failure));
    } finally { setClearing(null); }
  }

  if (loading && !state) return <div className="settings-page cache-settings"><section className="settings-card settings-card-body"><p role="status" className="settings-intro">{t('Loading cache settings…')}</p></section></div>;

  return <div className="settings-page cache-settings">
    <section aria-labelledby="settings-autorecover-title">
      <h3 id="settings-autorecover-title" className="settings-section-title">{t('AutoRecover')}</h3>
      <div className="settings-card">
        <div className="settings-row settings-toggle">
          <div className="settings-text">
            <label className="settings-name" htmlFor="settings-cache-enabled">{t('Save AutoRecover information automatically')}</label>
            <p id="settings-cache-enabled-detail">{t('Keep a cached copy of unsaved visual editor changes so they can be recovered after closing or a crash.')}</p>
          </div>
          <input id="settings-cache-enabled" type="checkbox" role="switch" className="switch" aria-describedby="settings-cache-enabled-detail" checked={enabled} onChange={event => { setEnabled(event.target.checked); setMessage(''); }}/>
        </div>
        <div className="settings-row settings-choice">
          <div className="settings-text">
            <label className="settings-name" htmlFor="settings-cache-interval">{t('Save AutoRecover information every')}</label>
            <p>{t('The visual editor writes the latest unsaved changes to the cache on this schedule.')}</p>
          </div>
          <div className="cache-interval-field">
            <input id="settings-cache-interval" type="number" min={1} max={120} step={1} inputMode="numeric" disabled={!enabled || saving} aria-label={t('Save AutoRecover information every')} value={interval} onChange={event => { setInterval(event.target.value); setMessage(''); }}/>
            <span>{t('minutes')}</span>
          </div>
        </div>
        <div className="settings-row settings-toggle">
          <div className="settings-text">
            <label className="settings-name" htmlFor="settings-cache-keep">{t('Keep the last AutoRecovered version if I close without saving')}</label>
            <p id="settings-cache-keep-detail">{t('When off, leaving the visual editor without saving removes its cached draft.')}</p>
          </div>
          <input id="settings-cache-keep" type="checkbox" role="switch" className="switch" aria-describedby="settings-cache-keep-detail" checked={keepOnClose} disabled={!enabled} onChange={event => { setKeepOnClose(event.target.checked); setMessage(''); }}/>
        </div>
      </div>
    </section>
    <section aria-labelledby="settings-cache-location-title">
      <h3 id="settings-cache-location-title" className="settings-section-title">{t('Cache location')}</h3>
      <div className="settings-card">
        <div className="settings-row cache-location-row">
          <div className="settings-text">
            <span className="settings-name">{t('AutoRecover file location')}</span>
            <p>{t('Leave empty to use the default cache folder. Cached drafts are stored here.')}</p>
          </div>
          <div className="cache-location-field">
            <FolderField id="settings-cache-directory" api={api} label={t('AutoRecover file location')} value={directory} onChange={value => { setDirectory(value); setMessage(''); }}
              title={t('Choose AutoRecover folder')} action={t('Use this folder')} disabled={saving || busy} placeholder={state?.defaultDirectory || ''} describedBy="settings-cache-directory-help"
              onPicked={value => { setDirectory(value); setMessage(''); }} onError={setError}>
              <button type="button" className="button secondary compact" disabled={saving || busy || !directory} onClick={() => { setDirectory(''); setMessage(''); }}>{t('Use default')}</button>
            </FolderField>
            <p id="settings-cache-directory-help" className="cache-path-hint">{t('Current folder: {path}', { path: state?.resolvedDirectory || state?.defaultDirectory || '' })}</p>
          </div>
        </div>
        <div className="settings-row settings-choice">
          <div className="settings-text">
            <span className="settings-name">{t('Cached drafts')}</span>
            <p>{t('{count} drafts, {size}', { count: state?.draftCount ?? 0, size: formatBytes(state?.draftSize ?? 0) })}</p>
          </div>
          <button type="button" className="button secondary compact" disabled={busy || saving || !state?.draftCount} onClick={() => void clearDrafts()}>{busy ? t('Clearing…') : t('Clear cached drafts')}</button>
        </div>
      </div>
    </section>
    <section aria-labelledby="settings-cache-clear-title">
      <h3 id="settings-cache-clear-title" className="settings-section-title">{t('Clear cache')}</h3>
      <div className="settings-card">
        <div className="settings-row settings-choice">
          <div className="settings-text">
            <span className="settings-name">{t('Clear project cache')}</span>
            <p>{project ? t('Remove cached builds and previews for {name}. Source files and the open PDF are kept.', { name: project.name }) : t('Open a paper to clear its project cache.')}</p>
          </div>
          <button type="button" className="button secondary compact" disabled={!project || busy || Boolean(clearing) || saving} onClick={() => void clearProject()}>{clearing === 'project' ? t('Clearing…') : t('Clear project cache')}</button>
        </div>
        <div className="settings-row settings-choice">
          <div className="settings-text">
            <span className="settings-name">{t('Clear system cache')}</span>
            <p>{t('Remove derived application caches such as cached PDF text and temporary previews. Papers, settings, library PDFs, and AutoRecover drafts are kept.')}</p>
          </div>
          <button type="button" className="button secondary compact" disabled={busy || Boolean(clearing) || saving} onClick={() => void clearSystem()}>{clearing === 'system' ? t('Clearing…') : t('Clear system cache')}</button>
        </div>
      </div>
    </section>
    {(error || message) && <p className={error ? 'cache-settings-status error' : 'cache-settings-status'} role={error ? 'alert' : 'status'}>{error || message}</p>}
    <div className="cache-settings-actions">
      <button type="button" className="button primary compact" disabled={saving || busy || loading || !state} onClick={() => void save()}>{saving ? t('Saving…') : t('Save cache settings')}</button>
    </div>
  </div>;
}
