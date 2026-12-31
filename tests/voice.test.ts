import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createHash, randomUUID } from 'node:crypto';
import { mkdtemp, readdir, readFile, rm, writeFile, mkdir } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import Fastify from 'fastify';
import { workspaceMicrophone } from '../desktop/microphone.ts';
import { chooseSetupSpeechModel, effectiveSpeechLanguage, recommendSpeechModels } from '../src/web/voice/recommendations.ts';
import { microphoneOrder, moveMicrophone, preferredMicrophoneId, rememberMicrophones } from '../src/web/voice/microphoneOrder.ts';
import { OpenRouterLogin, transcriptionModels } from '../src/server/voice/openrouter.ts';
import { downloadSpeechModel, linkSpeechModel } from '../src/server/voice/local.ts';
import { registerVoice } from '../src/server/voice/routes.ts';
import { removeSpeechFillerWords } from '../src/server/voice/fillerWords.ts';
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

test('filler removal respects Chinese word boundaries, punctuation and correction cues', () => {
  for (const language of ['auto', 'zh-CN', 'yue-CN']) {
    assert.equal(removeSpeechFillerWords('嗯，先读摘要，呃，再改标题。', language), '先读摘要，再改标题。');
    assert.equal(removeSpeechFillerWords('嗯哼和呃逆', language), '嗯哼和呃逆');
    assert.equal(removeSpeechFillerWords('嗯，请把“嗯”删掉。', language), '请把“嗯”删掉。');
    assert.equal(removeSpeechFillerWords('呃，嗯，重来。', language, '嗯'), '嗯，重来。');
  }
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
    assert.deepEqual(input.choice, { agent: 'codex', model: 'test', effort: null });
    calls.push(input.prompt);
    return { reply: 'Clean lay tech.', agent: 'codex', model: null };
  } }, req => req.headers.local === 'yes', dir);
  const manage = (payload: object, local = 'yes') => app.inject({ method: 'POST', url: '/api/voice/manage', headers: { local }, payload });
  const setup = { id: 'openai', action: 'key', key: 'fake-key' };
  assert.equal((await manage(setup, 'no')).statusCode, 403);
  assert.equal((await manage(setup)).statusCode, 200);
  assert.equal((await manage({ action: 'link', id: 'test', source: dir }, 'no')).statusCode, 403);
  assert.equal((await app.inject({ method: 'POST', url: '/api/voice/openrouter', payload: {} })).statusCode, 403);
  assert.ok((await manage({ ...setup, key: 'env:bad name' })).json().failure);
  process.env.PAPILOT_TEST_SPEECH_KEY = setup.key;
  t.after(() => { delete process.env.PAPILOT_TEST_SPEECH_KEY; });
  await manage({ ...setup, key: 'env:PAPILOT_TEST_SPEECH_KEY' });
  assert.equal(await readFile(path.join(dir, 'openai.key'), 'utf8'), 'env:PAPILOT_TEST_SPEECH_KEY');
  assert.ok((await manage({ id: '../path', action: 'download' })).json().failure);
  const status = await app.inject({ method: 'GET', url: '/api/voice' });
  assert.deepEqual(status.json().configured, ['openai']);
  assert.deepEqual(status.json().environmentKeys, ['openai']);
  assert.ok(status.json().models.some((m: { benchmark?: unknown }) => m.benchmark));
  assert.ok(!status.payload.includes('fake-key'));
  let cloud = 0;
  t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
    if (url.startsWith('https://openrouter.ai/api/v1/models?')) return Response.json({ data: [{ id: 'openai/gpt-4o-mini-transcribe' }] });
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
      if (url === 'https://api.x.ai/v1/stt') {
        assert.equal(headers.get('authorization'), 'Bearer fake-xai');
        assert.equal(body.get('format'), 'true');
        assert.equal(body.get('filler_words'), 'true');
        assert.equal(body.get('vad_threshold'), '0');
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
    return Response.json({ text: 'Um, Please use lay tech.' });
  });
  const id = randomUUID();
  const recognize = async (provider: string, pcm = [1,2,3,4], model = '') => {
    const data = new FormData();
    data.set('options', JSON.stringify({ id, part: 0, final: true, options: {
      provider, language: 'en', model, cue: 'uh', acceleration: 'cpu', unload: 0, dictionary: 'LaTeX | lay tech',
      fillers: true, translate: false, filterSilence: false,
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
    if (provider === 'openrouter') assert.ok((await recognize(provider, undefined, 'other/arbitrary')).failure);
    await manage({ action: 'key', id: provider, key: '' });
    assert.ok((await recognize(provider)).failure);
  }
  assert.equal(cloud, 4);
  assert.equal(calls.length, 0);
  const cleanup = await app.inject({ method: 'POST', url: '/api/voice/cleanup', payload: {
    id, text: 'clean text', dictionary: 'LaTeX | lay tech', instructions: 'Keep TeX', cue: 'scratch that',
    draft: { text: 'abc', selection: { start: 1, end: 2 } }, choice: { agent: 'codex', model: 'test', effort: null },
  } });
  assert.equal(cleanup.json().text, 'Clean LaTeX.');
  assert.ok(calls[0].includes('Correction cue: "scratch that"'));
  for (const [key, text] of Object.entries({ transcript: 'clean text', composer_before: 'a', composer_selection: 'b', composer_after: 'c' }))
    assert.ok(calls[0].includes('<' + key + '>\n' + text + '\n</' + key + '>'));
  for (const invalid of [{ choice: { agent: 'unknown' } }, { cue: 2 }, { draft: { text: 'a' } }]) {
    const result = await app.inject({ method: 'POST', url: '/api/voice/cleanup', payload: { id, text: 'a', instructions: '', ...invalid } });
    assert.equal(result.json().failure, 'invalid');
  }
});


test('existing models and cached snapshots must match the catalog and survive unlinking', async t => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'papilot-voice-cache-'));
  const old = process.env.HF_HUB_CACHE;
  process.env.HF_HUB_CACHE = dir;
  t.after(async () => {
    if (old === undefined) delete process.env.HF_HUB_CACHE;
    else process.env.HF_HUB_CACHE = old;
    await rm(dir, { recursive: true, force: true });
  });
  const model = { id: 'org/test', revision: 'abc', filename: 'test.gguf', size: 3, sha256: createHash('sha256').update('abc').digest('hex') };
  const file = path.join(dir, 'models--org--test', 'snapshots', model.revision, model.filename);
  const dest = path.join(dir, 'voice'), signal = new AbortController().signal;
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, 'xyz');
  assert.equal(await linkSpeechModel(dest, model, file, signal), false);
  await rm(file);
  await writeFile(file, 'abc');
  t.mock.method(globalThis, 'fetch', () => assert.fail('cache hit must stay offline'));
  await downloadSpeechModel(dest, model, signal, () => {});
  assert.equal(await readFile(path.join(dest, model.filename), 'utf8'), 'abc');
  await rm(path.join(dest, model.filename));
  assert.equal(await readFile(file, 'utf8'), 'abc');
});

test('model setup respects supported languages and microphone priority follows hot-plug', () => {
  const english = { id: 'en', languages: ['en'], supportsLanguageDetection: false };
  const multi = { id: 'multi', languages: ['en', 'zh'], supportsLanguageDetection: true,
    benchmark: { secondsPer30s: { cpu: 3, accelerated: 1 }, accuracy: { zh: { errorPercent: 8 } } } };
  assert.equal(effectiveSpeechLanguage(english, 'auto'), 'en');
  assert.equal(recommendSpeechModels([english, multi], ['zh'], 'cpu').get('multi'), 'recommended');
  assert.equal(chooseSetupSpeechModel([english, multi], { selectedModelId: 'en', intent: 'auto', preferred: ['zh'], benchmarkTier: 'cpu' })?.model, multi);
  const devices = ['default', 'communications', 'wired', 'BT'].map(deviceId => ({ deviceId, label: deviceId }));
  const order = rememberMicrophones(microphoneOrder({ voiceMicrophone: 'wired', voiceMicrophones: [] }), devices);
  assert.equal(order.length, 3);
  const ranked = moveMicrophone(order, 'device:BT', -2);
  assert.equal(preferredMicrophoneId(ranked, devices), 'BT');
  assert.equal(preferredMicrophoneId(ranked, devices.slice(0, 3)), 'wired');
  assert.equal(preferredMicrophoneId(ranked, [{ deviceId: 'other', label: 'other' }]), '');
});

test('OpenRouter sign-in checks state and PKCE, keeps the exchanged key on the host and requests ZDR models', async t => {
  const request = globalThis.fetch;
  let saved = '';
  const login = new OpenRouterLogin(async key => { saved = key; });
  t.after(() => login.close());
  const { url, state } = await login.start();
  const params = new URL(url).searchParams;
  const callback = new URL(params.get('callback_url')!);
  callback.searchParams.set('code', 'code');
  callback.searchParams.set('state', 'bad');
  assert.equal((await request(callback)).status, 400);
  assert.equal(login.status(state), 'pending');
  t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
    if (url.startsWith('https://openrouter.ai/api/v1/models?')) {
      assert.equal(new URL(url).searchParams.get('zdr'), 'true');
      return Response.json({ data: [{ id: 'provider/model', name: 'Model' }] });
    }
    assert.equal(url, 'https://openrouter.ai/api/v1/auth/keys');
    const data = JSON.parse(init.body as string);
    assert.equal(data.code, 'code');
    assert.equal(createHash('sha256').update(data.code_verifier).digest('base64url'), params.get('code_challenge'));
    return Response.json({ key: 'test-secret' });
  });
  callback.searchParams.set('state', state);
  const result = await request(callback);
  assert.equal(result.status, 200);
  assert.ok(!(await result.text()).includes('test-secret'));
  assert.equal(saved, 'test-secret');
  assert.equal(login.status(state), 'saved');
  assert.deepEqual(await transcriptionModels(), [{ id: 'provider/model', name: 'Model' }]);
});
