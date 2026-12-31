import { execFile } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const executable = fileURLToPath(new URL('./apple-speech', import.meta.url)).replace('/app.asar/', '/app.asar.unpacked/');
const run = promisify(execFile);

// Only a private, short-lived WAV created here can be passed to the native helper.
export async function appleSpeech(action: string, locale?: string, wav?: Uint8Array) {
  if (process.platform !== 'darwin' || !['available', 'prepare', 'transcribe'].includes(action)) return null;
  if (action !== 'available' && (typeof locale !== 'string' || !/^[a-zA-Z0-9-]{2,36}$/.test(locale))) return null;
  let directory: string | undefined;
  try {
    const args = action === 'available' ? [action] : [action, locale!];
    if (action === 'transcribe') {
      if (!(wav instanceof Uint8Array) || wav.length <= 44 || wav.length > 44 + 300 * 32000) return null;
      directory = await mkdtemp(path.join(tmpdir(), 'papilot-voice-'));
      const file = path.join(directory, 'speech.wav');
      await writeFile(file, wav, { mode: 0o600 });
      args.push(file);
    }
    const { stdout } = await run(executable, args, { timeout: action === 'prepare' ? 600000 : 300000 });
    const { value } = JSON.parse(stdout);
    return typeof value === 'string' ? value : null;
  } catch { return null; }
  finally { if (directory) await rm(directory, { recursive: true, force: true }); }
}
