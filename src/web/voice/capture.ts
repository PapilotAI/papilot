// T3 Code's AudioWorklet delivers filtered 16 kHz mono chunks and an independent level meter.
import { preferredMicrophoneId, type MicrophoneEntry } from './microphoneOrder.ts';
import processorUrl from './pcmWorklet.ts?worker&url';

export const maxSamples = 300 * 16000;
export async function capture(signal: AbortSignal, devices: readonly MicrophoneEntry[], level: (value: number) => void,
  samples: (pcm: Float32Array) => void, disconnected: () => void, onTrack?: (track: MediaStreamTrack) => void) {
  const context = new AudioContext();
  let media: MediaStream | undefined, node: AudioWorkletNode | undefined;
  let finish: (() => void) | undefined;
  const close = () => {
    signal.removeEventListener('abort', close);
    media?.getTracks().forEach(track => track.stop());
    node?.disconnect();
    node?.port.close();
    if (context.state !== 'closed') void context.close().catch(() => {});
    finish?.();
  };
  signal.addEventListener('abort', close, { once: true });
  try {
    // Request both within the initiating user gesture, including on iOS.
    const resume = context.resume();
    const microphone = (async () => {
      const available = devices[0]?.kind === 'device' ? await navigator.mediaDevices.enumerateDevices().catch(() => []) : [];
      const device = preferredMicrophoneId(devices, available.filter(item => item.kind === 'audioinput'));
      signal.throwIfAborted();
      if (device) {
        try { return await navigator.mediaDevices.getUserMedia({ audio: { deviceId: { exact: device } } }); }
        catch (error) {
          if (!(error instanceof DOMException) || !['NotFoundError', 'OverconstrainedError'].includes(error.name)) throw error;
          signal.throwIfAborted();
        }
      }
      return navigator.mediaDevices.getUserMedia({ audio: true });
    })().then(stream => {
      if (signal.aborted || context.state === 'closed') stream.getTracks().forEach(track => track.stop());
      else media = stream;
      return stream;
    });
    const [stream] = await Promise.all([microphone, resume, context.audioWorklet.addModule(processorUrl)]);
    signal.throwIfAborted();
    const track = stream.getAudioTracks()[0];
    if (!track || track.readyState !== 'live') throw new Error('microphone');
    track.onended = disconnected;
    onTrack?.(track);
    node = new AudioWorkletNode(context, 'papilot-pcm-capture');
    node.onprocessorerror = disconnected;
    node.port.onmessage = ({ data }) => {
      if (signal.aborted) return;
      if (data === 'stopped') finish?.();
      else if (typeof data === 'number') level(data);
      else if (data instanceof Float32Array) samples(data);
    };
    context.createMediaStreamSource(stream).connect(node).connect(context.destination);
    node.port.postMessage('start');
    return async () => {
      let timeout: ReturnType<typeof setTimeout> | undefined;
      try {
        await new Promise<void>(resolve => {
          finish = resolve;
          timeout = setTimeout(resolve, 1500);
          node?.port.postMessage('stop');
        });
      } finally { clearTimeout(timeout); close(); }
    };
  } catch (error) { close(); throw error; }
}
