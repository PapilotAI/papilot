import { effectiveSpeechLanguage } from './customWords.ts';
import { SpeechFailure } from './failure.ts';
import { fork, type ChildProcess } from 'node:child_process';
import { availableParallelism, homedir } from 'node:os';
import { createHash, randomUUID } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { link, lstat, mkdir, open, readdir, realpath, rename, rm, stat, symlink } from 'node:fs/promises';
import path from 'node:path';
import type { VoiceOptions, VoiceStatus } from '../../shared.ts';
import models from './models.json' with { type: 'json' };
import { SILERO_VAD } from './silero.ts';

// Model data from @handy-computer/models 0.5.0, pinned by T3 Code's catalog.
// Only catalog files may be downloaded, loaded or removed.
type ModelFile = typeof SILERO_VAD;
const verified = new Map<string, { identity: string; valid: boolean }>();
async function installed(file: string, model: ModelFile, check = false, signal?: AbortSignal) {
  const info = await stat(file).catch(() => null);
  if (!info?.isFile() || info.size !== model.size) return false;
  const identity = [model.sha256, info.dev, info.ino, info.ctimeMs, info.mtimeMs].join(':');
  const known = verified.get(file);
  if (known?.identity === identity) return known.valid;
  if (!check) return true;
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(file, { signal })) hash.update(chunk);
  const valid = hash.digest('hex') === model.sha256;
  verified.set(file, { identity, valid });
  return valid;
}

// Reuse only an exact catalog match. Deleting the workspace link leaves the original alone.
export async function linkSpeechModel(directory: string, model: ModelFile, source: string, signal: AbortSignal) {
  if (!path.isAbsolute(source)) return false;
  const file = await realpath(source).catch(() => '');
  if (!file || !await installed(file, model, true, signal)) return false;
  await mkdir(directory, { recursive: true });
  const dest = path.join(directory, model.filename);
  if (file === dest) return true;
  const staged = dest + '.' + randomUUID() + '.link';
  try {
    await symlink(file, staged, 'file').catch(() => link(file, staged));
    signal.throwIfAborted();
    await rename(staged, dest);
    return true;
  } finally { await rm(staged, { force: true }); }
}

function cachedCopies(model: ModelFile) {
  const home = homedir(), cache = path.join(home, '.cache');
  const hub = process.env.HF_HUB_CACHE || path.join(process.env.HF_HOME || path.join(cache, 'huggingface'), 'hub');
  const roots = [process.env.APPDATA, process.env.LOCALAPPDATA, process.env.XDG_DATA_HOME, path.join(home, '.local/share'), path.join(home, 'Library/Application Support')];
  return [path.join(hub, 'models--' + model.id.replace('/', '--'), 'snapshots', model.revision, model.filename),
    ...roots.filter((root): root is string => !!root).map(root => path.join(root, 'com.pais.handy', 'models', model.filename))];
}
export const speechModel = (id: string) => models.find(model => model.id === id);

export async function downloadSpeechModel(directory: string, model: ModelFile, signal: AbortSignal, progress: (bytes: number) => void) {
  await mkdir(directory, { recursive: true });
  const filename = path.join(directory, model.filename);
  if (await installed(filename, model, true, signal)) return;
  for (const copy of cachedCopies(model)) {
    if (await linkSpeechModel(directory, model, copy, signal).catch(() => false)) return;
    signal.throwIfAborted();
  }
  const temporary = filename + '.' + randomUUID() + '.part';
  const response = await fetch(`https://huggingface.co/${model.id}/resolve/${model.revision}/${model.filename}`, { signal });
  if (!response.ok || !response.body) throw new SpeechFailure('download');
  const hash = createHash('sha256');
  let bytes = 0;
  try {
    const file = await open(temporary, 'wx', 0o600);
    try {
      for await (const chunk of response.body) {
        bytes += chunk.length;
        if (bytes > model.size) throw new SpeechFailure('size');
        await file.writeFile(chunk);
        hash.update(chunk);
        progress(bytes);
      }
      signal.throwIfAborted();
      if (bytes !== model.size || hash.digest('hex') !== model.sha256) throw new SpeechFailure('checksum');
    } finally { await file.close(); }
    await rename(temporary, filename);
  } finally { await rm(temporary, { force: true }); }
}

type Reply = { devices?: VoiceStatus['devices']; ok: boolean; text?: string; preview?: { committed: string; tentative: string }; supportsVocabulary?: boolean };

// Keep native code and model memory outside Papilot. A crashed or cancelled
// inference must not take the workspace down or leave a second recorder waiting.
class Inference {
  child: ChildProcess;
  vocabulary = false;
  constructor(readonly id: string, readonly acceleration: string) {
    this.child = fork(new URL('./worker.mjs', import.meta.url), [], {
      env: { ...process.env, ...(acceleration === 'cpu' && { TRANSCRIBE_BACKENDS: 'cpu' }) },
      serialization: 'advanced', execArgv: ['--import', import.meta.resolve('tsx')], stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
    });
    this.child.on('error', () => this.dispose());
  }
  dispose() { if (!this.child.killed) this.child.kill(); }
  send(message: object, timeoutMs = 180_000) {
    const child = this.child;
    return new Promise<Reply>((resolve, reject) => {
      const fail = () => done();
      const timeout = setTimeout(fail, timeoutMs);
      function done(reply?: Reply) {
        clearTimeout(timeout);
        child.off('message', done);
        child.off('exit', fail);
        child.off('error', fail);
        if (reply?.ok) resolve(reply);
        else reject(new SpeechFailure('inference'));
      }
      if (!child.connected) return fail();
      child.once('message', done);
      child.once('exit', fail);
      child.once('error', fail);
      child.send(message, error => { if (error) fail(); });
    });
  }
}

export class LocalSpeech {
  private download?: { controller: AbortController; state: NonNullable<VoiceStatus['download']> };
  private failed?: string;
  private warming?: Promise<boolean>;
  private closed = false;
  private devices?: Promise<NonNullable<VoiceStatus['devices']>>;
  private async discover() {
    const probe = new Inference('', 'auto');
    try { return (await probe.send({ kind: 'discover' }, 10000)).devices || []; }
    catch { return []; }
    finally { probe.dispose(); }
  }
  private worker?: Inference;
  private timer?: NodeJS.Timeout;
  private active?: { id: string; next: number; samples: number; busy: boolean; options: VoiceOptions };
  constructor(private directory: string) {}
  private path(model: ModelFile) { return path.join(this.directory, model.filename); }
  async status() {
    const catalog = await Promise.all(models.map(async model => {
      const { id, name, size, license, languages, supportsLanguageDetection, supportsTranslation, supportsStreaming, benchmark } = model;
      const file = this.path(model);
      const info = await lstat(file).catch(() => null);
      return { id, name, size, license, languages, supportsLanguageDetection, supportsTranslation, supportsStreaming, benchmark,
        installed: !!info && await installed(file, model), linked: info?.isSymbolicLink() || (info?.nlink ?? 0) > 1 };
    }));
    const devices = await (this.devices ??= this.discover());
    return {
      devices, tier: devices.length && this.worker?.acceleration !== 'cpu' ? 'accelerated' : 'cpu',
      supported: (['x64', 'arm64'].includes(process.arch) && ['darwin', 'linux'].includes(process.platform)) || (process.platform === 'win32' && process.arch === 'x64'),
      models: catalog, failed: this.failed, download: this.download?.state,
      loaded: this.worker?.child.connected ? this.worker.id : undefined,
    };
  }
  install(id: string, source?: string) {
    const model = speechModel(id);
    if (!model || this.download || this.active?.options.model === id || this.warming) return false;
    const controller = new AbortController(), state = { id, bytes: 0, total: model.size };
    this.download = { controller, state };
    this.failed = undefined;
    void (async () => {
      try {
        if (source) {
          const info = await stat(source);
          const candidates = info.isDirectory() ? (await readdir(source)).filter(name => name.toLowerCase().endsWith('.gguf')).map(name => path.join(source, name)) : [source];
          let found = false;
          for (const file of candidates) {
            controller.signal.throwIfAborted();
            if (await linkSpeechModel(this.directory, model, file, controller.signal)) { found = true; break; }
          }
          if (!found) throw new SpeechFailure('checksum');
          state.bytes = state.total;
        } else await downloadSpeechModel(this.directory, model, controller.signal, bytes => { state.bytes = bytes; });
        // Silero is optional. The worker uses bounded chunks without it.
        await downloadSpeechModel(this.directory, SILERO_VAD, AbortSignal.any([controller.signal, AbortSignal.timeout(30000)]), () => {}).catch(() => {});
      } catch { if (!controller.signal.aborted) this.failed = id; }
      finally { this.download = undefined; }
    })();
    return true;
  }
  cancelDownload(id?: string) {
    if (!id || id === this.download?.state.id) this.download?.controller.abort();
  }
  async remove(id: string) {
    const model = speechModel(id);
    if (!model || this.download?.state.id === id || this.warming || this.active?.options.model === id) return false;
    if (this.worker?.id === id) this.unload();
    await rm(this.path(model), { force: true });
    return true;
  }
  unload() {
    if (this.active || (this.warming && !this.closed)) return false;
    clearTimeout(this.timer);
    this.worker?.dispose();
    this.worker = undefined;
    return true;
  }
  cancel(id: string) {
    if (this.active?.id === id) { this.active = undefined; this.unload(); }
  }
  close() { this.closed = true; this.cancelDownload(); this.active = undefined; this.unload(); }
  private async load(model: typeof models[number], acceleration: string, vadPath?: string): Promise<Inference> {
    if (this.worker?.child.connected && this.worker.id === model.id && this.worker.acceleration === acceleration) return this.worker;
    this.worker?.dispose();
    const worker = this.worker = new Inference(model.id, acceleration);
    try {
      const reply = await worker.send({ kind: 'load', path: this.path(model), acceleration, vadPath, nThreads: Math.max(1, Math.floor(availableParallelism() / 2)) });
      worker.vocabulary = Boolean(reply.supportsVocabulary);
      return worker;
    } catch (error) {
      worker.dispose();
      if (this.worker === worker && acceleration === 'auto') return this.load(model, 'cpu', vadPath);
      throw error;
    }
  }
  private async vad() {
    const file = this.path(SILERO_VAD);
    return await installed(file, SILERO_VAD, true) ? file : undefined;
  }
  private idle(seconds: number) {
    clearTimeout(this.timer);
    if (seconds) this.timer = setTimeout(() => this.unload(), seconds * 1000).unref();
    else this.unload();
  }
  async prewarm(id: string, acceleration: VoiceOptions['acceleration'], unload: number) {
    const model = speechModel(id);
    if (!model || !unload || this.closed || this.active || this.warming || this.download) return false;
    clearTimeout(this.timer);
    this.warming = (async () => {
      if (!await installed(this.path(model), model, true)) return false;
      const vadPath = await this.vad();
      if (this.closed) return false;
      await this.load(model, acceleration, vadPath);
      return true;
    })().catch(() => false).finally(() => {
      this.warming = undefined;
      if (!this.closed && !this.active) this.idle(unload);
    });
    return this.warming;
  }
  async transcribe(id: string, part: number, final: boolean, pcm: Float32Array, options: VoiceOptions, terms: string[]) {
    const model = speechModel(options.model);
    if (!model || this.closed) throw new SpeechFailure('model');
    if (!this.active && part === 0) this.active = { id, next: 0, samples: 0, busy: false, options };
    const session = this.active;
    if (!session || session.id !== id || session.busy || part !== session.next || JSON.stringify(session.options) !== JSON.stringify(options)) throw new SpeechFailure('session');
    clearTimeout(this.timer);
    session.busy = true;
    try {
      if (this.warming) await this.warming;
      if (this.active !== session) throw new SpeechFailure('cancelled');
      clearTimeout(this.timer);
      session.samples += pcm.length;
      if (session.samples > 300 * 16000) throw new SpeechFailure('size');
      if (!part) {
        if (!await installed(this.path(model), model, true)) throw new SpeechFailure('model');
        const vadPath = await this.vad();
        if (this.active !== session) throw new SpeechFailure('cancelled');
        const worker = await this.load(model, options.acceleration, vadPath);
        const effective = effectiveSpeechLanguage(model, options.language);
        const language = effective === 'auto' ? undefined : effective;
        await worker.send({ kind: 'begin', vadPath, filterSilence: options.filterSilence, options: {
          timestamps: 'none', language, ...(worker.vocabulary && terms.length ? { vocabulary: terms } : {}),
          ...(options.translate && model.supportsTranslation ? { task: 'translate', targetLanguage: 'en' } : {}),
        } });
      }
      const worker = this.worker!;
      const result = pcm.length ? await worker.send({ kind: 'feed', pcm }) : null;
      if (this.active !== session) throw new SpeechFailure('cancelled');
      session.next++;
      if (!final) {
        this.timer = setTimeout(() => this.cancel(id), 45000).unref();
        return (result?.preview?.committed || '') + (result?.preview?.tentative || '');
      }
      const { text } = await worker.send({ kind: 'finish' });
      if (this.active !== session) throw new SpeechFailure('cancelled');
      this.active = undefined;
      this.idle(options.unload);
      return text || '';
    } catch (error) { if (this.active === session) this.cancel(id); throw error; }
    finally { session.busy = false; }
  }
}
