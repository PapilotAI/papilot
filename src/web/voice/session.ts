import type { VoiceOptions } from '../../shared.ts';
import type { QuickModel } from '../model-default-settings.tsx';
import { encodeSpeechWav } from '../../server/voice/wav.ts';
import { correctSpeech } from '../../server/voice/customWords.ts';
import { removeSpeechFillerWords } from '../../server/voice/fillerWords.ts';
import { listenOnDevice } from './device.ts';
import { microphoneOrder, type MicrophoneEntry } from './microphoneOrder.ts';
import { capture, maxSamples } from './capture.ts';
import { getActiveEnvironmentId } from '../api.ts';
import { browserStorage } from '../storage.ts';
import { locale } from '../i18n.ts';

export type VoiceApi = <T>(route: string, body?: unknown, signal?: AbortSignal) => Promise<T>;
export type Preferences = Omit<VoiceOptions, 'provider'> & {
  provider: VoiceOptions['provider'] | 'apple' | 'device';
  autoSetup: boolean;
  grant: string;
  voiceMicrophones: readonly MicrophoneEntry[];
  binding: string;
  cue: string;
  choice: QuickModel | null;
  enabled: boolean;
  configured: boolean;
  shortcut: 'auto' | 'hold' | 'toggle';
  device: string;
  streaming: boolean;
  cleanup: boolean;
  instructions: string;
  routerModel: string;
};
export const providers = { openai: 'OpenAI', xai: 'Grok', elevenlabs: 'ElevenLabs', openrouter: 'OpenRouter' };
export function preferences(key: string): Preferences {
  const defaults: Preferences = {
    provider: 'local', model: locale().startsWith('zh') ? 'handy-computer/Qwen3-ASR-0.6B-gguf' : 'handy-computer/whisper-small-gguf',
    language: 'auto', acceleration: 'auto', filterSilence: true, fillers: false, unload: 300, translate: false,
    enabled: true, configured: false, grant: '', autoSetup: true, cue: '', choice: null, binding: '', voiceMicrophones: [], shortcut: 'auto', device: '', streaming: true,
    dictionary: '', cleanup: false, instructions: '', routerModel: 'openai/gpt-4o-mini-transcribe',
  };
  try {
    const saved = JSON.parse(browserStorage.getItem(key) || '{}');
    return { ...defaults, ...saved, autoSetup: saved.autoSetup ?? (!saved.provider || saved.provider === 'local' && !saved.configured) };
  }
  catch { return defaults; }
}

// Each destination/cleanup change creates a new grant, even when switched back.
// Old recordings must never resume uploads under a replacement grant.
export function savePreferences(key: string, expected: Preferences, change: Partial<Preferences>) {
  const old = preferences(key);
  // A delayed language-pack or download completion cannot activate another tab's selection.
  if (expected.grant !== old.grant || expected.provider !== old.provider || expected.language !== old.language || expected.model !== old.model) return;
  const changed = (['enabled', 'configured', 'provider', 'routerModel', 'cleanup', 'choice', 'language', 'model'] as const)
    .some(field => field in change && JSON.stringify(change[field]) !== JSON.stringify(old[field]));
  browserStorage.setItem(key, JSON.stringify({ ...old, ...change, grant: changed ? Array.from(crypto.getRandomValues(new Uint32Array(4))).join('-') : old.grant }));
}
export const microphones = (prefs: Preferences) => microphoneOrder({voiceMicrophones: prefs.voiceMicrophones, voiceMicrophone: prefs.device});
export const usesDevice = (prefs: Preferences) => prefs.provider === 'apple' || prefs.provider === 'device';
export const shortcutBinding = (prefs: Preferences) => prefs.binding || (/Mac|iPhone|iPad/.test(navigator.platform) ? 'Meta' : 'Ctrl') + '+Shift+d';

export type Phase = 'setup' | 'starting' | 'recording' | 'transcribing' | 'cleanup' | 'retry' | 'silent' | 'microphone';
export interface RecordingState { phase: Phase; preview?: string; }
type SpeechReply = { text?: string; failure?: string; retryCpu?: boolean };
export class Recording {
  private readonly environment = getActiveEnvironmentId();
  private id = crypto.randomUUID();
  private abort = new AbortController();
  private cleanup?: AbortController;
  private stop?: () => Promise<void>;
  private timer?: number;
  private chunks: Int16Array<ArrayBuffer>[] = [];
  private count = 0;
  private offset = 0;
  private part = 0;
  private queue?: Promise<void>;
  private interrupted = false;
  private retryCpu = false;
  private ending = false;
  private state: Phase = 'starting';
  private readonly options: VoiceOptions;
  private deviceResult?: () => Promise<string>;
  constructor(private api: VoiceApi, private prefs: Preferences, projectWords: string,
    private update: (state: RecordingState) => void, private level: (value: number) => void,
    private insert: (text: string, submit: boolean, cleanupFailed: boolean) => void,
    private draft?: { text: string; selection: { start: number; end: number } }) {
    const { provider, model, routerModel, language, translate, acceleration, filterSilence, fillers, dictionary, unload } = prefs;
    this.options = {
      provider: provider === 'apple' || provider === 'device' ? 'local' : provider, model: provider === 'local' ? model : provider === 'openrouter' ? routerModel : '',
      language, translate, acceleration, filterSilence, fillers, cue: prefs.cleanup ? prefs.cue : '', dictionary: projectWords + '\n' + dictionary, unload,
    };
  }
  authorized() {
    return !this.abort.signal.aborted && getActiveEnvironmentId() === this.environment &&
      preferences('papilot:voice:' + this.environment).grant === this.prefs.grant;
  }
  private show(phase: Phase, preview?: string) {
    if (!this.authorized()) return;
    this.state = phase;
    this.update({ phase, preview });
  }
  private async release() {
    if (getActiveEnvironmentId() === this.environment && (this.part || this.cleanup)) {
      await this.api('/voice/cancel', { id: this.id }).catch(() => {});
    }
  }
  cancel() {
    clearTimeout(this.timer);
    void this.release();
    this.abort.abort();
    this.cleanup?.abort();
    this.chunks = [];
  }
  skip() { this.cleanup?.abort(); }
  async start() {
    if (!this.authorized()) return;
    this.show('starting');
    try {
      this.stop = await capture(this.abort.signal, microphones(this.prefs), this.level, chunk => {
        if (!this.authorized()) return;
        if (this.prefs.provider === 'device') return;
        const pcm = new Int16Array(Math.min(chunk.length, maxSamples - this.count));
        for (let i = 0; i < pcm.length; i++) pcm[i] = Math.round(chunk[i] * (chunk[i] < 0 ? 32768 : 32767));
        if (pcm.length) this.chunks.push(pcm);
        this.count += pcm.length;
        if (this.count >= maxSamples) void this.finish();
        else if (this.prefs.provider === 'local' && this.prefs.streaming && !this.ending && !this.interrupted && !this.queue && this.chunks.length - this.offset >= 10) {
          this.queue = this.send(false).then(text => {
            if (!this.ending && text) this.show('recording', text);
          }).catch(() => { this.interrupted = true; }).finally(() => { this.queue = undefined; });
        }
      }, () => { void this.finish(); }, track => {
        if (this.prefs.provider === 'device') {
          this.deviceResult = listenOnDevice(track, this.prefs.language, this.abort.signal,
            text => { if (!this.ending) this.show('recording', text); }, () => { void this.finish(); });
        }
      });
      if (!this.authorized()) return;
      this.show('recording');
      this.timer = window.setTimeout(() => void this.finish(), maxSamples / 16);
      if (this.ending) void this.complete(false);
    } catch { this.show('microphone'); }
  }
  private async send(final: boolean) {
    if (!this.authorized()) throw new Error('cancel');
    if (this.prefs.provider === 'apple') {
      const wav = encodeSpeechWav(new Uint8Array(await new Blob(this.chunks).arrayBuffer()));
      const text = await window.papilotDesktop?.appleSpeech?.('transcribe', this.prefs.language, wav);
      if (typeof text !== 'string') throw new Error('apple');
      return text.trim();
    }
    if (this.prefs.provider === 'device') throw new Error('device');
    const data = new FormData();
    data.set('options', JSON.stringify({ id: this.id, part: this.part++, final, options: this.options }));
    data.set('audio', new Blob(this.chunks.slice(this.offset), { type: 'application/octet-stream' }), 'input.pcm');
    this.offset = this.chunks.length;
    const reply = await this.api<SpeechReply>('/voice/recognize', data, this.abort.signal);
    if (reply.retryCpu && this.options.provider === 'local' && this.options.acceleration === 'auto') this.retryCpu = true;
    if (typeof reply.text !== 'string') throw new Error('transcription');
    return reply.text.trim();
  }
  private restart() {
    this.id = crypto.randomUUID();
    this.part = this.offset = 0;
    this.interrupted = false;
    if (this.retryCpu) {
      this.options.acceleration = 'cpu';
      this.retryCpu = false;
    }
  }
  async finish(submit = false) {
    if (this.ending) return;
    this.ending = true;
    if (this.stop) await this.complete(submit);
  }
  private async complete(submit: boolean) {
    clearTimeout(this.timer);
    this.show('transcribing');
    if (this.deviceResult) {
      const result = await this.deviceResult().catch(() => null);
      await this.stop?.();
      if (result === null) this.show('microphone');
      else await this.deliver(result, submit);
      return;
    }
    await this.stop?.();
    this.stop = undefined;
    await this.queue;
    if (!this.authorized()) return;
    if (!this.chunks.some(chunk => chunk.some(value => Math.abs(value) > 1))) {
      void this.release();
      this.show('silent');
      return;
    }
    if (this.interrupted) {
      // Wait until the worker has released the partial stream before replaying the buffered audio.
      await this.release();
      if (!this.authorized()) return;
      this.restart();
    }
    await this.recognize(submit);
  }
  retry() {
    if (this.state !== 'retry') return;
    this.restart();
    void this.recognize(false);
  }
  private async recognize(submit: boolean) {
    this.show('transcribing');
    let text: string;
    try { text = await this.send(true); }
    catch {
      await this.release();
      if (!this.authorized()) return;
      // A local worker may have expired between the last preview and Stop.
      // Retry locally once from the start. Cloud requests require an explicit retry.
      if (this.part > 1 || this.retryCpu) { this.restart(); await this.recognize(submit); }
      else this.show('retry');
      return;
    }
    await this.deliver(text, submit);
  }
  private async deliver(text: string, submit: boolean) {
    if (!this.authorized()) return;
    if (usesDevice(this.prefs)) {
      if (this.prefs.provider === 'device' && this.prefs.fillers) text = removeSpeechFillerWords(text, this.prefs.language, this.options.cue);
      if (this.prefs.provider !== 'apple' || this.prefs.cleanup) text = correctSpeech(text, this.options.dictionary);
    }
    if (!text) { this.show('silent'); return; }
    let failed = false;
    if (this.prefs.cleanup) {
      this.cleanup = new AbortController();
      this.show('cleanup', text);
      try {
        const reply = await this.api<SpeechReply>('/voice/cleanup', { id: this.id, text, draft: this.draft, dictionary: this.options.dictionary, instructions: this.prefs.instructions, cue: this.prefs.cue, choice: this.prefs.choice }, this.cleanup.signal);
        if (reply.text && !reply.failure) text = reply.text;
        else failed = true;
      } catch { failed = !this.cleanup.signal.aborted; }
      if (this.cleanup.signal.aborted) void this.release();
    }
    if (this.authorized()) this.insert(text, submit && !failed, failed);
  }
}
