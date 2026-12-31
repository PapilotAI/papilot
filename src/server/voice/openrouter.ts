// Adapted from T3 Code (649fc67fc85e37894ed1ba59d7afa3669cded71a), MIT © 2026 T3 Tools Inc.
// See T3-LICENSE.txt for the license and attribution.
import { createHash, randomBytes } from 'node:crypto';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { SpeechFailure } from './failure.ts';

export async function transcriptionModels() {
  const response = await fetch('https://openrouter.ai/api/v1/models?output_modalities=transcription&zdr=true',
    { signal: AbortSignal.timeout(15000), redirect: 'error' });
  if (!response.ok) throw new SpeechFailure('cloud');
  const { data } = await response.json() as { data: { id: string; name?: string }[] };
  return data.filter(item => typeof item.id === 'string' && item.id.includes('/'))
    .map(({ id, name }) => ({ id, name: typeof name === 'string' ? name : id }));
}

// Loopback only. Neither the verifier nor the exchanged key goes through the renderer.
export class OpenRouterLogin {
  private current?: { state: string; stop: () => void; result: 'pending' | 'saved' | 'failed' };
  constructor(private save: (key: string) => Promise<void>) {}

  close() { this.current?.stop(); this.current = undefined; }
  status(state: string) { return this.current?.state === state ? this.current.result : 'failed'; }

  async start() {
    this.close();
    const state = randomBytes(32).toString('base64url'), verifier = randomBytes(64).toString('base64url');
    const challenge = createHash('sha256').update(verifier).digest('base64url');
    const controller = new AbortController();
    const pending: NonNullable<OpenRouterLogin['current']> = { state, result: 'pending', stop: () => {
      clearTimeout(timer);
      controller.abort();
      server.close();
    } };
    let exchanging = false;
    const server = createServer(async (req, res) => {
      res.setHeader('Content-Type', 'text/plain; charset=utf-8');
      res.setHeader('Cache-Control', 'no-store');
      res.setHeader('Referrer-Policy', 'no-referrer');
      let callback: URL;
      try { callback = new URL(req.url || '/', 'http://127.0.0.1'); }
      catch { res.writeHead(400).end(); return; }
      const code = callback.searchParams.get('code');
      if (req.method !== 'GET' || callback.pathname !== '/callback' || callback.searchParams.get('state') !== state ||
        !code || exchanging || this.current !== pending) { res.writeHead(400).end(); return; }
      exchanging = true;
      try {
        const response = await fetch('https://openrouter.ai/api/v1/auth/keys', {
          method: 'POST', redirect: 'error', headers: { 'Content-Type': 'application/json' },
          signal: AbortSignal.any([controller.signal, AbortSignal.timeout(30000)]),
          body: JSON.stringify({ code, code_verifier: verifier, code_challenge_method: 'S256' }),
        });
        if (!response.ok) throw new SpeechFailure('cloud');
        const { key } = await response.json() as { key: string };
        if (typeof key !== 'string' || key.startsWith('env:') || !/^[!-~]+$/.test(key)) throw new SpeechFailure('cloud');
        controller.signal.throwIfAborted();
        await this.save(key);
        pending.result = 'saved';
        res.end('Signed in to OpenRouter. Return to Papilot.');
      } catch {
        pending.result = 'failed';
        res.writeHead(400).end('Sign-in failed. Try again in Papilot.');
      } finally { pending.stop(); }
    });
    const timer = setTimeout(() => { pending.result = 'failed'; pending.stop(); }, 600000).unref();
    this.current = pending;
    server.listen(0, '127.0.0.1');
    try {
      await once(server, 'listening', { signal: controller.signal });
      const address = server.address();
      if (!address || typeof address === 'string') throw new SpeechFailure('cloud');
      const url = new URL('https://openrouter.ai/auth');
      url.search = new URLSearchParams({ callback_url: 'http://127.0.0.1:' + address.port + '/callback', state,
        code_challenge: challenge, code_challenge_method: 'S256', key_label: 'Papilot dictation' }).toString();
      return { url: url.href, state };
    } catch (error) { pending.stop(); throw error; }
  }
}
