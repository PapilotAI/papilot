// Browsers may normally hand audio to a service. Only offer the explicitly
// on-device API, including its language pack check. No cloud fallback.
interface Recognition {
  processLocally: boolean;
  lang: string;
  continuous: boolean;
  interimResults: boolean;
  onresult?: (event: { results: ArrayLike<ArrayLike<{ transcript: string }>> }) => void;
  onerror?: (event: { error: string }) => void;
  onend?: () => void;
  start(track: MediaStreamTrack): void;
  stop(): void;
  abort(): void;
}
type PackOptions = { langs: string[]; processLocally: true };
interface RecognitionClass {
  new(): Recognition;
  available(options: PackOptions): Promise<string>;
  install(options: PackOptions): Promise<boolean>;
}

function recognition() {
  const scope = window as Window & { SpeechRecognition?: RecognitionClass; webkitSpeechRecognition?: RecognitionClass };
  const ctor = scope.SpeechRecognition ?? scope.webkitSpeechRecognition;
  return ctor && 'processLocally' in ctor.prototype && typeof ctor.available === 'function' && typeof ctor.install === 'function' ? ctor : undefined;
}

export const deviceSupported = () => !!recognition();
export async function prepareDevice(lang: string, install = true) {
  const ctor = recognition();
  if (!ctor) return false;
  const options: PackOptions = { langs: [lang], processLocally: true };
  const state = await ctor.available(options);
  if (state === 'available') return true;
  return install && state !== 'unavailable' && ctor.install(options);
}

export function listenOnDevice(track: MediaStreamTrack, language: string, signal: AbortSignal,
  preview: (text: string) => void, ended: () => void) {
  const ctor = recognition();
  if (!ctor) throw new Error('device');
  const speech = new ctor();
  speech.processLocally = true;
  if (!speech.processLocally) throw new Error('device');
  speech.lang = language;
  speech.continuous = true;
  speech.interimResults = true;
  let transcript = '', failed = false, done = false;
  let resolve: () => void;
  const finished = new Promise<void>(end => { resolve = end; });
  const cancel = () => { if (!done) speech.abort(); };
  speech.onresult = event => {
    transcript = Array.from(event.results, result => result[0]?.transcript || '').join('').trim();
    if (!signal.aborted) preview(transcript);
  };
  speech.onerror = event => { failed = event.error !== 'no-speech'; };
  speech.onend = () => {
    done = true;
    signal.removeEventListener('abort', cancel);
    resolve();
    if (!signal.aborted) ended();
  };
  speech.start(track);
  signal.addEventListener('abort', cancel, { once: true });
  return async () => {
    if (!done) speech.stop();
    const timer = setTimeout(() => { failed = true; cancel(); resolve(); }, 10000);
    try { await finished; } finally { clearTimeout(timer); }
    if (failed) throw new Error('device');
    return transcript;
  };
}
