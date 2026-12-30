import { createContext, useContext, useLayoutEffect, useRef, useState, type ReactNode, type RefObject } from 'react';
import { flushSync } from 'react-dom';
import { t } from '../i18n.ts';
import { Icon } from '../icons.tsx';
import { browserStorage } from '../storage.ts';
import { insertTranscript } from './draft.ts';
import { Recording, preferences, type Preferences, type RecordingState, type VoiceApi } from './session.ts';
import './voice.css';

interface VoiceContextValue {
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
export function VoiceProvider({ api, environment, project, open, children }: {
  api?: VoiceApi; environment: string; project: string; open: () => void; children: ReactNode;
}) {
  const key = 'papilot:voice:' + environment, dictionary = key + ':project:' + project;
  const [, refresh] = useState(0);
  const prefs = preferences(key);
  const write = (key: string, value: string) => { browserStorage.setItem(key, value); refresh(n => n + 1); };
  const value = api ? {
    api, prefs, open, project, scope: dictionary, projectWords: browserStorage.getItem(dictionary) || '',
    save: (patch: Partial<Preferences>) => write(key, JSON.stringify({ ...preferences(key), ...patch })),
    setProjectWords: (words: string) => write(dictionary, words),
  } : null;
  return <Voice value={value}>{children}</Voice>;
}

export const canRecord = () => window.isSecureContext && typeof navigator.mediaDevices?.getUserMedia === 'function' && typeof AudioWorkletNode !== 'undefined' && typeof AudioContext !== 'undefined';
let active: (() => void) | undefined;
const selection = (el: HTMLTextAreaElement) => ({ value: el.value, selectionStart: el.selectionStart, selectionEnd: el.selectionEnd });
const bars = Array.from({ length: 24 }, (_, i) => <i key={i}/>);
export function useDictation(input: RefObject<HTMLTextAreaElement | null>, owner: string, disabled: boolean, edit: (text: string) => void, send: () => void) {
  const voice = useContext(Voice);
  const available = Boolean(voice?.prefs.enabled && !disabled);
  const [state, set] = useState<RecordingState | null>(null);
  const [notice, warn] = useState('');
  const current = useRef<Recording | null>(null), wave = useRef<HTMLSpanElement>(null);
  const requested = useRef<{ value: string; revision: number } | null>(null);
  const revision = useRef(0);
  const composing = useRef(false);
  const afterComposition = useRef<(() => void) | null>(null);
  const handlers = useRef({ send, edit });
  useLayoutEffect(() => { handlers.current = { send, edit }; });
  const release = () => {
    if (!current.current) return;
    afterComposition.current = null;
    current.current.cancel();
    current.current = null;
    active = undefined;
  };
  function cancel() { release(); set(null); warn(''); }
  useLayoutEffect(() => {
    set(null); warn('');
    return release;
  }, [owner, available, voice?.scope, voice?.prefs.provider]);
  function start() {
    const el = input.current;
    if (!voice || !available || !el || !el.isConnected || el.readOnly) return;
    if (!voice.prefs.configured || !canRecord()) { voice.open(); return; }
    active?.();
    warn('');
    requested.current = null;
    const initial = selection(el);
    const levels = new Float32Array(24);
    const session = current.current = new Recording(voice.api, voice.prefs, voice.projectWords,
      next => {
        set(next);
        if (next.phase === 'microphone' || next.phase === 'silent') release();
      },
      level => {
        levels.copyWithin(0, 1);
        levels[23] = level;
        wave.current?.querySelectorAll('i').forEach((bar, i) => bar.style.setProperty('--level', String(levels[i])));
      },
      function insert(text, submit, failed) {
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
      });
    active = cancel;
    void session.start();
  }

  const toggle = () => { if (current.current) void current.current.finish(); else start(); };
  const toggleRef = useRef(toggle);
  useLayoutEffect(() => { toggleRef.current = toggle; });
  useLayoutEffect(() => {
    const field = input.current, view = field?.ownerDocument.defaultView;
    if (!available || !field || !view) return;
    let down: number | undefined;
    const releaseKey = (event?: KeyboardEvent) => {
      if (down === undefined || (event && !['KeyD', 'MetaLeft', 'MetaRight', 'ControlLeft', 'ControlRight', 'ShiftLeft', 'ShiftRight'].includes(event.code))) return;
      const elapsed = performance.now() - down;
      down = undefined;
      if (voice?.prefs.shortcut === 'hold' || (voice?.prefs.shortcut === 'auto' && elapsed >= 300)) void current.current?.finish();
    };
    const blur = () => releaseKey();
    const keyDown = (e: KeyboardEvent) => {
      if (e.defaultPrevented || e.isComposing || e.keyCode === 229) return;
      if (e.key === 'Escape' && current.current) {
        e.preventDefault(); e.stopImmediatePropagation(); cancel(); return;
      }
      if (e.target !== field || e.code !== 'KeyD' || !e.shiftKey || !(e.metaKey || e.ctrlKey) || e.altKey) return;
      e.preventDefault(); e.stopImmediatePropagation();
      if (e.repeat) return;
      if (!current.current) down = performance.now();
      toggleRef.current();
    };
    const hide = () => { if (current.current) cancel(); };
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
      composing.current = false;
      field.removeEventListener('compositionstart', compose);
      field.removeEventListener('compositionend', commit);
      field.removeEventListener('input', changed);
      view.removeEventListener('keydown', keyDown, true);
      view.removeEventListener('keyup', releaseKey, true);
      view.removeEventListener('blur', blur);
      view.removeEventListener('pagehide', hide);
    };
  }, [available, owner, voice?.prefs.shortcut]);
  const phase = state?.phase, recording = phase === 'recording';
  const busy = !!phase && phase !== 'microphone' && phase !== 'silent';
  useLayoutEffect(() => {
    const field = input.current;
    if (!busy || !field) return;
    const doc = field.ownerDocument;
    const check = () => {
      if (!field.isConnected || !field.getClientRects().length || field.closest('[inert],[hidden]') ||
        doc.hidden || Array.from(doc.querySelectorAll('dialog:modal')).some(dialog => !dialog.contains(field))) cancel();
    };
    const observer = new ResizeObserver(check);
    observer.observe(field);
    const modal = new MutationObserver(check);
    modal.observe(doc, { subtree: true, attributeFilter: ['open'] });
    doc.addEventListener('visibilitychange', check);
    return () => { observer.disconnect(); modal.disconnect(); doc.removeEventListener('visibilitychange', check); };
  }, [busy]);
  const label = recording ? t('Stop dictation') : busy ? t('Cancel dictation') : t('Start dictation');
  const busyMessage = phase === 'starting' ? t('Starting microphone…') : phase === 'cleanup' ? t('Cleaning up…') : t('Transcribing…');
  const error = phase === 'retry' ? t('Transcription failed.') : phase === 'microphone' ? t('Check microphone access and try again.') : phase === 'silent' ? t('No speech detected.') : notice;
  const button = (name: string, icon: string, action: () => void) => <button type="button" className="icon-button voice-button" title={name} aria-label={name}
    onPointerDown={e => e.preventDefault()} onClick={action}><Icon name={icon} size={16}/></button>;
  return {
    busy, recording, cancel, blocked: () => Boolean(current.current),
    finishAndSend: () => {
      if (recording && input.current && !requested.current) {
        requested.current = { value: input.current.value, revision: revision.current };
        void current.current?.finish(true);
      }
    },
    button: available && <button type="button" data-voice={phase || 'idle'} className="icon-button voice-button" aria-label={label} title={label + (busy && !recording ? ' (Esc)' : ' (Ctrl/⌘+Shift+D)')}
      onPointerDown={e => e.preventDefault()} onClick={() => busy && !recording ? cancel() : toggle()}>
      {busy && !recording && !error ? <span className="spinner" aria-hidden="true"/> : <Icon name={recording ? 'stop' : busy ? 'close' : 'microphone'} size={16}/>}
    </button>,
    status: available && (state || notice) && <div className="voice-line" data-voice-phase={phase}>
      {recording && <span ref={wave} className="voice-wave" aria-hidden="true">{bars}</span>}
      <span role="status" className={recording ? 'sr-only' : undefined}>{error || (recording ? t('Recording') : busyMessage)}</span>
      {state?.preview && <span className="voice-preview" title={state.preview}>{state.preview}</span>}
      {phase === 'retry' && <button type="button" className="link-button" onClick={() => current.current?.retry()}>{t('Retry')}</button>}
      {phase === 'cleanup' && <button type="button" className="link-button" onClick={() => current.current?.skip()}>{t('Skip')}</button>}
      {error && button(t('Voice input'), 'settings', () => { cancel(); voice?.open(); })}
      {recording && button(t('Cancel dictation'), 'close', cancel)}
      {error && !busy && button(t('Dismiss'), 'close', cancel)}
    </div>,
  };
}
