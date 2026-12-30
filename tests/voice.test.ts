import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createHash, randomUUID } from 'node:crypto';
import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import Fastify from 'fastify';
import { workspaceMicrophone } from '../desktop/microphone.ts';
import { downloadSpeechModel } from '../src/server/voice/local.ts';
import { registerVoice } from '../src/server/voice/routes.ts';
import { insertTranscript } from '../src/web/voice/draft.ts';
import { PcmResampler } from '../src/web/voice/pcmResampler.ts';

test('workspace microphone grants only main-frame audio from the exact app origin', () => {
  const origin = 'http://127.0.0.1:1234';
  const details = { requestingUrl: origin + '/', isMainFrame: true, mediaTypes: ['audio'] };
  assert.ok(workspaceMicrophone(origin, true, 'media', details));
  assert.ok(workspaceMicrophone(origin, true, 'media', { ...details, mediaTypes: undefined, mediaType: 'audio' }));
  assert.ok(!workspaceMicrophone(origin, false, 'media', details));
  assert.ok(!workspaceMicrophone(origin, true, 'display-capture', details));
  for (const item of [{ isMainFrame: false }, { requestingUrl: origin + '0/' }, { mediaTypes: [] }, { mediaTypes: ['audio', 'video'] }]) {
    assert.ok(!workspaceMicrophone(origin, true, 'media', { ...details, ...item }));
  }
});

test('dictation replaces only unchanged selections and preserves CJK punctuation', () => {
  const at = (value: string, selectionStart: number, selectionEnd = selectionStart) => ({ value, selectionStart, selectionEnd });
  const start = at('replace this example', 8, 12);
  assert.deepEqual(insertTranscript(start, start, 'the first'), { value: 'replace the first example', caret: 17 });
  assert.equal(insertTranscript(start, at('保留原文。', 2, 4), '这段').value, '保留这段原文。');
  assert.equal(insertTranscript(start, at('say it', 4), 'please').value, 'say please it');
});

test('audio resampling is independent of input block boundaries, including Bluetooth', () => {
  for (const rate of [8000, 16000, 44100, 48000]) {
    const pcm = Float32Array.from({ length: rate }, (_, i) => Math.sin(i / 10));
    const one = new PcmResampler(rate), many = new PcmResampler(rate);
    const expected = [...one.push(pcm), ...one.flush()];
    const output = [];
    for (let i = 0; i < rate; i += 128) output.push(...many.push(pcm.subarray(i, i + 128)));
    output.push(...many.flush());
    assert.deepEqual(output, expected);
    assert.ok(Math.abs(output.length - 16000) < 128);
  }
});

test('downloads verify bytes before publishing and remove partial files', async t => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'papilot-voice-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const metadata = { id: 'test', revision: '1', filename: 'test.gguf', size: 3, sha256: createHash('sha256').update('abc').digest('hex') };
  const data = ['xyz', 'toolong', 'ab', 'abc'];
  t.mock.method(globalThis, 'fetch', async () => new Response(data.shift()));
  const load = () => downloadSpeechModel(dir, metadata, new AbortController().signal, () => {});
  for (let i = 0; i < 3; i++) {
    await assert.rejects(load());
    assert.deepEqual(await readdir(dir), []);
  }
  await load();
  assert.equal(await readFile(path.join(dir, metadata.filename), 'utf8'), 'abc');
});

test('voice routes send only selected cloud audio and keep cleanup opt-in and separate', async t => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'papilot-voice-'));
  const app = Fastify();
  t.after(async () => { await app.close(); await rm(dir, { recursive: true, force: true }); });
  const calls: string[] = [];
  registerVoice(app, { quickReply: async input => {
    calls.push(input.prompt);
    return { reply: 'Clean text.', agent: 'codex', model: null };
  } }, req => req.headers.local === 'yes', dir);
  const manage = (payload: object, local = 'yes') => app.inject({ method: 'POST', url: '/api/voice/manage', headers: { local }, payload });
  const setup = { id: 'openai', action: 'key', key: 'fake-key' };
  assert.equal((await manage(setup, 'no')).statusCode, 403);
  assert.equal((await manage(setup)).statusCode, 200);
  assert.ok((await manage({ id: '../path', action: 'download' })).json().failure);
  const status = await app.inject({ method: 'GET', url: '/api/voice' });
  assert.deepEqual(status.json().configured, ['openai']);
  assert.ok(!status.payload.includes('fake-key'));
  let cloud = 0;
  t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
    cloud++;
    const headers = new Headers(init.headers);
    let audio: Buffer;
    if (url === 'https://openrouter.ai/api/v1/audio/transcriptions') {
      assert.equal(headers.get('authorization'), 'Bearer fake-openrouter');
      const data = JSON.parse(init.body as string);
      assert.equal(data.model, 'openai/gpt-4o-mini-transcribe');
      assert.equal(data.provider.zdr, true);
      assert.equal(data.input_audio.format, 'wav');
      audio = Buffer.from(data.input_audio.data, 'base64');
    } else {
      const body = init.body as FormData;
      audio = Buffer.from(await (body.get('file') as File).arrayBuffer());
      if (url === 'https://api.grok.com/v1/stt') {
        assert.equal(headers.get('authorization'), 'Bearer fake-xai');
        assert.equal(body.get('keyterm'), 'LaTeX');
        assert.equal(body.get('model'), 'grok-voice-transcribe-2.0');
      } else if (url === 'https://api.elevenlabs.io/v1/speech-to-text') {
        assert.equal(headers.get('xi-api-key'), 'fake-elevenlabs');
        assert.equal(body.get('model_id'), 'scribe_v3');
        assert.equal(body.get('keyterms'), 'LaTeX');
      } else {
        assert.equal(url, 'https://api.openai.com/v1/audio/transcriptions');
        assert.equal(headers.get('authorization'), 'Bearer fake-key');
        assert.equal(body.get('keywords[]'), 'LaTeX');
        assert.equal(body.get('languages[]'), 'en');
      }
    }
    assert.equal(audio.subarray(0, 4).toString(), 'RIFF');
    assert.equal(audio.readUInt32LE(24), 16000);
    assert.equal(audio.length, 48);
    return Response.json({ text: 'Please use lay tech.' });
  });
  const id = randomUUID();
  const recognize = async (provider: string, pcm = [1,2,3,4]) => {
    const data = new FormData();
    data.set('options', JSON.stringify({ id, part: 0, final: true, options: {
      provider, language: 'en', model: '', acceleration: 'cpu', unload: 0, dictionary: 'LaTeX | lay tech',
      fillers: true, translate: false, filterSilence: true,
    } }));
    data.set('audio', new Blob([new Uint8Array(pcm)]), 'input.pcm');
    const request = new Request('http://localhost/', { method: 'POST', body: data });
    return (await app.inject({ method: 'POST', url: '/api/voice/recognize',
      headers: { 'content-type': request.headers.get('content-type')! }, payload: Buffer.from(await request.arrayBuffer()) })).json();
  };
  assert.ok((await recognize('openai', [1])).failure);
  assert.ok((await recognize('constructor')).failure);
  assert.ok((await recognize('local')).failure);
  assert.equal(cloud, 0);
  assert.equal((await recognize('openai')).text, 'Please use LaTeX.');
  assert.equal(cloud, 1);
  for (const provider of ['xai', 'elevenlabs', 'openrouter']) {
    assert.equal((await manage({ action: 'key', id: provider, key: 'fake-' + provider })).statusCode, 200);
    assert.equal((await recognize(provider)).text, 'Please use LaTeX.');
    await manage({ action: 'key', id: provider, key: '' });
    assert.ok((await recognize(provider)).failure);
  }
  assert.equal(cloud, 4);
  assert.equal(calls.length, 0);
  const cleanup = await app.inject({ method: 'POST', url: '/api/voice/cleanup', payload: { id, text: 'clean text', instructions: '' } });
  assert.equal(cleanup.json().text, 'Clean text.');
  assert.deepEqual(JSON.parse(calls[0]), { editingPreferences: '', transcript: 'clean text' });
});
