import { createContext, useContext, useLayoutEffect, useRef, useState, type ReactNode, type RefObject } from 'react';
import type { ComposerDraft } from '../composer.ts';
import { flushSync } from 'react-dom';
import type { VoiceStatus } from '../../shared.ts';
import { bindingLabel, keyBinding } from '../shortcuts.ts';
import { chooseSetupSpeechModel, effectiveSpeechLanguage, speechModelDownloadPercent } from './recommendations.ts';
import { locale, t } from '../i18n.ts';
import { Icon } from '../icons.tsx';
import { browserStorage, storageKey } from '../storage.ts';
import { deviceSupported, prepareDevice } from './device.ts';
import { getActiveEnvironmentId } from '../api.ts';
import { insertTranscript } from './draft.ts';
import { microphoneEntryKey, preferMicrophone, rememberMicrophones } from './microphoneOrder.ts';
import { Recording, microphones, preferences, savePreferences, shortcutBinding, type Preferences, type RecordingState, type VoiceApi } from './session.ts';
import './voice.css';

// The workspace owns task drafts after a tab change. PDF notes and queued edits
// are transient editors and must stop when their editor closes.
export interface VoiceDraft {
  task?: { id: string; composer: ComposerDraft };
  label: string;
  edit: (change: (current: string) => string) => void;
}
interface Retained {
  exists: () => boolean;
  session: Recording;
  label: string;
  phase: RecordingState['phase'];
  wave: RefObject<HTMLSpanElement | null>;
  cancel: () => void;
}
interface VoiceContextValue {
  registered: (task: NonNullable<VoiceDraft['task']>) => boolean;
  retain: (value: Retained | null) => void;
  api: VoiceApi;
  prefs: Preferences;
  save: (change: Partial<Preferences>) => void;
  project: string;
  projectWords: string;
  setProjectWords: (words: string) => void;
  scope: string;
  open: () => void;
}
export const Voice = createContext<VoiceContextValue | null>(null);
export function VoiceProvider({ api, environment, project, registered, open, children }: {
  registered: VoiceContextValue['registered'];
  api?: VoiceApi; environment: string; project: string; open: () => void; children: ReactNode;
}) {
  const key = 'papilot:voice:' + environment, dictionary = key + ':project:' + project;
  const [, refresh] = useState(0);
  const prefs = preferences(key);
  const [retained, retain] = useState<Retained | null>(null);
  useLayoutEffect(() => {
    if (retained && !retained.exists()) retained.cancel();
  });
  useLayoutEffect(() => () => active?.(), [dictionary, prefs.grant, !!api]);
  useLayoutEffect(() => {
    if (!retained) return;
    const { cancel } = retained;
    const escape = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.isComposing) return;
      event.preventDefault(); event.stopImmediatePropagation(); cancel();
    };
    const hidden = () => { if (document.hidden || document.querySelector('dialog:modal')) cancel(); };
    const observer = new MutationObserver(hidden);
    observer.observe(document, { subtree: true, attributeFilter: ['open'] });
    document.addEventListener('visibilitychange', hidden);
    window.addEventListener('keydown', escape, true);
    window.addEventListener('pagehide', cancel);
    hidden();
    return () => {
      observer.disconnect();
      document.removeEventListener('visibilitychange', hidden);
      window.removeEventListener('keydown', escape, true);
      window.removeEventListener('pagehide', cancel);
    };
  }, [retained?.session]);
  useLayoutEffect(() => {
    const changed = (event: StorageEvent) => {
      if (event.key === null || event.key === storageKey(key)) refresh(n => n + 1);
    };
    window.addEventListener('storage', changed);
    return () => window.removeEventListener('storage', changed);
  }, [key]);
  const write = (key: string, value: string) => { browserStorage.setItem(key, value); refresh(n => n + 1); };
  const value = api ? {
    api, prefs, open, project, retain, registered, scope: dictionary, projectWords: browserStorage.getItem(dictionary) || '',
    save: (patch: Partial<Preferences>) => { savePreferences(key, prefs, patch); refresh(n => n + 1); },
    setProjectWords: (words: string) => write(dictionary, words),
  } : null;
  return <Voice value={value}>{children}
    {retained && <div className="voice-line voice-global" data-voice-phase={retained.phase}>
      {retained.phase === 'recording' && <span className="voice-dot" aria-hidden="true"/>}
      <span className="voice-preview" title={retained.label}>{retained.label}</span>
      {retained.phase === 'recording' && <>
        <span ref={retained.wave} className="voice-wave" aria-hidden="true">{bars}</span>
        <button type="button" data-voice="recording" className="icon-button voice-button" aria-label={t('Stop dictation')} onClick={() => void retained.session.finish()}><Icon name="stop" size={14}/></button>
      </>}
      <span role="status" className={retained.phase === 'recording' ? 'sr-only' : undefined}>
        {retained.phase === 'recording' ? t('Recording') : retained.phase === 'retry' ? t('Transcription failed.') :
          retained.phase === 'cleanup' ? t('Cleaning up…') : t('Transcribing…')}
      </span>
      {retained.phase === 'retry' && <button type="button" className="link-button" onClick={() => retained.session.retry()}>{t('Retry')}</button>}
      {retained.phase === 'cleanup' && <button type="button" className="link-button" onClick={() => retained.session.skip()}>{t('Skip')}</button>}
      <button type="button" className="icon-button voice-button" aria-label={t('Cancel dictation')} onClick={retained.cancel}><Icon name="close" size={14}/></button>
    </div>}
  </Voice>;
}

export const canRecord = () => window.isSecureContext && typeof navigator.mediaDevices?.getUserMedia === 'function' && typeof AudioWorkletNode !== 'undefined' && typeof AudioContext !== 'undefined';
let active: (() => void) | undefined;
const selection = (el: HTMLTextAreaElement) => ({ value: el.value, selectionStart: el.selectionStart, selectionEnd: el.selectionEnd });
const bars = Array.from({ length: 24 }, (_, i) => <i key={i}/>);
export function useDictation(input: RefObject<HTMLTextAreaElement | null>, owner: string, disabled: boolean, edit: (text: string) => void, send: () => void, draft?: VoiceDraft) {
  const voice = useContext(Voice);
  const available = Boolean(voice?.prefs.enabled && !disabled);
  const [state, set] = useState<RecordingState | null>(null);
  const [offer, present] = useState<{ models: VoiceStatus['models']; id: string }>();
  const [devices, list] = useState<MediaDeviceInfo[]>([]);
  const [notice, warn] = useState('');
  const current = useRef<Recording | null>(null), wave = useRef<HTMLSpanElement>(null);
  const setup = useRef<AbortController | null>(null);
  const requested = useRef<{ value: string; revision: number } | null>(null);
  const revision = useRef(0);
  const composing = useRef(false);
  const held = useRef(false);
  const afterComposition = useRef<(() => void) | null>(null);
  const handlers = useRef({ send, edit });
  useLayoutEffect(() => { handlers.current = { send, edit }; });
  const detach = useRef<(() => void) | null>(null);
  const release = () => {
    detach.current = null;
    if (setup.current) {
      setup.current.abort();
      setup.current = null;
      active = undefined;
    }
    if (!current.current) return;
    afterComposition.current = null;
    current.current.cancel();
    current.current = null;
    active = undefined;
  };
  function cancel() { release(); present(undefined); set(null); warn(''); }
  useLayoutEffect(() => {
    present(undefined); set(null); warn('');
    return () => { if (detach.current) detach.current(); else release(); };
  }, [owner, available, voice?.scope, voice?.prefs.provider]);
  useLayoutEffect(() => {
    if (current.current || setup.current) cancel();
  }, [voice?.prefs.grant]);
  function prewarm() {
    if (!voice || !available) return;
    const { configured, model, unload, acceleration, provider } = voice.prefs;
    if (provider !== 'local' || !configured || !unload || active) return;
    void voice.api('/voice/manage', { action: 'prewarm', id: model, acceleration, unload }).catch(() => {});
  }

  // First use can download a model on the computer the user is sitting at.
  // A network host always needs an explicit destination decision in Settings.
  async function prepare(confirmed?: string) {
    if (!voice) return;
    active?.();
    active = cancel;
    const controller = setup.current = new AbortController(), { signal } = controller;
    const { api, prefs, save } = voice;
    const complete = () => { setup.current = null; active = undefined; set(null); };
    warn('');
    set({ phase: 'setup' });
    try {
      if (/Android|iPhone|iPad|iPod/.test(navigator.userAgent) && deviceSupported()) {
        const language = navigator.language;
        const ready = await prepareDevice(language, false).catch(() => false);
        if (signal.aborted) return;
        if (ready) {
          complete();
          save({ provider: 'device', language, configured: true, autoSetup: false });
          warn('ready');
          return;
        }
        complete();
        save({ provider: 'device', language, configured: false, autoSetup: false });
        voice.open();
        return;
      }
      const load = () => api<VoiceStatus>('/voice', undefined, signal);
      let status = await load();
      if (signal.aborted) return;
      if (!status.local || !status.supported) { complete(); voice.open(); return; }
      const pick = chooseSetupSpeechModel(status.models, { selectedModelId: prefs.model, intent: prefs.language,
        preferred: [locale().split('-')[0], ...navigator.languages.map(lang => lang.split('-')[0])], benchmarkTier: status.tier });
      const model = confirmed ? status.models.find(item => item.id === confirmed) : pick?.model ?? status.models.find(item => item.id === prefs.model);
      if (!model) { complete(); voice.open(); return; }
      if (!confirmed && !model.installed && !status.download) {
        present({ models: status.models, id: model.id });
        return;
      }
      if (!model.installed) {
        if (!status.download) {
          const environment = getActiveEnvironmentId();
          const response = await api<{ failure?: string }>('/voice/manage', { action: 'download', id: model.id });
          if (response.failure) throw new Error('download');
          const stop = () => {
            if (getActiveEnvironmentId() === environment) void api('/voice/manage', { action: 'cancel', id: model.id }).catch(() => {});
          };
          if (signal.aborted) { stop(); return; }
          signal.addEventListener('abort', stop, { once: true });
          status = await load();
        }
        while (!signal.aborted && status.download?.id === model.id) {
          set({ phase: 'setup', preview: model.name + ' · ' + speechModelDownloadPercent(status.download.bytes, status.download.total) + '%' });
          await new Promise(resolve => setTimeout(resolve, 600));
          if (signal.aborted) return;
          status = await load();
        }
        if (signal.aborted) return;
        if (!status.models.find(item => item.id === model.id)?.installed) throw new Error('download');
      }
      const devices = await navigator.mediaDevices.enumerateDevices().catch(() => []);
      if (signal.aborted) return;
      list(devices.filter(device => device.kind === 'audioinput'));
      complete();
      save({ model: model.id, configured: true, autoSetup: false, language: effectiveSpeechLanguage(model, prefs.language) });
      warn('ready');
    } catch {
      if (!signal.aborted) { complete(); warn(t('Model download failed. Try again.')); }
    }
  }
  function start() {
    const el = input.current;
    if (!voice || !available || !el || !el.isConnected || el.readOnly) return;
    if (!canRecord()) { voice.open(); return; }
    if (!voice.prefs.configured) {
      if (voice.prefs.autoSetup && voice.prefs.provider === 'local') void prepare();
      else voice.open();
      return;
    }
    active?.();
    warn('');
    requested.current = null;
    const initial = selection(el);
    const exists = () => !draft?.task || voice.registered(draft.task);
    const levels = new Float32Array(24);
    let last: RecordingState['phase'] = 'starting';
    let away: Retained | undefined;
    const session = current.current = new Recording(voice.api, voice.prefs, voice.projectWords,
      next => {
        last = next.phase;
        if (away) {
          if (last === 'microphone' || last === 'silent') away.cancel();
          else voice.retain({ ...away, phase: last });
          return;
        }
        set(next);
        if (next.phase === 'microphone' || next.phase === 'silent') release();
      },
      level => {
        levels.copyWithin(0, 1);
        levels[23] = level;
        (away ? away.wave.current : wave.current)?.querySelectorAll('i').forEach((bar, i) => bar.style.setProperty('--level', String(levels[i])));
      },
      function insert(text, submit, failed) {
        if (!exists()) { if (away) away.cancel(); else cancel(); return; }
        if (away && draft) {
          draft.edit(value => {
            const at = value === initial.value ? initial : { value, selectionStart: value.length, selectionEnd: value.length };
            return insertTranscript(initial, at, text).value;
          });
          away.cancel();
          return;
        }
        if (current.current !== session || input.current !== el || !el.isConnected || el.readOnly) return;
        if (composing.current) {
          afterComposition.current = () => insert(text, false, failed);
          return;
        }
        const focused = el.ownerDocument.activeElement;
        const keepFocus = !focused || focused === el || focused === el.ownerDocument.body || focused.closest('.voice-button,.voice-line,button.send-button');
        const sendRequested = submit && keepFocus && requested.current?.value === el.value && requested.current.revision === revision.current;
        const next = insertTranscript(initial, selection(el), text);
        active = undefined;
        detach.current = null;
        current.current = null;
        flushSync(() => {
          set(null);
          if (failed) warn(t('Cleanup failed. Inserted the original transcript.'));
          handlers.current.edit(next.value);
        });
        if (input.current !== el || !el.isConnected || el.value !== next.value) return;
        if (sendRequested) handlers.current.send();
        else if (keepFocus) {
          el.focus({ preventScroll: true });
          el.setSelectionRange(next.caret, next.caret);
        }
      }, { text: initial.value, selection: { start: initial.selectionStart, end: initial.selectionEnd } });
    active = cancel;
    if (draft) detach.current = () => {
      if (!exists() || composing.current || afterComposition.current || last === 'starting' || !session.authorized() ||
          el.ownerDocument !== document || document.hidden || document.querySelector('dialog:modal')) { cancel(); return; }
      detach.current = null;
      current.current = null;
      const discard = () => {
        if (active !== discard) return;
        active = undefined;
        session.cancel();
        voice.retain(null);
      };
      active = discard;
      away = { exists, session, phase: last, label: draft.label, wave: { current: null }, cancel: discard };
      set(null);
      voice.retain(away);
      if (held.current) { held.current = false; void session.finish(); }
    };
    void session.start();
  }

  const toggle = () => { if (current.current) void current.current.finish(); else start(); };
  const toggleRef = useRef(toggle);
  useLayoutEffect(() => { toggleRef.current = toggle; });
  useLayoutEffect(() => {
    const field = input.current, view = field?.ownerDocument.defaultView;
    if (!available || !field || !view) return;
    let down: number | undefined, trigger = '';
    const releaseKey = (event?: KeyboardEvent) => {
      if (down === undefined || (event && ![trigger, 'MetaLeft', 'MetaRight', 'ControlLeft', 'ControlRight', 'ShiftLeft', 'ShiftRight', 'AltLeft', 'AltRight'].includes(event.code))) return;
      const elapsed = performance.now() - down;
      down = undefined;
      held.current = false;
      if (voice?.prefs.shortcut === 'hold' || (voice?.prefs.shortcut === 'auto' && elapsed >= 300)) void current.current?.finish();
    };
    const blur = () => releaseKey();
    const keyDown = (e: KeyboardEvent) => {
      if (e.defaultPrevented || e.isComposing || e.keyCode === 229) return;
      if (e.key === 'Escape' && (current.current || setup.current)) {
        e.preventDefault(); e.stopImmediatePropagation(); cancel(); return;
      }
      if (e.target !== field || !voice || keyBinding(e) !== shortcutBinding(voice.prefs)) return;
      e.preventDefault(); e.stopImmediatePropagation();
      if (e.repeat || setup.current) return;
      trigger = e.code;
      if (!current.current) {
        down = performance.now();
        held.current = voice.prefs.shortcut !== 'toggle';
      }
      toggleRef.current();
    };
    const hide = () => { if (current.current || setup.current) cancel(); };
    const changed = () => { revision.current++; };
    const compose = () => { composing.current = true; revision.current++; };
    const commit = () => {
      composing.current = false;
      const deferred = afterComposition.current;
      afterComposition.current = null;
      if (deferred) view.setTimeout(deferred, 0);
    };
    field.addEventListener('compositionstart', compose);
    field.addEventListener('compositionend', commit);
    field.addEventListener('input', changed);
    view.addEventListener('keydown', keyDown, true);
    view.addEventListener('keyup', releaseKey, true);
    view.addEventListener('blur', blur);
    view.addEventListener('pagehide', hide);
    return () => {
      if (held.current) releaseKey();
      composing.current = false;
      field.removeEventListener('compositionstart', compose);
      field.removeEventListener('compositionend', commit);
      field.removeEventListener('input', changed);
      view.removeEventListener('keydown', keyDown, true);
      view.removeEventListener('keyup', releaseKey, true);
      view.removeEventListener('blur', blur);
      view.removeEventListener('pagehide', hide);
    };
  }, [available, owner, voice?.prefs.shortcut, voice?.prefs.binding]);
  const phase = state?.phase, recording = phase === 'recording';
  const busy = !!phase && phase !== 'microphone' && phase !== 'silent';
  useLayoutEffect(() => {
    const field = input.current;
    if (!busy || !field) return;
    const doc = field.ownerDocument;
    const check = () => {
      if (doc.hidden || Array.from(doc.querySelectorAll('dialog:modal')).some(dialog => !dialog.contains(field))) cancel();
      else if (!field.isConnected || !field.getClientRects().length || field.closest('[inert],[hidden]')) {
        if (detach.current) detach.current(); else cancel();
      }
    };
    const observer = new ResizeObserver(check);
    observer.observe(field);
    const modal = new MutationObserver(check);
    modal.observe(doc, { subtree: true, attributeFilter: ['open'] });
    doc.addEventListener('visibilitychange', check);
    return () => { observer.disconnect(); modal.disconnect(); doc.removeEventListener('visibilitychange', check); };
  }, [busy]);
  const selected = offer?.models.find(model => model.id === offer.id);
  const ready = notice === 'ready';
  const inputs = ready && voice ? rememberMicrophones(microphones(voice.prefs), devices) : [];
  const label = recording ? t('Stop dictation') : busy ? t('Cancel dictation') : t('Start dictation');
  const busyMessage = phase === 'setup' ? t('Preparing dictation…') : phase === 'starting' ? t('Starting microphone…') : phase === 'cleanup' ? t('Cleaning up…') : t('Transcribing…');
  const error = phase === 'retry' ? t('Transcription failed.') : phase === 'microphone' ? t('Check microphone access and try again.') : phase === 'silent' ? t('No speech detected.') : ready ? t('Model ready. Press the microphone to record.') : notice;
  const button = (name: string, icon: string, action: () => void) => <button type="button" className="icon-button voice-button" title={name} aria-label={name}
    onPointerDown={e => e.preventDefault()} onClick={action}><Icon name={icon} size={14}/></button>;
  return {
    busy, recording, cancel, blocked: () => Boolean(current.current || setup.current),
    finishAndSend: () => {
      if (recording && input.current && !requested.current) {
        requested.current = { value: input.current.value, revision: revision.current };
        void current.current?.finish(true);
      }
    },
    button: available && <button type="button" data-voice={phase || 'idle'} className="icon-button voice-button" aria-label={label} title={label + (busy && !recording ? ' (Esc)' : ' (' + bindingLabel(shortcutBinding(voice!.prefs)) + ')')} onMouseEnter={prewarm} onFocus={prewarm}
      onPointerDown={e => e.preventDefault()} onClick={() => busy && !recording ? cancel() : toggle()}>
      {busy && !recording && !error && !offer ? <span className="spinner" aria-hidden="true"/> : <Icon name={recording ? 'stop' : busy ? 'close' : 'microphone'} size={recording ? 14 : 16}/>}
    </button>,
    status: available && (state || notice) && (offer && selected ? <div className="voice-setup voice-settings">
      <span>{t('Audio is processed on the workspace computer and discarded.')}</span>
      <select aria-label={t('Model')} value={offer.id} onChange={event => present({ ...offer, id: event.target.value })}>
        {offer.models.map(model => <option key={model.id} value={model.id}>{model.name} · {Math.ceil(model.size / 1048576)} MiB{model.installed ? ' ✓' : ''}</option>)}
      </select>
      <div className="voice-test">
        {button(t('Voice input'), 'settings', () => { cancel(); voice?.open(); })}
        <button type="button" className="button primary compact" onClick={() => void prepare(selected.id)}>{selected.installed ? t('Use for dictation') : t('Download model')}</button>
      </div>
    </div> : <>
      {recording && state?.preview && <div className="voice-transcript"><span className="voice-preview">{state.preview}</span></div>}
      <div className={'voice-line' + (ready ? ' voice-ready' : error && !notice ? ' voice-error' : '')} data-voice-phase={phase}>
      {recording && <span className="voice-dot" aria-hidden="true"/>}
      {recording && <span ref={wave} className="voice-wave" aria-hidden="true">{bars}</span>}
      <span role="status" className={recording ? 'sr-only' : undefined}>{error || (recording ? t('Recording') : busyMessage)}</span>
      {ready && voice && inputs.length > 1 && <select aria-label={t('Microphone')} value={microphoneEntryKey(inputs[0])} onChange={event => {
        const entry = inputs.find(item => microphoneEntryKey(item) === event.target.value);
        if (entry) voice.save({ voiceMicrophones: preferMicrophone(inputs, entry) });
      }}>
        {inputs.map(entry => <option key={microphoneEntryKey(entry)} value={microphoneEntryKey(entry)}>{entry.kind === 'default' ? t('System default') : entry.label}</option>)}
      </select>}
      {!recording && state?.preview && <span className="voice-preview" title={state.preview}>{state.preview}</span>}
      {phase === 'retry' && <button type="button" className="link-button" onClick={() => current.current?.retry()}>{t('Retry')}</button>}
      {phase === 'cleanup' && <button type="button" className="link-button" onClick={() => current.current?.skip()}>{t('Skip')}</button>}
      {(error || phase === 'setup') && button(t('Voice input'), 'settings', () => { cancel(); voice?.open(); })}
      {recording && button(t('Cancel dictation'), 'close', cancel)}
      {error && !busy && button(t('Dismiss'), 'close', cancel)}
    </div></>),
  };
}
