import { useContext, useEffect, useId, useRef, useState, type ReactNode } from 'react';
import type { VoiceCloud, VoiceStatus } from '../../shared.ts';
import { locale, t } from '../i18n.ts';
import { Voice, canRecord } from './dictation.tsx';
import { capture } from './capture.ts';
import { providers, Recording, type Preferences, type RecordingState } from './session.ts';

function Row({ label, detail, children }: { label: string; detail?: string; children: ReactNode }) {
  return <div className="settings-row"><div className="settings-text"><span className="settings-name">{label}</span>{detail && <p>{detail}</p>}</div>{children}</div>;
}

function TestMicrophone({ model }: { model: boolean }) {
  const { prefs, api, projectWords } = useContext(Voice)!;
  const [level, meter] = useState(0), [text, output] = useState(''), [devices, list] = useState<MediaDeviceInfo[]>([]);
  const [phase, show] = useState<RecordingState['phase'] | 'listen'>();
  const stop = useRef<(() => void) | null>(null), dispose = useRef<(() => void) | null>(null);
  const refresh = () => navigator.mediaDevices?.enumerateDevices?.().then(all => list(all.filter(d => d.kind === 'audioinput' && d.deviceId))).catch(() => {});
  const reset = () => { dispose.current?.(); dispose.current = stop.current = null; show(undefined); meter(0); };
  useEffect(() => {
    void refresh();
    const onVisibility = () => { if (document.hidden) reset(); };
    navigator.mediaDevices?.addEventListener('devicechange', refresh);
    document.addEventListener('visibilitychange', onVisibility);
    window.addEventListener('pagehide', reset);
    return () => {
      navigator.mediaDevices?.removeEventListener('devicechange', refresh);
      document.removeEventListener('visibilitychange', onVisibility);
      window.removeEventListener('pagehide', reset);
      dispose.current?.();
    };
  }, []);
  const fail = () => { reset(); output(t('Check microphone access and try again.')); };
  const start = async (testModel: boolean) => {
    output(''); show('starting');
    if (testModel) {
      const test = new Recording(api, { ...prefs, cleanup: false }, projectWords, next => {
        if (next.phase === 'microphone') fail();
        else if (next.phase === 'retry' || next.phase === 'silent') { reset(); output(next.phase === 'retry' ? t('Transcription failed.') : t('No speech detected.')); }
        else { show(next.phase); if (next.preview) output(next.preview); }
      }, meter, text => { reset(); output(text); });
      dispose.current = () => test.cancel();
      stop.current = () => void test.finish();
      await test.start();
    } else {
      const controller = new AbortController(), chunks: Float32Array[] = [];
      let timer: number | undefined;
      dispose.current = () => { clearTimeout(timer); controller.abort(); };
      try {
        const end = await capture(controller.signal, prefs.device, meter, pcm => chunks.push(pcm), fail);
        if (controller.signal.aborted) return;
        show('recording');
        stop.current = async () => {
          show('listen');
          stop.current = null;
          clearTimeout(timer);
          await end();
          if (controller.signal.aborted) return;
          const count = chunks.reduce((n, c) => n + c.length, 0);
          if (!count) { fail(); return; }
          const audio = new AudioContext();
          const buffer = audio.createBuffer(1, count, 16000);
          let offset = 0;
          for (const chunk of chunks) { buffer.getChannelData(0).set(chunk, offset); offset += chunk.length; }
          const source = audio.createBufferSource();
          source.buffer = buffer;
          source.connect(audio.destination);
          dispose.current = () => { source.onended = null; void audio.close(); };
          source.onended = reset;
          source.start();
        };
        timer = window.setTimeout(() => stop.current?.(), 10000);
      } catch { if (!controller.signal.aborted) fail(); }
    }
    void refresh();
  };
  const { save } = useContext(Voice)!;
  return <>
    <Row label={t('Microphone')}>
      <select aria-label={t('Microphone')} value={prefs.device} disabled={!!phase} onChange={e => save({ device: e.target.value })}>
        <option value="">{t('System default')}</option>
        {prefs.device && !devices.some(d => d.deviceId === prefs.device) && <option value={prefs.device} disabled>{t('Unavailable')}</option>}
        {devices.map(d => <option key={d.deviceId} value={d.deviceId}>{d.label || d.deviceId}</option>)}
      </select>
    </Row>
    <div className="voice-test">{phase ? <>
      <meter aria-label={t('Microphone')} value={level} max={1}/>
      {phase === 'recording' && <button type="button" className="button secondary compact" onClick={() => stop.current?.()}>{t('Stop')}</button>}
      {phase === 'transcribing' && <span role="status">{t('Transcribing…')}</span>}
      <button type="button" className="button secondary compact" onClick={reset}>{t('Cancel')}</button>
    </> : <>
      <button type="button" className="button secondary compact" onClick={() => void start(false)}>{t('Test microphone')}</button>
      {model && <button type="button" className="button secondary compact" onClick={() => void start(true)}>{t('Test model')}</button>}
    </>}</div>
    {text && <p className="voice-output" role="status">{text}</p>}
  </>;
}

export function VoiceSettings() {
  const value = useContext(Voice);
  return value ? <PreferencesPanel key={value.scope}/> : null;
}
function PreferencesPanel() {
  const { prefs: p, api, save, project, projectWords, setProjectWords } = useContext(Voice)!;
  const [status, setStatus] = useState<VoiceStatus>(), [failure, fail] = useState(false), [pending, wait] = useState(false);
  const [secret, setSecret] = useState('');
  const [advanced, setAdvanced] = useState(false);
  const id = useId();
  const serial = useRef(0);
  async function refresh() {
    const n = ++serial.current;
    try {
      const state = await api<VoiceStatus>('/voice');
      if (!Array.isArray(state?.models) || !Array.isArray(state.configured)) throw new Error('voice');
      if (serial.current === n) { setStatus(state); fail(false); }
    } catch { if (serial.current === n) fail(true); }
  }
  useEffect(() => { void refresh(); return () => { serial.current++; }; }, []);
  useEffect(() => {
    if (!status?.download && !status?.loaded) return;
    const timer = setTimeout(() => void refresh(), status.download ? 750 : 5000);
    return () => clearTimeout(timer);
  }, [status]);
  const local = p.provider === 'local', model = status?.models.find(m => m.id === p.model);
  const usable = p.provider === 'local' ? status?.supported && model?.installed : status?.configured.includes(p.provider);
  async function manage(action: string, target = p.model, key?: string) {
    wait(true); fail(false);
    try {
      const result = await api<{ failure?: string }>('/voice/manage', { action, id: target, key });
      if (result.failure) throw new Error('manage');
      if (action === 'key') setSecret('');
      if (action === 'download' || action === 'remove' || action === 'key') save({ configured: action === 'key' && !!key });
      await refresh();
    } catch { fail(true); }
    finally { wait(false); }
  }
  const names = new Intl.DisplayNames([locale()], { type: 'language' });
  const langs = local ? model?.languages : status?.models.find(m => m.name === 'Whisper Small')?.languages;
  const toggle = (field: 'enabled' | 'cleanup' | 'translate' | 'streaming' | 'filterSilence' | 'fillers', label: string, detail?: string) =>
    <Row label={label} detail={detail}><input type="checkbox" role="switch" className="switch" aria-label={label} checked={p[field]} onChange={e => save({ [field]: e.target.checked })}/></Row>;
  const localLabel = t('Workspace computer');
  const download = status?.download;
  const action = (label: string, op: string, target?: string) => <button type="button" className="button secondary compact" disabled={pending} onClick={() => void manage(op, target)}>{label}</button>;
  const supported = canRecord();
  return <div className="settings-page voice-settings">
    <section><div className="settings-card">
      {toggle('enabled', t('Voice input'), t('Dictate into tasks and PDF notes. Stop to review, or send while recording.'))}
      {p.enabled && <>
        {!supported && <p role="alert">{t('Microphone access requires HTTPS or localhost and a supported browser.')}</p>}
        <Row label={t('Transcribe with')} detail={local ? t('Audio is processed on the workspace computer and discarded.') : t('Audio goes through the workspace computer to {provider}.', { provider: providers[p.provider as VoiceCloud] })}>
          <select aria-label={t('Transcribe with')} disabled={pending} value={p.provider} onChange={e => { setSecret(''); save({ provider: e.target.value as Preferences['provider'], configured: false, language: 'auto' }); }}>
            <option value="local">{localLabel}</option>
            {Object.entries(providers).map(([key, name]) => <option key={key} value={key}>{name}</option>)}
          </select>
        </Row>
        {!status && !failure && <p role="status">{t('Loading…')}</p>}
        {status && (local ? <>
          {!status.supported ? <p>{t('Local transcription is unavailable on this computer.')}</p> : <>
          <Row label={t('Model')} detail={model?.license}>
            <select aria-label={t('Model')} disabled={pending} value={p.model} onChange={e => save({ model: e.target.value, language: 'auto', translate: false, configured: false })}>
              {status.models.map(m => <option key={m.id} value={m.id}>{m.name} · {Math.ceil(m.size / 1048576)} MiB{m.installed ? ' ✓' : ''}</option>)}
            </select>
          </Row>
          <div className="voice-test">
            {download ? <>
              <span>{status.models.find(m => m.id === download.id)?.name}</span>
              <progress aria-label={t('Download')} max={download.total} value={download.bytes}/>
              <span>{Math.floor(download.bytes / download.total * 100)}%</span>
              {action(t('Cancel'), 'cancel', download.id)}
            </> : model?.installed ? <>
              {status.loaded === model.id && action(t('Unload now'), 'unload')}
              {status.local && action(t('Remove'), 'remove')}
              {usable && !p.configured && <button type="button" className="button primary compact" onClick={() => save({ configured: true })}>{t('Use for dictation')}</button>}
            </> : action(t('Download'), 'download')}
          </div>
          {status.failed === p.model && <p role="alert">{t('Model download failed. Try again.')}</p>}
          </>}
        </> : <>
          {status.local ? <form className="voice-test" onSubmit={e => { e.preventDefault(); if (secret.trim()) void manage('key', p.provider, secret.trim()); }}>
            <label htmlFor={id}>{t('API key')}</label>
            <input id={id} type="password" autoComplete="off" value={secret} onChange={e => setSecret(e.target.value)}/>
            <button type="submit" className="button secondary compact" disabled={!secret.trim() || pending}>{t('Save')}</button>
            {usable && <button type="button" className="button secondary compact" disabled={pending} onClick={() => void manage('key', p.provider, '')}>{t('Remove')}</button>}
          </form> : !usable && <p>{t('Add an API key on the workspace computer.')}</p>}
          {p.provider === 'openrouter' && <Row label={t('Model')}><input aria-label={t('Model')} value={p.routerModel} onChange={e => save({ routerModel: e.target.value })}/></Row>}
        </>)}
        {!local && usable && !p.configured && <div className="voice-test"><button type="button" className="button primary compact" onClick={() => save({ configured: true })}>{t('Use for dictation')}</button></div>}
        {failure && <p role="alert">{t('Could not update voice settings.')} <button type="button" className="link-button" onClick={() => void refresh()}>{t('Retry')}</button></p>}
        <Row label={t('Language')}>
          <select aria-label={t('Language')} value={p.language} onChange={e => save({ language: e.target.value })}>
            {(!local || model?.supportsLanguageDetection) && <option value="auto">{t('Auto')}</option>}
            {langs?.map(l => <option key={l} value={l}>{names.of(l) || l}</option>)}
          </select>
        </Row>
        {local && model?.supportsTranslation && toggle('translate', t('Translate to English'))}
        {toggle('cleanup', t('Clean up transcripts'), t('Send the transcript to your background model to fix punctuation and self-corrections.'))}
        {p.cleanup && <label className="voice-field">{t('Cleanup instructions')}<textarea rows={2} value={p.instructions} onChange={e => save({ instructions: e.target.value })}/></label>}
      </>}
    </div></section>
    {p.enabled && <>
      <section><h3 className="settings-section-title">{t('Dictionary')}</h3><div className="settings-card">
        <label className="voice-field">{t('One term per line. Separate alternate spellings with |.')}<textarea rows={3} placeholder="LaTeX | lay tech" value={p.dictionary} onChange={e => save({ dictionary: e.target.value })}/></label>
        {project && <label className="voice-field">{t('Project dictionary')}<textarea rows={2} value={projectWords} onChange={e => setProjectWords(e.target.value)}/></label>}
      </div></section>
      <details onToggle={e => setAdvanced(e.currentTarget.open)}><summary>{t('Advanced')}</summary><div className="settings-card">
        <Row label={t('Dictation shortcut')} detail="Ctrl / ⌘ + Shift + D">
          <select aria-label={t('Dictation shortcut')} value={p.shortcut} onChange={e => save({ shortcut: e.target.value as Preferences['shortcut'] })}>
            <option value="auto">{t('Auto')}</option><option value="hold">{t('Hold')}</option><option value="toggle">{t('Toggle')}</option>
          </select>
        </Row>
        {local && <>
          <Row label={t('Hardware')}><select aria-label={t('Hardware')} value={p.acceleration} onChange={e => save({ acceleration: e.target.value as Preferences['acceleration'] })}><option value="auto">{t('Auto')}</option><option value="cpu">CPU</option></select></Row>
          <Row label={t('Unload when idle')}><select aria-label={t('Unload when idle')} value={p.unload} onChange={e => save({ unload: Number(e.target.value) })}>
            <option value={0}>{t('Immediately')}</option>{[1, 5, 15].map(n => <option key={n} value={n * 60}>{n} min</option>)}
          </select></Row>
          {toggle('streaming', t('Streaming transcription'))}
          {toggle('filterSilence', t('Filter silence'))}
        </>}
        {toggle('fillers', t('Remove filler words'))}
        {advanced && supported && <TestMicrophone key={p.provider + p.model + p.device} model={!!usable}/>}
      </div></details>
    </>}
  </div>;
}
