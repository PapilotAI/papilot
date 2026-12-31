import { useContext, useEffect, useState } from 'react';
import { t } from '../i18n.ts';
import { Voice } from './dictation.tsx';

export function RouterSettings({ local, refresh }: { local: boolean; refresh: () => Promise<void> }) {
  const { api, prefs, save } = useContext(Voice)!;
  const [models, list] = useState<{ id: string; name: string }[]>([]);
  const [auth, setAuth] = useState<{ state: string; url: string }>();
  const [busy, wait] = useState(false), [failed, fail] = useState(false);
  useEffect(() => {
    const controller = new AbortController();
    void api<{ models: typeof models }>('/voice/openrouter/models', undefined, controller.signal)
      .then(result => list(result.models || [])).catch(() => {});
    return () => controller.abort();
  }, [api]);
  async function signIn() {
    wait(true); fail(false);
    try {
      const result = await api<{ state: string; url: string }>('/voice/openrouter', {});
      if (!result.state || new URL(result.url).origin !== 'https://openrouter.ai') throw new Error();
      setAuth(result);
      window.open(result.url, '_blank', 'noopener,noreferrer');
    } catch { fail(true); }
    finally { wait(false); }
  }
  useEffect(() => {
    if (!auth) return;
    let timer: number, disposed = false;
    const poll = async () => {
      try {
        const { status } = await api<{ status: string }>('/voice/openrouter', { state: auth.state });
        if (disposed) return;
        if (status === 'pending') { timer = window.setTimeout(poll, 1000); return; }
        if (status !== 'saved') throw new Error();
        setAuth(undefined); await refresh();
      } catch { if (!disposed) { setAuth(undefined); fail(true); } }
    };
    timer = window.setTimeout(poll, 1000);
    return () => {
      disposed = true; clearTimeout(timer);
      void api('/voice/openrouter', { state: auth.state, cancel: true }).catch(() => {});
    };
  }, [api, auth]);
  return <>
    {local && <div className="voice-test">
      {auth ? <>
        <a href={auth.url} target="_blank" rel="noreferrer">{t('Sign in with OpenRouter')}</a>
        <button type="button" className="link-button" onClick={() => setAuth(undefined)}>{t('Cancel')}</button>
      </> : <button type="button" className="button secondary compact" disabled={busy} onClick={() => void signIn()}>{t('Sign in with OpenRouter')}</button>}
      {failed && <span role="alert">{t('Could not update voice settings.')}</span>}
    </div>}
    <label className="settings-row"><span className="settings-name">{t('Model')}</span>
      {models.length ? <select value={prefs.routerModel} onChange={e => save({ routerModel: e.target.value })}>
        {!models.some(item => item.id === prefs.routerModel) && <option value={prefs.routerModel}>{prefs.routerModel}</option>}
        {models.map(item => <option key={item.id} value={item.id}>{item.name}</option>)}
      </select> : <input value={prefs.routerModel} onChange={e => save({ routerModel: e.target.value })}/>}
    </label>
  </>;
}
