import type { VoiceOptions } from '../../shared.ts';
import { capture, maxSamples } from './capture.ts';
import { getActiveEnvironmentId } from '../api.ts';
import { browserStorage } from '../storage.ts';
import { locale } from '../i18n.ts';

export type VoiceApi = <T>(route: string, body?: unknown, signal?: AbortSignal) => Promise<T>;
export type Preferences = VoiceOptions & {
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
    enabled: true, configured: false, shortcut: 'auto', device: '', streaming: true,
    dictionary: '', cleanup: false, instructions: '', routerModel: 'openai/gpt-4o-mini-transcribe',
  };
  try { return { ...defaults, ...JSON.parse(browserStorage.getItem(key) || '{}') }; }
  catch { return defaults; }
}

export type Phase = 'starting' | 'recording' | 'transcribing' | 'cleanup' | 'retry' | 'silent' | 'microphone';
export interface RecordingState { phase: Phase; preview?: string; }
type SpeechReply = { text?: string; failure?: string };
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
  private ending = false;
  private state: Phase = 'starting';
  private readonly options: VoiceOptions;
  constructor(private api: VoiceApi, private prefs: Preferences, projectWords: string,
    private update: (state: RecordingState) => void, private level: (value: number) => void,
    private insert: (text: string, submit: boolean, cleanupFailed: boolean) => void) {
    const { provider, model, routerModel, language, translate, acceleration, filterSilence, fillers, dictionary, unload } = prefs;
    this.options = {
      provider, model: provider === 'local' ? model : provider === 'openrouter' ? routerModel : '',
      language, translate, acceleration, filterSilence, fillers, dictionary: projectWords + '\n' + dictionary, unload,
    };
  }
  private current() { return !this.abort.signal.aborted && getActiveEnvironmentId() === this.environment; }
  private show(phase: Phase, preview?: string) {
    if (!this.current()) return;
    this.state = phase;
    this.update({ phase, preview });
  }
  private async release() {
    if (this.current() && (this.part || this.cleanup || this.state === 'transcribing')) {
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
    this.show('starting');
    try {
      this.stop = await capture(this.abort.signal, this.prefs.device, this.level, chunk => {
        if (!this.current()) return;
        const pcm = new Int16Array(Math.min(chunk.length, maxSamples - this.count));
        for (let i = 0; i < pcm.length; i++) pcm[i] = Math.round(chunk[i] * (chunk[i] < 0 ? 32768 : 32767));
        if (pcm.length) this.chunks.push(pcm);
        this.count += pcm.length;
        if (this.count >= maxSamples) void this.finish();
        else if (this.options.provider === 'local' && this.prefs.streaming && !this.ending && !this.interrupted && !this.queue && this.chunks.length - this.offset >= 10) {
          this.queue = this.send(false).then(text => {
            if (!this.ending && text) this.show('recording', text);
          }).catch(() => { this.interrupted = true; }).finally(() => { this.queue = undefined; });
        }
      }, () => { void this.finish(); });
      if (!this.current()) return;
      this.show('recording');
      this.timer = window.setTimeout(() => void this.finish(), maxSamples / 16);
      if (this.ending) void this.complete(false);
    } catch { this.show('microphone'); }
  }
  private async send(final: boolean) {
    if (!this.current()) throw new Error('cancel');
    const data = new FormData();
    data.set('options', JSON.stringify({ id: this.id, part: this.part++, final, options: this.options }));
    data.set('audio', new Blob(this.chunks.slice(this.offset), { type: 'application/octet-stream' }), 'input.pcm');
    this.offset = this.chunks.length;
    const reply = await this.api<SpeechReply>('/voice/recognize', data, this.abort.signal);
    if (typeof reply.text !== 'string') throw new Error('transcription');
    return reply.text.trim();
  }
  private restart() {
    this.id = crypto.randomUUID();
    this.part = this.offset = 0;
    this.interrupted = false;
  }
  async finish(submit = false) {
    if (this.ending) return;
    this.ending = true;
    if (this.stop) await this.complete(submit);
  }
  private async complete(submit: boolean) {
    clearTimeout(this.timer);
    this.show('transcribing');
    await this.stop?.();
    this.stop = undefined;
    await this.queue;
    if (!this.current()) return;
    if (!this.chunks.some(chunk => chunk.some(value => Math.abs(value) > 1))) {
      void this.release();
      this.show('silent');
      return;
    }
    if (this.interrupted) {
      // Wait until the worker has released the partial stream before replaying the buffered audio.
      await this.release();
      if (!this.current()) return;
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
      if (!this.current()) return;
      // A local worker may have expired between the last preview and Stop.
      // Retry locally once from the start. Cloud requests require an explicit retry.
      if (this.part > 1) { this.restart(); await this.recognize(submit); }
      else this.show('retry');
      return;
    }
    if (!this.current()) return;
    if (!text) { this.show('silent'); return; }
    let failed = false;
    if (this.prefs.cleanup) {
      this.cleanup = new AbortController();
      this.show('cleanup', text);
      try {
        const reply = await this.api<SpeechReply>('/voice/cleanup', { id: this.id, text, instructions: this.prefs.instructions }, this.cleanup.signal);
        if (reply.text && !reply.failure) text = reply.text;
        else failed = true;
      } catch { failed = !this.cleanup.signal.aborted; }
      if (this.cleanup.signal.aborted) void this.release();
    }
    if (this.current()) this.insert(text, submit && !failed, failed);
  }
}
