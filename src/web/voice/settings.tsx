import { useContext, useEffect, useId, useRef, useState, type ReactNode } from 'react';
import type { VoiceCloud, VoiceStatus } from '../../shared.ts';
import { locale, t } from '../i18n.ts';
import { Voice, canRecord } from './dictation.tsx';
import { capture } from './capture.ts';
import type { AgentOption } from '../agent-picker.tsx';
import { shownModels } from '../agent-choice.ts';
import { RouterSettings } from './router.tsx';
import { DictationKey } from './shortcut.tsx';
import { deviceSupported, prepareDevice } from './device.ts';
import { cloudSpeechLanguages, effectiveSpeechLanguage, recommendSpeechModels, speechModelDownloadPercent } from './recommendations.ts';
import { forgetMicrophone, microphoneEntryKey, moveMicrophone, rememberMicrophones } from './microphoneOrder.ts';
import { microphones, usesDevice, providers, Recording, type Preferences, type RecordingState } from './session.ts';

function Row({ label, detail, children }: { label: string; detail?: string; children?: ReactNode }) {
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
        const end = await capture(controller.signal, microphones(prefs), meter, pcm => chunks.push(pcm), fail);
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
  const order = rememberMicrophones(microphones(prefs), devices);
  return <>
    <Row label={t('Microphone')} detail={t('The first connected microphone is used.')}/>
    <ol className="voice-devices">
      {order.map((entry, i) => {
        const key = microphoneEntryKey(entry);
        const offline = entry.kind === 'device' && !devices.some(d => d.deviceId === entry.deviceId);
        return <li key={key}>
          <span>{entry.kind === 'default' ? t('System default') : entry.label || entry.deviceId}{offline && ' · ' + t('Unavailable')}</span>
          {[-1, 1].map(delta => <button type="button" className="icon-button" key={delta} aria-label={delta < 0 ? t('Move up') : t('Move down')}
            disabled={!!phase || i + delta < 0 || i + delta >= order.length}
            onClick={() => save({ voiceMicrophones: moveMicrophone(order, key, delta) })}>{delta < 0 ? '↑' : '↓'}</button>)}
          {offline && <button type="button" className="link-button" disabled={!!phase} onClick={() => save({ voiceMicrophones: forgetMicrophone(order, key) })}>{t('Remove')}</button>}
        </li>;
      })}
    </ol>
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

interface PanelProps { agents: AgentOption[]; expand: boolean }
export function VoiceSettings(props: PanelProps) {
  const value = useContext(Voice);
  return value ? <PreferencesPanel key={value.scope} {...props}/> : null;
}

function PreferencesPanel({ agents, expand }: PanelProps) {
  const { prefs: p, api, save, project, projectWords, setProjectWords } = useContext(Voice)!;
  const [status, setStatus] = useState<VoiceStatus>(), [failure, fail] = useState(false), [pending, wait] = useState(false);
  const [secret, setSecret] = useState(''), [source, setSource] = useState(''), [showSource, link] = useState(false);
  const [advanced, setAdvanced] = useState(expand);
  const [appleLocales, setApple] = useState<string[]>([]), [filter, setFilter] = useState('');
  const [compare, showComparison] = useState(false);
  const id = useId();
  const serial = useRef(0);
  const current = useRef(p);
  current.current = p;
  const autoActivate = useRef('');
  async function refresh() {
    const n = ++serial.current;
    try {
      const state = await api<VoiceStatus>('/voice');
      if (!Array.isArray(state?.models) || !Array.isArray(state.configured)) throw new Error('voice');
      if (serial.current !== n) return;
      setStatus(state); fail(false);
      const prefs = current.current;
      const downloaded = state.models.find(item => item.id === prefs.model);
      if (!state.download && prefs.provider === 'local' && autoActivate.current === prefs.model) {
        autoActivate.current = '';
        if (downloaded?.installed) save({ configured: true, autoSetup: false });
      }
      if (prefs.configured && (prefs.provider === 'local' ? !downloaded?.installed : !usesDevice(prefs) && !state.configured.includes(prefs.provider as VoiceCloud)))
        save({ configured: false, autoSetup: false });
    } catch { if (serial.current === n) fail(true); }
  }
  useEffect(() => {
    void refresh();
    if (window.papilotDesktop?.platform === 'darwin') {
      void window.papilotDesktop.appleSpeech?.('available').then(raw => setApple(raw?.split(',').filter(Boolean) || [])).catch(() => {});
    }
    return () => { serial.current++; };
  }, []);
  useEffect(() => {
    if (!status?.download && !status?.loaded) return;
    const timer = setTimeout(() => void refresh(), status.download ? 850 : 5000);
    return () => clearTimeout(timer);
  }, [status]);
  useEffect(() => { if (expand) setAdvanced(true); }, [expand]);
  const local = p.provider === 'local', native = usesDevice(p);
  const model = status?.models.find(m => m.id === p.model), download = status?.download;
  const usable = local ? status?.supported && model?.installed : native ? p.configured : status?.configured.includes(p.provider as VoiceCloud);
  async function manage(action: string, target = p.model, key?: string) {
    wait(true); fail(false);
    try {
      const result = await api<{ failure?: string }>('/voice/manage', { action, id: target, key, source: action === 'link' ? source.trim() : undefined });
      if (result.failure) throw new Error('manage');
      if (action === 'key') setSecret('');
      if (action === 'link' || action === 'download') { link(false); setSource(''); autoActivate.current = target; }
      if (action === 'cancel') autoActivate.current = '';
      if (action === 'download' || action === 'remove' || action === 'key' || action === 'link')
        save({ autoSetup: false, configured: action === 'key' && !!key });
      await refresh();
    } catch { fail(true); }
    finally { wait(false); }
  }
  const names = new Intl.DisplayNames([locale()], { type: 'language' });
  const languages = [...new Set(status?.models.flatMap(item => item.languages) || [])].sort();
  const langs = local ? model?.languages : p.provider === 'apple' ? appleLocales : p.provider === 'device' ?
    [...new Set([navigator.language, ...navigator.languages, ...cloudSpeechLanguages.languages])] : cloudSpeechLanguages.languages;
  const byLanguage = status?.models.filter(item => !filter || item.languages.includes(filter)) || [];
  const tier = p.acceleration === 'cpu' ? 'cpu' : status?.tier ?? 'cpu';
  const ranks = recommendSpeechModels(byLanguage, [filter || (p.language === 'auto' ? locale().split('-')[0] : p.language)], tier);
  const badge = (key: string) => {
    const role = ranks.get(key);
    return role === 'recommended' ? t('Recommended') : role === 'accurate' ? t('More accurate') : role === 'faster' ? t('Faster') : '';
  };
  const choose = (m: NonNullable<typeof model>) => {
    autoActivate.current = '';
    save({ model: m.id, language: effectiveSpeechLanguage(m, filter || 'auto'), translate: false, configured: false, autoSetup: false });
    showComparison(false);
  };
  const changeProvider = (provider: Preferences['provider']) => {
    setSecret(''); setFilter(''); fail(false); autoActivate.current = '';
    const language = provider === 'apple' ? appleLocales.find(l => l === navigator.language) || appleLocales[0] || '' : provider === 'device' ? navigator.language :
      provider === 'local' && model ? effectiveSpeechLanguage(model, 'auto') : 'auto';
    save({ provider, configured: false, autoSetup: false, language, translate: false });
  };
  const prepare = async () => {
    wait(true); fail(false);
    try {
      const ok = p.provider === 'apple' ? await window.papilotDesktop?.appleSpeech?.('prepare', p.language) : await prepareDevice(p.language);
      if (!ok) throw new Error();
      save({ configured: true });
    } catch { fail(true); }
    finally { wait(false); }
  };
  const eligible = agents.filter(opt => opt.value !== 'chatgpt' && opt.value !== 'collaboration' && opt.runtime?.supportsReadOnlyTasks !== false);
  const choices = eligible.flatMap(opt => shownModels(opt.runtime).map(item => ({ agent: opt.value, model: item.id, label: opt.label + ' · ' + item.name })));
  const toggle = (field: 'enabled' | 'cleanup' | 'translate' | 'streaming' | 'filterSilence' | 'fillers', label: string, detail?: string) =>
    <Row label={label} detail={detail}><input type="checkbox" role="switch" className="switch" aria-label={label} checked={p[field]} onChange={e => save({ [field]: e.target.checked })}/></Row>;
  const action = (label: string, op: string, target?: string) => <button type="button" className="button secondary compact" disabled={pending} onClick={() => void manage(op, target)}>{label}</button>;
  const supported = canRecord();
  const deviceLabel = p.provider === 'apple' ? 'Apple Speech' : t('On this device');
  return <div className="settings-page voice-settings">
    <section><div className="settings-card">
      {toggle('enabled', t('Voice input'), t('Dictate into tasks and PDF notes. Stop to review, or send while recording.'))}
      {p.enabled && <>
        {!supported && <p role="alert">{t('Microphone access requires HTTPS or localhost and a supported browser.')}</p>}
        <Row label={t('Transcribe with')} detail={native ? t('Audio stays on this device.') : local ? t('Audio is processed on the workspace computer and discarded.') : t('Audio goes through the workspace computer to {provider}.', { provider: providers[p.provider as VoiceCloud] })}>
          <select aria-label={t('Transcribe with')} disabled={pending} value={p.provider} onChange={e => changeProvider(e.target.value as Preferences['provider'])}>
            <option value="local">{t('Workspace computer')}</option>
            {!!appleLocales.length && <option value="apple">Apple Speech</option>}
            {deviceSupported() && <option value="device">{t('On this device')}</option>}
            {native && !(p.provider === 'apple' ? appleLocales.length : deviceSupported()) && <option disabled value={p.provider}>{deviceLabel} · {t('Unavailable')}</option>}
            {Object.entries(providers).map(([key, name]) => <option key={key} value={key}>{name}</option>)}
          </select>
        </Row>
        {!status && !failure && <p role="status">{t('Loading…')}</p>}
        {status && local && (!status.supported ? <p>{t('Local transcription is unavailable on this computer.')}</p> : <>
          <Row label={t('Model')} detail={model ? [model.license, model.linked && t('Linked'), badge(model.id)].filter(Boolean).join(' · ') : ''}>
            <select aria-label={t('Model')} disabled={pending} value={p.model} onChange={e => choose(status.models.find(m => m.id === e.target.value)!)}>
              {status.models.map(m => <option key={m.id} value={m.id}>{m.name} · {Math.ceil(m.size / 1048576)} MiB{m.installed ? ' ✓' : ''}</option>)}
            </select>
          </Row>
          <div className="voice-test">
            <button type="button" className="link-button" aria-expanded={compare} onClick={() => showComparison(!compare)}>{t('Compare models')}</button>
            {download ? <>
              <span>{status.models.find(m => m.id === download.id)?.name}</span>
              <progress aria-label={t('Download model')} max={download.total} value={download.bytes}/>
              <span>{speechModelDownloadPercent(download.bytes, download.total)}%</span>
              {action(t('Cancel'), 'cancel', download.id)}
            </> : model?.installed ? <>
              {status.loaded === model.id && action(t('Unload now'), 'unload')}
              {status.local && action(t('Remove'), 'remove')}
              {usable && !p.configured && <button type="button" className="button primary compact" onClick={() => save({ configured: true, autoSetup: false })}>{t('Use for dictation')}</button>}
            </> : <>
              {status.local && <button type="button" className="link-button" onClick={() => link(!showSource)}>{t('Use existing')}</button>}
              {action(t('Download model'), 'download')}
            </>}
          </div>
          {status.local && showSource && !model?.installed && !download && <div className="voice-test">
            <input placeholder={t('Model file or folder')} aria-label={t('Model file or folder')} value={source} onChange={event => setSource(event.target.value)}/>
            {window.papilotDesktop?.chooseSpeechModel && <button type="button" className="link-button" onClick={async () => {
              const file = await window.papilotDesktop?.chooseSpeechModel?.();
              if (file) setSource(file);
            }}>{t('Browse')}</button>}
            <button type="button" className="button secondary compact" disabled={!source.trim() || pending} onClick={() => void manage('link')}>{t('Use existing')}</button>
          </div>}
          {status.failed === p.model && <p role="alert">{t('Model download failed. Try again.')}</p>}
          {compare && <>
            <Row label={t('Filter by language')}>
              <select aria-label={t('Filter by language')} value={filter} onChange={e => setFilter(e.target.value)}>
                <option value="">{t('All languages')}</option>
                {languages.map(l => <option key={l} value={l}>{names.of(l) || l}</option>)}
              </select>
            </Row>
            <div className="voice-models">
              {byLanguage.map(m => {
                const wait = m.benchmark?.secondsPer30s[tier], quality = m.benchmark?.accuracy[filter || (p.language === 'auto' ? locale().split('-')[0] : p.language)];
                return <button type="button" key={m.id} onClick={() => choose(m)} disabled={pending} aria-pressed={m.id === p.model}>
                  <span>{m.name}{m.installed ? ' ✓' : ''}<small>{badge(m.id)}</small></span>
                  <small>{[Math.ceil(m.size / 1048576) + ' MiB', quality?.grade, wait != null && wait.toFixed(1) + ' s / 30 s', m.supportsStreaming && t('Streaming transcription')].filter(Boolean).join(' · ')}</small>
                </button>;
              })}
            </div>
          </>}
        </>)}

        {status && !local && !native && <>
          {status.local ? <form className="voice-test" onSubmit={e => { e.preventDefault(); if (secret.trim()) void manage('key', p.provider, secret.trim()); }}>
            <label htmlFor={id}>{t('API key')}</label>
            <input id={id} type="password" autoComplete="off" value={secret} onChange={e => setSecret(e.target.value)}/>
            <button type="submit" className="button secondary compact" disabled={!secret.trim() || pending}>{t('Save')}</button>
            {usable && <button type="button" className="button secondary compact" disabled={pending} onClick={() => void manage('key', p.provider, '')}>{t('Remove')}</button>}
          </form> : !usable && <p>{t('Add an API key on the workspace computer.')}</p>}
          {status.local && <p>{t('Use env:NAME to reference an environment variable. Pasted keys are saved as plain text.')}</p>}
          {p.provider === 'openrouter' && <RouterSettings local={status.local} refresh={refresh}/>}
        </>}
        {!native && !local && usable && !p.configured && <div className="voice-test"><button type="button" className="button primary compact" onClick={() => save({ configured: true })}>{t('Use for dictation')}</button></div>}
        {failure && <p role="alert">{t('Could not update voice settings.')} <button type="button" className="link-button" onClick={() => void refresh()}>{t('Retry')}</button></p>}
        <Row label={t('Language')}>
          <select aria-label={t('Language')} value={local && model ? effectiveSpeechLanguage(model, p.language) : p.language} onChange={e => save({ language: e.target.value, ...(native && { configured: false }) })}>
            {!native && (!local || model?.supportsLanguageDetection) && <option value="auto">{t('Auto')}</option>}
            {langs?.map(l => <option key={l} value={l}>{names.of(l) || l}</option>)}
          </select>
        </Row>
        {native && !p.configured && <div className="voice-test">
          <button type="button" className="button primary compact" disabled={pending || !(p.provider === 'apple' ? appleLocales.length : deviceSupported())} onClick={() => void prepare()}>{t('Use for dictation')}</button>
        </div>}
        {local && model?.supportsTranslation && toggle('translate', t('Translate to English'))}
        {toggle('cleanup', t('Clean up transcripts'), t('Send the transcript and surrounding draft to the cleanup model.'))}
        {p.cleanup && <>
          <Row label={t('Cleanup model')}>
            <select aria-label={t('Cleanup model')} value={p.choice ? JSON.stringify([p.choice.agent, p.choice.model]) : ''} onChange={e => {
              const selected = choices.find(c => JSON.stringify([c.agent, c.model]) === e.target.value);
              save({ choice: selected ? { agent: selected.agent, model: selected.model, effort: null } : null });
            }}>
              <option value="">{t('Background model')}</option>
              {choices.map(c => <option key={JSON.stringify([c.agent, c.model])} value={JSON.stringify([c.agent, c.model])}>{c.label}</option>)}
            </select>
          </Row>
          <Row label={t('Correction cue')}><input aria-label={t('Correction cue')} value={p.cue} onChange={e => save({ cue: e.target.value })}/></Row>
          <label className="voice-field">{t('Cleanup instructions')}<textarea rows={2} value={p.instructions} onChange={e => save({ instructions: e.target.value })}/></label>
        </>}
      </>}
    </div></section>
    {p.enabled && <>
      <section><h3 className="settings-section-title">{t('Dictionary')}</h3><div className="settings-card">
        <label className="voice-field">{t('One term per line. Separate alternate spellings with |.')}<textarea rows={3} placeholder="LaTeX | lay tech" value={p.dictionary} onChange={e => save({ dictionary: e.target.value })}/></label>
        {project && <label className="voice-field">{t('Project dictionary')}<textarea rows={2} value={projectWords} onChange={e => setProjectWords(e.target.value)}/></label>}
      </div></section>
      <details open={advanced} onToggle={e => setAdvanced(e.currentTarget.open)}><summary>{t('Advanced')}</summary><div className="settings-card">
        <Row label={t('Dictation shortcut')}>
          <DictationKey/>
          <select aria-label={t('Dictation shortcut')} value={p.shortcut} onChange={e => save({ shortcut: e.target.value as Preferences['shortcut'] })}>
            <option value="auto">{t('Auto')}</option><option value="hold">{t('Hold')}</option><option value="toggle">{t('Toggle')}</option>
          </select>
        </Row>
        {!local && p.provider === 'xai' && toggle('filterSilence', t('Filter silence'))}
        {local && <>
          <Row label={t('Hardware')}><select aria-label={t('Hardware')} value={p.acceleration} onChange={e => save({ acceleration: e.target.value as Preferences['acceleration'] })}><option value="auto">{t('Auto')}</option><option value="cpu">CPU</option>{status?.devices?.map(d => <option key={d.id} value={d.id}>{d.name}</option>)}</select></Row>
          <Row label={t('Unload when idle')}><select aria-label={t('Unload when idle')} value={p.unload} onChange={e => save({ unload: Number(e.target.value) })}>
            <option value={0}>{t('Immediately')}</option>{[1, 5, 15].map(n => <option key={n} value={n * 60}>{n} min</option>)}
          </select></Row>
          {toggle('streaming', t('Streaming transcription'))}
          {toggle('filterSilence', t('Filter silence'))}
        </>}
        {p.provider !== 'apple' && toggle('fillers', t('Remove filler words'))}
        {advanced && supported && <TestMicrophone key={p.grant + p.provider + p.model + p.language} model={!!usable}/>}
      </div></details>
    </>}
  </div>;
}
