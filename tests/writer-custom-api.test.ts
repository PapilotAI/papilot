import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { once } from 'node:events';
import { createServer } from 'node:http';
import test from 'node:test';
import { promisify } from 'node:util';
import { AuthStorage } from '@mariozechner/pi-coding-agent';
import Fastify from 'fastify';
import { buildApp, gitQueue } from '../src/server/app.ts';
import { Manuscripts } from '../src/server/manuscript.ts';
import { Store } from '../src/server/store.ts';
import { Workspace } from '../src/server/workspace.ts';
import { WriterAgent, type WriterOptions } from '../src/server/writer/agent.ts';
import { customStreamEnv } from '../src/server/writer/custom-stream.ts';

function fixture(t: { after: (callback: () => void) => void }) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'papilot-custom-api-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function createWriter(dir: string, setup?: WriterOptions['setup']) {
  // Pi can detect keys from the runner environment even with in-memory auth.
  const auth = AuthStorage.inMemory();
  const hasAuth = auth.hasAuth.bind(auth);
  auth.hasAuth = provider => provider.startsWith('custom-api-') && hasAuth(provider);
  return new WriterAgent({ dir, auth, setup, env: {}, fetch: async url => { assert.fail(`Unexpected model discovery: ${url}`); } });
}

test('custom API settings enforce access, retain the key only for the same URL and survive a restart', async t => {
  const dir = fixture(t), store = new Store(':memory:'), writer = createWriter(dir);
  const workspace = new Workspace(store, undefined, undefined, { papilot: writer });
  const app = await buildApp({ listener: { kind: 'local', port: 7274, publicOrigin: '', owner: '' }, store, workspace, manuscripts: new Manuscripts(), csrf: 'fixture', serialGit: gitQueue(), dist: null, version: 'test' });
  const headers = { host: '127.0.0.1:7274', origin: 'http://127.0.0.1:7274', 'x-papilot-token': 'fixture' };
  const url = '/api/writer/custom-api', file = path.join(dir, 'custom-api.json');
  const baseUrl = 'https://api.example.test/gateway/v1', key = 'fixture-private-key';
  const put = (payload: object) => app.inject({ method: 'POST', url, headers, payload });
  const status = () => app.inject({ url: '/api/writer/auth', headers });
  const remove = () => app.inject({ method: 'POST', url: '/api/writer/providers/custom-api/remove', headers });
  try {
    const empty = (await status()).json();
    assert.equal(empty.providers.find((provider: any) => provider.kind === 'custom').configured, false);
    const denied = await app.inject({ method: 'POST', url, headers: { ...headers, 'x-papilot-token': 'wrong' }, payload: { baseUrl, key, model: 'test' } });
    assert.equal(denied.statusCode, 403);
    for (const suffix of ['/models', '/test']) {
      const result = await app.inject({ method: 'POST', url: url + suffix, headers: { ...headers, 'x-papilot-token': 'wrong' }, payload: { baseUrl, model: 'test', key } });
      assert.equal(result.statusCode, 403);
    }
    for (const invalid of ['file:///tmp/test', 'http://api.example.test/v1', 'https://user:pass@api.example.test/v1', baseUrl + '?secret=yes', baseUrl + '#', baseUrl + '/' + '论文'.repeat(150)]) {
      const response = await put({ baseUrl: invalid, model: 'test', key });
      assert.equal(response.statusCode, 400, invalid);
      assert.match(response.body, /Enter an HTTPS API base URL/);
    }
    assert.equal((await put({ baseUrl, model: 'with spaces', key })).statusCode, 400);
    assert.equal((await put({ baseUrl, model: 'test', key: 'with spaces' })).statusCode, 400);
    assert.equal((await put({ baseUrl, model: 'test' })).statusCode, 400);
    for (const settings of [{ contextWindow: 0 }, { maxTokens: 1.2 }, { contextWindow: 32, maxTokens: 33 }, { effort: 'ultra' }, { efforts: ['low'], effort: 'high' }]) {
      assert.equal((await put({ baseUrl, model: 'test', key, ...settings })).statusCode, 400);
    }
    assert.equal(fs.existsSync(file), false);

    const saved = await put({ baseUrl: baseUrl + '//chat/completions/', model: 'org/paper', key });
    assert.equal(saved.statusCode, 200, saved.body);
    assert.deepEqual(saved.json().customApi, { baseUrl, model: 'org/paper', api: 'openai-completions' });
    assert.doesNotMatch(saved.body + (await status()).body, /fixture-private-key/);
    if (process.platform !== 'win32') assert.equal(fs.statSync(file).mode & 0o777, 0o600);
    const initial = (await writer.request('model/list')).data[0];
    assert.equal(initial.displayName, 'org/paper');
    assert.equal(initial.source, 'api.example.test');
    assert.equal(initial.isDefault, true);
    assert.match(initial.model, /\/org\/paper$/);

    assert.equal((await put({ baseUrl: baseUrl + '/other', model: 'org/paper', key: '' })).statusCode, 400);
    assert.equal((await put({ baseUrl, model: 'org/edited', key: '' })).statusCode, 200);
    assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).key, key);
    const settings = { contextWindow: 96000, maxTokens: 8192, effort: 'high', efforts: ['low', 'high'] };
    await put({ baseUrl, model: 'org/edited', ...settings });
    const restored = createWriter(dir);
    try {
      await restored.start();
      assert.deepEqual(restored.credentials!.status().customApi, { baseUrl, model: 'org/edited', api: 'openai-completions', ...settings });
      assert.equal((await restored.request('model/list')).data[0].defaultReasoningEffort, 'high');
    } finally { restored.close(); }
    // Older releases persisted no wire protocol.
    fs.writeFileSync(file, JSON.stringify({ baseUrl, model: 'org/edited', key }));
    const restarted = createWriter(dir);
    try {
      await restarted.start();
      assert.equal((await restarted.request('model/list')).data[0].displayName, 'org/edited');
      assert.equal(restarted.credentials!.status().customApi?.baseUrl, baseUrl);
    } finally { restarted.close(); }

    const refreshed = once(workspace, 'change');
    const moved = await put({ baseUrl: 'https://new.example.test/v1', model: 'org/paper', key: 'new-key' });
    assert.equal(moved.statusCode, 200, moved.body);
    await refreshed;
    assert.notEqual(workspace.runtimes.papilot.models[0]?.id, initial.model);
    assert.equal(workspace.runtimes.papilot.models[0]?.source, 'new.example.test');
    const prompt = { instructions: 'Check the citation.', prompt: 'Paper excerpt.', what: 'check citations' };
    await assert.rejects(workspace.quickReply({ ...prompt, choice: { agent: 'papilot', model: initial.model } }), /custom API model is unavailable/);
    workspace.setQuickModel({ agent: 'papilot', model: initial.model, effort: null });
    await assert.rejects(workspace.quickReply(prompt), /custom API model is unavailable/);
    await assert.rejects(workspace.diagnoseLatexBuild(dir, 'Compiler output.', { agent: 'papilot', model: initial.model }), /custom API model is unavailable/);
    const removed = await remove();
    assert.equal(removed.statusCode, 200, removed.body);
    assert.equal(removed.json().providers.find((provider: any) => provider.kind === 'custom').configured, false);
    assert.equal(removed.json().customApi, undefined);
    assert.equal(fs.existsSync(file), false);
    assert.deepEqual((await writer.request('model/list')).data, []);
  } finally { await app.close(); workspace.close(); store.close(); }
});

test('Writer uses an OpenAI-compatible stream for edits, reports authentication errors and retries with a changed key', { timeout: 20000 }, async t => {
  const dir = fixture(t), cwd = path.join(dir, 'paper'), writer = createWriter(dir);
  fs.mkdirSync(cwd);
  const paper = path.join(cwd, 'main.tex');
  fs.writeFileSync(paper, '\\documentclass{article}\n\\begin{document}\nThe result is small.\n\\end{document}\n');
  const api = Fastify();
  const requests: { key?: string; body: any }[] = [];
  api.post('/gateway/v1/chat/completions', async (request, reply) => {
    const body = request.body as any, key = request.headers.authorization;
    requests.push({ key, body });
    if (key !== 'Bearer !fixture-key') return reply.code(401).send({ error: { message: `Invalid fixture credential: ${key}` } });
    const edited = body.messages.some((message: any) => message.role === 'tool');
    const delta = edited ? { role: 'assistant', content: 'The result is now modest.' } : { role: 'assistant', tool_calls: [{
      index: 0, id: 'call_edit', type: 'function', function: { name: 'edit_file', arguments: JSON.stringify({ path: 'main.tex', edits: [{ old_text: 'The result is small.', new_text: 'The result is modest.' }] }) },
    }] };
    const event = (delta: object, finish_reason: string | null) => `data: ${JSON.stringify({ id: 'chatcmpl-test', object: 'chat.completion.chunk', created: 1, model: body.model, choices: [{ index: 0, delta, finish_reason }] })}\n\n`;
    return reply.type('text/event-stream').send(event(delta, null) + event({}, edited ? 'stop' : 'tool_calls') + 'data: [DONE]\n\n');
  });
  const baseUrl = (await api.listen({ host: '127.0.0.1', port: 0 })) + '/gateway/v1';
  const events: any[] = [];
  writer.on('notification', event => events.push(event));
  writer.on('request', request => { setImmediate(() => writer.respond(request.id, { success: false, contentItems: [] })); });
  try {
    await writer.start();
    writer.credentials!.setCustomApi({ baseUrl, model: 'org/writer', key: 'wrong-key' });
    assert.equal((await writer.request('account/read')).requiresOpenaiAuth, false);
    const { data: [{ model }] } = await writer.request('model/list');
    const { thread } = await writer.request('thread/start', { cwd, model });
    async function run(text: string) {
      const completed = new Promise<any>(resolve => {
        const onEvent = (event: any) => {
          if (event.method !== 'turn/completed') return;
          writer.off('notification', onEvent);
          resolve(event.params.turn);
        };
        writer.on('notification', onEvent);
      });
      await writer.request('turn/start', { threadId: thread.id, input: [{ type: 'text', text }] });
      return completed;
    }
    const failed = await run('Use a more precise word than small.');
    assert.equal(failed.status, 'failed');
    assert.match(failed.error.message, /Invalid fixture credential/);
    assert.doesNotMatch(JSON.stringify(events), /wrong-key/);
    writer.credentials!.setCustomApi({ baseUrl, model: 'org/writer', key: '!fixture-key', contextWindow: 120000, maxTokens: 33000, effort: 'high', efforts: ['low', 'high'] });
    const updated = (await writer.request('model/list')).data[0];
    assert.equal(updated.defaultReasoningEffort, 'high');
    assert.deepEqual(updated.supportedReasoningEfforts.map((item: any) => item.reasoningEffort), ['off', 'low', 'high']);
    const succeeded = await run('Use a more precise word than small.');
    assert.equal(succeeded.status, 'completed', succeeded.error?.message);
    assert.match(fs.readFileSync(paper, 'utf8'), /The result is modest\./);
    assert.deepEqual(requests.map(request => request.key), ['Bearer wrong-key', 'Bearer !fixture-key', 'Bearer !fixture-key']);
    assert.ok(requests.every(({ body }) => body.model === 'org/writer' && body.stream === true));
    assert.equal(requests[1].body.stream_options.include_usage, true);
    assert.equal(requests[1].body.max_completion_tokens, 33000);
    assert.equal(requests[1].body.reasoning_effort, 'high');
    assert.ok(requests[1].body.tools.some((tool: any) => tool.function.name === 'edit_file'));
    assert.ok(events.some(event => event.method === 'item/agentMessage/delta' && event.params.delta.includes('now modest')));
    writer.credentials!.remove('custom-api');
    assert.match((await run('Continue editing.')).error.message, /custom API model is unavailable/);
    assert.equal(requests.length, 3);
  } finally { writer.close(); await api.close(); }
});

test('discover and test unsaved custom protocols, including paged lists and manually entered models', async t => {
  let sdk!: typeof import('@mariozechner/pi-ai');
  let registry!: import('@mariozechner/pi-coding-agent').ModelRegistry;
  const dir = fixture(t), writer = createWriter(dir, (models, ai) => { registry = models; sdk = ai; });
  t.after(() => writer.close());
  await writer.preload();
  const auth = writer.credentials!, api = Fastify();
  const expected = 'test-api-key', model = 'paper-1';
  const streamEvent = (data: object, type?: string) => (type ? 'event: ' + type + '\n' : '') + 'data: ' + JSON.stringify(data) + '\n\n';
  const message = { type: 'message', id: 'msg_test', role: 'assistant', content: [{ type: 'output_text', text: 'OK', annotations: [] }], status: 'completed' };
  const responses = [
    { type: 'response.output_item.added', item: { ...message, content: [] } },
    { type: 'response.content_part.added', part: { type: 'output_text', text: '' } },
    { type: 'response.output_text.delta', delta: 'OK' },
    { type: 'response.output_item.done', item: message },
    { type: 'response.completed', response: { id: 'resp_test', status: 'completed', output: [message], usage: { input_tokens: 3, output_tokens: 1 } } },
  ];
  const anthropicEvents = [
    { type: 'message_start', message: { type: 'message', id: 'msg_test', role: 'assistant', model, content: [], usage: { input_tokens: 3, output_tokens: 0 } } },
    { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
    { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'OK' } },
    { type: 'content_block_stop', index: 0 },
    { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 1 } },
    { type: 'message_stop' },
  ];
  const checks = [
    { api: 'openai-completions', group: 'chat', version: '/v1', post: '/chat/completions', result: streamEvent({ choices: [{ index: 0, delta: { role: 'assistant', content: 'OK' }, finish_reason: 'stop' }] }) + 'data: [DONE]\n\n' },
    { api: 'openai-responses', group: 'responses', version: '/v1', post: '/responses', result: responses.map(data => streamEvent(data, data.type)).join('') },
    { api: 'anthropic-messages', group: 'anthropic', version: '/v1', post: '/messages', result: anthropicEvents.map(data => streamEvent(data, data.type)).join('') },
    { api: 'google-generative-ai', group: 'google', version: '/v1beta', post: '/models/paper-1:streamGenerateContent', result: streamEvent({ candidates: [{ content: { role: 'model', parts: [{ text: 'OK' }] }, finishReason: 'STOP' }] }) },
  ];
  const payloads = new Map<string, any>();
  const prevAuth = process.env.ANTHROPIC_AUTH_TOKEN, prevVertex = process.env.GOOGLE_GENAI_USE_VERTEXAI;
  process.env.ANTHROPIC_AUTH_TOKEN = 'host-only-test-token'; process.env.GOOGLE_GENAI_USE_VERTEXAI = 'true';
  t.after(() => {
    if (prevAuth === undefined) delete process.env.ANTHROPIC_AUTH_TOKEN; else process.env.ANTHROPIC_AUTH_TOKEN = prevAuth;
    if (prevVertex === undefined) delete process.env.GOOGLE_GENAI_USE_VERTEXAI; else process.env.GOOGLE_GENAI_USE_VERTEXAI = prevVertex;
  });
  for (const entry of checks) {
    const root = '/' + entry.group + entry.version;
    const google = entry.group === 'google', anthropic = entry.group === 'anthropic';
    const header = google ? 'x-goog-api-key' : anthropic ? 'x-api-key' : 'authorization';
    const key = google || anthropic ? expected : 'Bearer ' + expected;
    api.get(root + '/models', async request => {
      assert.equal(request.headers[header], key);
      const query = request.query as Record<string, string>;
      if (google) return query.pageToken ? { models: [{ name: 'models/paper-2' }] } : { models: [{ name: 'models/paper-1', supportedGenerationMethods: ['generateContent'], inputTokenLimit: 120000, outputTokenLimit: 8000 }], nextPageToken: 'next' };
      if (anthropic && !query.after_id) return { data: [{ id: model, max_input_tokens: 120000, max_tokens: 8000, capabilities: { effort: { supported: true, high: { supported: true } } } }], has_more: true, last_id: model };
      return { data: [{ id: model, context_length: 120000, top_provider: { max_completion_tokens: 8000 }, supported_reasoning_levels: [{ effort: 'low' }, { effort: 'high' }], default_reasoning_effort: 'low' }, { id: 'paper-2' }] };
    });
    api.post(root + entry.post, async (request, reply) => {
      assert.equal(request.headers[header], key);
      if (!google) assert.equal((request.body as any).model, model);
      payloads.set(entry.group, request.body);
      assert.notEqual(request.headers.authorization, 'Bearer host-only-test-token');
      if (!google) assert.equal((request.body as any).stream, true);
      return reply.type('text/event-stream').send(entry.result);
    });
  }
  api.get('/relay/models', async (request, reply) => request.headers.authorization === 'Bearer ' + expected
    ? { data: [{ id: 'relay/gemini' }] } : reply.code(401).send());
  let leaked = false;
  api.get('/redirect/models', async (_request, reply) => reply.redirect('/target'));
  api.post('/google/v1beta/models/gemini-2.5-flash-lite:streamGenerateContent', async (request, reply) => {
    payloads.set('flash-lite', request.body);
    return reply.type('text/event-stream').send(streamEvent({ candidates: [{ content: { role: 'model', parts: [{ text: 'OK' }] }, finishReason: 'STOP' }] }));
  });
  api.post('/google/v1beta/models/gemini-2.5-flash:streamGenerateContent', async (request, reply) => {
    payloads.set('flash', request.body);
    return reply.type('text/event-stream').send(streamEvent({ candidates: [{ content: { role: 'model', parts: [{ text: 'OK' }] }, finishReason: 'STOP' }] }));
  });
  api.post('/google/v1beta/models/gemini-2.5-pro:streamGenerateContent', async (request, reply) => {
    payloads.set('pro-off', request.body);
    return reply.type('text/event-stream').send(streamEvent({ candidates: [{ content: { role: 'model', parts: [{ text: 'OK' }] }, finishReason: 'STOP' }] }));
  });
  api.post('/google/sigs/v1beta/models/paper-1:streamGenerateContent', async (_request, reply) => {
    const chunks = [
      { candidates: [{ content: { role: 'model', parts: [{ text: 'Plan', thought: true, thoughtSignature: 'tsig_1' }] } }] },
      { candidates: [{ content: { role: 'model', parts: [{ text: 'Answer', thoughtSignature: 'xsig_1' }] }, finishReason: 'STOP' }] },
    ];
    return reply.type('text/event-stream').send(chunks.map(c => streamEvent(c)).join(''));
  });
  api.post('/anthropic/redacted/v1/messages', async (_request, reply) => {
    const events = [
      { type: 'message_start', message: { type: 'message', id: 'msg_redacted', role: 'assistant', model, content: [], usage: { input_tokens: 18, output_tokens: 0 } } },
      { type: 'content_block_start', index: 0, content_block: { type: 'redacted_thinking', data: 'sig_opaque' } },
      { type: 'content_block_stop', index: 0 },
      { type: 'content_block_start', index: 1, content_block: { type: 'text', text: '' } },
      { type: 'content_block_delta', index: 1, delta: { type: 'text_delta', text: 'OK' } },
      { type: 'content_block_stop', index: 1 },
      { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 2 } },
      { type: 'message_stop' },
    ];
    return reply.type('text/event-stream').send(events.map(e => streamEvent(e, e.type)).join(''));
  });
  api.post('/chat/v1/stream-chunks/chat/completions', async (_request, reply) => {
    const chunks = [
      { choices: [{ index: 0, delta: { role: 'assistant', content: 'AB' }, finish_reason: null }] },
      { choices: [{ index: 0, delta: { content: 'CD' }, finish_reason: null }] },
      { choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: 'call_1', type: 'function', function: { name: 'edit_file', arguments: '{"path":' } }] }, finish_reason: null }] },
      { choices: [{ index: 0, delta: { tool_calls: [{ index: 0, function: { arguments: '"main.tex"}' } }] }, finish_reason: 'tool_calls' }] },
    ];
    return reply.type('text/event-stream').send(chunks.map(c => streamEvent(c)).join('') + 'data: [DONE]\n\n');
  });
  api.post('/responses/v1/initial-args/responses', async (_request, reply) => {
    const events = [
      { type: 'response.created', response: { id: 'resp_init' } },
      { type: 'response.output_item.added', item: { type: 'function_call', id: 'fc_1', call_id: 'call_resp_1', name: 'read_file', arguments: '{"path":' } },
      { type: 'response.function_call_arguments.delta', item_id: 'fc_1', delta: '"main.tex"}' },
      { type: 'response.function_call_arguments.done', item_id: 'fc_1', arguments: '{"path":"main.tex"}' },
      { type: 'response.output_item.done', item: { type: 'function_call', id: 'fc_1', call_id: 'call_resp_1', name: 'read_file', arguments: '{"path":"main.tex"}' } },
      { type: 'response.completed', response: { id: 'resp_init', status: 'completed', usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 } } },
    ];
    return reply.type('text/event-stream').send(events.map(e => streamEvent(e)).join(''));
  });
  api.post('/redirect/v1/messages', async (_request, reply) => reply.code(307).header('Location', '/target').send());
  api.post('/target', async () => { leaked = true; return {}; });
  api.get('/target', async () => { leaked = true; return { data: [] }; });
  api.post('/fail/chat/completions', async (_request, reply) => reply.code(401).send({ error: expected }));
  const host = await api.listen({ host: '127.0.0.1', port: 0 });
  t.after(() => api.close());
  for (const entry of checks) {
    const draft = { api: entry.api, baseUrl: host + '/' + entry.group + entry.version, key: expected };
    const details = await auth.fetchCustomModels(draft);
    assert.deepEqual(details, [{ id: model, contextWindow: 120000, maxTokens: 8000,
      ...(['chat', 'responses'].includes(entry.group) && { efforts: ['low', 'high'], effort: 'low' }), ...(entry.group === 'anthropic' && { efforts: ['high'] }) }, { id: 'paper-2' }]);
    await auth.testCustomConnection({ ...draft, model });
    await auth.testCustomConnection({ ...draft, model, effort: 'high', maxTokens: 1200 });
    const sent = payloads.get(entry.group);
    if (entry.group === 'chat') assert.equal(sent.reasoning_effort, 'high');
    if (entry.group === 'responses') assert.equal(sent.reasoning.effort, 'high');
    if (entry.group === 'google') {
      assert.equal(sent.generationConfig.maxOutputTokens, 1200);
      assert.ok(sent.generationConfig.thinkingConfig.thinkingBudget > 0 && sent.generationConfig.thinkingConfig.thinkingBudget < 1200);
      await assert.rejects(auth.testCustomConnection({ ...draft, model, effort: 'xhigh' }), /reasoning effort/);
      await auth.testCustomConnection({ ...draft, model: 'gemini-2.5-flash-lite', effort: 'minimal', maxTokens: 4096 });
      assert.equal(payloads.get('flash-lite').generationConfig.thinkingConfig.thinkingBudget, 512);
      await assert.rejects(auth.testCustomConnection({ ...draft, model: 'gemini-2.5-flash-lite', effort: 'minimal', maxTokens: 400 }), /512/);
      await auth.testCustomConnection({ ...draft, model: 'gemini-2.5-flash', effort: 'minimal', maxTokens: 64 });
      assert.equal(payloads.get('flash').generationConfig.thinkingConfig.thinkingBudget, 63);
      await auth.testCustomConnection({ ...draft, model: 'gemini-2.5-pro', efforts: ['low', 'high'], effort: 'off', maxTokens: 4096 });
      assert.equal(payloads.get('pro-off').generationConfig.thinkingConfig, undefined);
      assert.ok(payloads.get('pro-off').generationConfig.maxOutputTokens > 128);
      await assert.rejects(auth.testCustomConnection({ ...draft, model: 'gemini-2.5-pro', effort: 'minimal', maxTokens: 100 }), /128/);
    }
    if (entry.group === 'anthropic') {
      assert.equal(sent.max_tokens, 1200);
      assert.ok(sent.thinking.budget_tokens >= 1024 && sent.thinking.budget_tokens < 1200);
      await assert.rejects(auth.testCustomConnection({ ...draft, model, effort: 'high', maxTokens: 800 }), /1024/);
      assert.strictEqual(payloads.get(entry.group), sent);
    }
    assert.equal(auth.status().customApi, undefined);
  }
  assert.equal(fs.existsSync(path.join(dir, 'custom-api.json')), false);
  for (const entry of checks) {
    auth.setCustomApi({ api: entry.api, baseUrl: host + '/' + entry.group + entry.version, key: expected, model });
    const registered = registry.getAvailable().find(item => item.id === model)!;
    const credentials = await registry.getApiKeyAndHeaders(registered);
    assert.ok(credentials.ok);
    const reply = await sdk.completeSimple(registered, { messages: [{ role: 'user', content: 'Test', timestamp: Date.now() }] }, credentials);
    assert.equal(reply.stopReason, 'stop', reply.errorMessage);
    assert.ok(reply.content.some(part => part.type === 'text' && part.text === 'OK'));
  }
  assert.deepEqual(await auth.fetchCustomModels({ api: 'google-generative-ai', baseUrl: host + '/relay', key: expected }), [{ id: 'relay/gemini' }]);
  assert.deepEqual(customStreamEnv({
    HTTPS_PROXY: 'https://proxy.example:8443',
    http_proxy: 'http://proxy.example:8080',
    NO_PROXY: 'localhost,127.0.0.1',
    NODE_EXTRA_CA_CERTS: '/etc/ssl/corp-ca.pem',
    NODE_USE_SYSTEM_CA: '1',
    SSL_CERT_FILE: '/etc/ssl/cert.pem',
    NODE_USE_ENV_PROXY: '1',
    SystemRoot: 'C:\\Windows',
    ANTHROPIC_API_KEY: 'secret-a',
    ANTHROPIC_AUTH_TOKEN: 'secret-b',
    OPENAI_API_KEY: 'secret-c',
    GOOGLE_GENAI_USE_VERTEXAI: 'true',
    PAPILOT_WRITER_GATEWAY_KEY: 'secret-d',
  }), {
    HTTPS_PROXY: 'https://proxy.example:8443',
    http_proxy: 'http://proxy.example:8080',
    NO_PROXY: 'localhost,127.0.0.1',
    NODE_EXTRA_CA_CERTS: '/etc/ssl/corp-ca.pem',
    NODE_USE_SYSTEM_CA: '1',
    SSL_CERT_FILE: '/etc/ssl/cert.pem',
    NODE_USE_ENV_PROXY: '1',
    SystemRoot: 'C:\\Windows',
  });
  assert.equal(customStreamEnv({ HTTPS_PROXY: 'http://127.0.0.1:8080' }, ['--use-env-proxy']).NODE_USE_ENV_PROXY, '1');
  assert.equal(customStreamEnv({ HTTPS_PROXY: 'http://127.0.0.1:8080', NODE_OPTIONS: '"--use-env-proxy"' }, []).NODE_USE_ENV_PROXY, '1');
  assert.equal(customStreamEnv({ HTTPS_PROXY: 'http://127.0.0.1:8080', NODE_OPTIONS: '--use_env_proxy' }, []).NODE_USE_ENV_PROXY, '1');
  assert.equal(customStreamEnv({ NODE_OPTIONS: '"--use_env_proxy=true"' }, []).NODE_USE_ENV_PROXY, '1');
  assert.equal(customStreamEnv({ HTTPS_PROXY: 'http://127.0.0.1:8080', NODE_USE_ENV_PROXY: '1' }, ['--no-use-env-proxy']).NODE_USE_ENV_PROXY, undefined);
  assert.equal(customStreamEnv({ NODE_OPTIONS: '--use-env-proxy', NODE_USE_ENV_PROXY: '1' }, ['--no-use-env-proxy=1']).NODE_USE_ENV_PROXY, undefined);

  // Verify incremental delta reconstruction does not duplicate the first chunk and preserves streaming tool-call arguments.
  auth.setCustomApi({ api: 'openai-completions', baseUrl: host + '/chat/v1/stream-chunks', key: expected, model });
  const chunkModel = registry.getAvailable().find(item => item.id === model)!;
  const chunkCreds = await registry.getApiKeyAndHeaders(chunkModel);
  assert.ok(chunkCreds.ok);
  const partialTexts: string[] = [];
  const partialToolArgs: unknown[] = [];
  for await (const ev of sdk.streamSimple(chunkModel, { messages: [{ role: 'user', content: 'Hi', timestamp: Date.now() }] }, chunkCreds)) {
    if (ev.type === 'text_delta') partialTexts.push((ev.partial.content[ev.contentIndex] as { text: string }).text);
    if (ev.type === 'toolcall_delta') partialToolArgs.push({ ...(ev.partial.content[ev.contentIndex] as { arguments: Record<string, unknown> }).arguments });
  }
  assert.deepEqual(partialTexts, ['AB', 'ABCD']);
  assert.deepEqual(partialToolArgs.at(-1), { path: 'main.tex' });

  // Verify OpenAI Responses tool calls that place the opening argument fragment in output_item.added preserve it across deltas.
  auth.setCustomApi({ api: 'openai-responses', baseUrl: host + '/responses/v1/initial-args', key: expected, model });
  const respModel = registry.getAvailable().find(item => item.id === model)!;
  const respCreds = await registry.getApiKeyAndHeaders(respModel);
  assert.ok(respCreds.ok);
  const respDeltaArgs: unknown[] = [];
  let respEndArgs: unknown;
  for await (const ev of sdk.streamSimple(respModel, { messages: [{ role: 'user', content: 'Hi', timestamp: Date.now() }] }, respCreds)) {
    if (ev.type === 'toolcall_delta') respDeltaArgs.push({ ...(ev.partial.content[ev.contentIndex] as { arguments: Record<string, unknown> }).arguments });
    if (ev.type === 'toolcall_end') respEndArgs = ev.toolCall.arguments;
  }
  assert.deepEqual(respDeltaArgs, [{ path: 'main.tex' }]);
  assert.deepEqual(respEndArgs, { path: 'main.tex' });

  // Verify Anthropic redacted_thinking partial events preserve initial block fields, responseId and usage.
  auth.setCustomApi({ api: 'anthropic-messages', baseUrl: host + '/anthropic/redacted', key: expected, model });
  const anthModel = registry.getAvailable().find(item => item.id === model)!;
  const anthCreds = await registry.getApiKeyAndHeaders(anthModel);
  assert.ok(anthCreds.ok);
  let thinkingStartPartial: any, thinkingEndPartial: any;
  for await (const ev of sdk.streamSimple(anthModel, { messages: [{ role: 'user', content: 'Hi', timestamp: Date.now() }] }, anthCreds)) {
    if (ev.type === 'thinking_start') thinkingStartPartial = { responseId: ev.partial.responseId, input: ev.partial.usage.input, block: { ...ev.partial.content[ev.contentIndex] } };
    if (ev.type === 'thinking_end') thinkingEndPartial = { responseId: ev.partial.responseId, input: ev.partial.usage.input, block: { ...ev.partial.content[ev.contentIndex] } };
  }
  assert.equal(thinkingStartPartial?.responseId, 'msg_redacted');
  assert.equal(thinkingStartPartial?.input, 18);
  assert.equal(thinkingStartPartial?.block?.thinking, '[Reasoning redacted]');
  assert.equal(thinkingStartPartial?.block?.redacted, true);
  assert.equal(thinkingStartPartial?.block?.thinkingSignature, 'sig_opaque');
  assert.equal(thinkingEndPartial?.responseId, 'msg_redacted');
  assert.equal(thinkingEndPartial?.input, 18);

  // Verify Gemini streaming deltas preserve thinkingSignature and textSignature on partial blocks.
  auth.setCustomApi({ api: 'google-generative-ai', baseUrl: host + '/google/sigs/v1beta', key: expected, model });
  const gemModel = registry.getAvailable().find(item => item.id === model)!;
  const gemCreds = await registry.getApiKeyAndHeaders(gemModel);
  assert.ok(gemCreds.ok);
  let gemThinkingSig: string | undefined, gemTextSig: string | undefined;
  for await (const ev of sdk.streamSimple(gemModel, { messages: [{ role: 'user', content: 'Hi', timestamp: Date.now() }] }, gemCreds)) {
    if (ev.type === 'thinking_delta') gemThinkingSig = (ev.partial.content[ev.contentIndex] as { thinkingSignature?: string }).thinkingSignature;
    if (ev.type === 'text_delta') gemTextSig = (ev.partial.content[ev.contentIndex] as { textSignature?: string }).textSignature;
  }
  assert.equal(gemThinkingSig, 'tsig_1');
  assert.equal(gemTextSig, 'xsig_1');

  // Verify a child process started with --use-env-proxy routes both discovery and customStream through the proxy.
  let tunnels = 0;
  const proxy = createServer((_req, res) => { res.writeHead(502); res.end(); });
  proxy.on('connect', (_req, socket) => { tunnels++; socket.end('HTTP/1.1 502 Bad Gateway\r\n\r\n'); });
  await new Promise<void>(resolve => proxy.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise<void>(resolve => proxy.close(() => resolve())));
  const proxyUrl = `http://127.0.0.1:${(proxy.address() as { port: number }).port}`;
  const probeScript = `
    import { createAssistantMessageEventStream, parseStreamingJson } from '@mariozechner/pi-ai';
    import { estimateTokens } from '@mariozechner/pi-coding-agent';
    import { fetchCustomModels } from './src/server/writer/custom-api.ts';
    import { customStream } from './src/server/writer/custom-stream.ts';
    await fetchCustomModels({ api: 'openai-completions', baseUrl: 'https://proxy-target.invalid/v1', key: 'k' }).catch(() => {});
    await customStream({ createAssistantMessageEventStream, parseStreamingJson, estimateTokens }, 'openai-completions',
      { id: 'paper', name: 'paper', api: 'openai-completions', provider: 'custom-api-test', baseUrl: 'https://proxy-target.invalid/v1', reasoning: false, input: ['text'], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 8000, maxTokens: 1000 },
      { messages: [{ role: 'user', content: 'Hi', timestamp: Date.now() }] },
      { apiKey: 'k', maxRetries: 0, signal: AbortSignal.timeout(4000) }, true).result().catch(() => {});
  `;
  await promisify(execFile)(process.execPath, ['--use-env-proxy=true', '--import', 'tsx', '--input-type=module', '-e', probeScript], {
    cwd: path.resolve(import.meta.dirname, '..'),
    env: {
      ...process.env,
      HTTPS_PROXY: proxyUrl, https_proxy: proxyUrl, HTTP_PROXY: proxyUrl, http_proxy: proxyUrl,
      NO_PROXY: '', no_proxy: '', ALL_PROXY: '', all_proxy: '', NODE_USE_ENV_PROXY: '',
    },
    timeout: 15000,
  });
  assert.equal(tunnels, 2);
  const saved = { baseUrl: host + '/responses/v1', model, api: 'openai-responses', key: expected };
  auth.setCustomApi(saved);
  await auth.testCustomConnection({ ...saved, key: '' });
  await assert.rejects(auth.testCustomConnection({ ...saved, key: '', baseUrl: host + '/other' }), /Enter an API key/);
  await assert.rejects(auth.fetchCustomModels({ ...saved, api: 'invalid' }), /protocol/);
  await assert.rejects(auth.fetchCustomModels({ ...saved, baseUrl: host + '/redirect' }));
  await assert.rejects(auth.testCustomConnection({ ...saved, api: 'anthropic-messages', baseUrl: host + '/redirect' }));
  assert.equal(leaked, false);
  await assert.rejects(auth.testCustomConnection({ ...saved, baseUrl: host + '/fail', api: 'openai-completions' }), (err: Error) => /401/.test(err.message) && !err.message.includes(expected));
});

test('custom connection probes honor the host proxy and its local bypass list', async t => {
  const writer = createWriter(fixture(t));
  t.after(() => writer.close());
  await writer.start();
  const relay = Fastify();
  relay.post('/v1/chat/completions', async (request, reply) => {
    assert.equal(request.headers.authorization, 'Bearer fixture-key');
    return reply.header('Connection', 'close').type('text/event-stream').send(
      'data: {"choices":[{"index":0,"delta":{"content":"OK"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n');
  });
  const origin = await relay.listen({ host: '127.0.0.1', port: 0 });
  t.after(() => relay.close());
  let proxied = 0;
  // The fixture proxy can only reach the in-process relay.
  const proxy = createServer((req, res) => {
    proxied++;
    req.url = new URL(req.url!, origin).pathname;
    relay.server.emit('request', req, res);
  });
  proxy.on('connect', (req, socket, head) => {
    if (req.url !== new URL(origin).host) return socket.destroy();
    proxied++;
    socket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
    if (head.length) socket.unshift(head);
    relay.server.emit('connection', socket);
  });
  proxy.listen(0, '127.0.0.1');
  await once(proxy, 'listening');
  t.after(() => new Promise<void>(resolve => proxy.close(() => resolve())));
  const address = proxy.address();
  assert.ok(address && typeof address === 'object');
  const url = 'http://127.0.0.1:' + address.port;
  const network = { HTTP_PROXY: url, http_proxy: url, NO_PROXY: '', no_proxy: '', NODE_USE_ENV_PROXY: '1' };
  const previous = Object.keys(network).map(name => [name, process.env[name]] as const);
  t.after(() => {
    for (const [name, value] of previous) {
      if (value === undefined) delete process.env[name]; else process.env[name] = value;
    }
  });
  Object.assign(process.env, network);
  const draft = { api: 'openai-completions', baseUrl: origin + '/v1', key: 'fixture-key', model: 'writer' };
  await writer.credentials!.testCustomConnection(draft);
  assert.equal(proxied, 1);
  process.env.NO_PROXY = process.env.no_proxy = '127.0.0.1';
  await writer.credentials!.testCustomConnection(draft);
  assert.equal(proxied, 1);
});

test('Writer compacts a custom model conversation at its saved window and continues with the summary', { timeout: 20000 }, async t => {
  const dir = fixture(t), writer = createWriter(dir), api = Fastify();
  writer.on('request', request => { setImmediate(() => writer.respond(request.id, { success: false, contentItems: [] })); });
  const events: any[] = [];
  writer.on('notification', event => events.push(event));
  const normal: any[] = [], summaries: any[] = [];
  api.post('/v1/chat/completions', async (request, reply) => {
    const body = request.body as any, summary = !body.tools?.length;
    (summary ? summaries : normal).push(body);
    const chunk = {
      choices: [{ index: 0, delta: { role: 'assistant', content: summary ? 'Summary: retain checkpoint A.' : 'OK' }, finish_reason: 'stop' }],
      usage: { prompt_tokens: !summary && normal.length === 2 ? 12200 : 600, completion_tokens: 5 },
    };
    return reply.type('text/event-stream').send('data: ' + JSON.stringify(chunk) + '\n\ndata: [DONE]\n\n');
  });
  const baseUrl = await api.listen({ host: '127.0.0.1', port: 0 }) + '/v1';
  t.after(async () => { writer.close(); await api.close(); });
  await writer.start();
  writer.credentials!.setCustomApi({ baseUrl, key: 'local-fixture', model: 'paper', contextWindow: 16000, maxTokens: 700, effort: 'high' });
  const { data: [{ model }] } = await writer.request('model/list');
  const { thread } = await writer.request('thread/start', { cwd: dir, model });
  async function turn(text: string, effort?: string) {
    const complete = new Promise<void>((resolve, reject) => {
      const onEvent = (event: any) => {
        if (event.method !== 'turn/completed') return;
        writer.off('notification', onEvent);
        if (event.params.turn.status === 'completed') resolve(); else reject(new Error(event.params.turn.error?.message));
      };
      writer.on('notification', onEvent);
    });
    await writer.request('turn/start', { threadId: thread.id, input: [{ type: 'text', text }], effort });
    await complete;
  }
  await turn('OLD-MARKER: remember checkpoint A.');
  assert.equal(summaries.length, 0);
  const usage = events.find(event => event.method === 'thread/tokenUsage/updated').params;
  assert.equal(usage.tokenUsage.modelContextWindow, 16000);
  assert.equal(usage.breakdown.find((part: any) => part.id === 'reserve').tokens, 4000);
  await turn('Recent note: ' + 'technical passage '.repeat(1300), 'low');
  assert.ok(events.some(event => event.params.item?.text === 'Summarized earlier turns to make room in the context'));
  await turn('Continue the paper.');
  assert.equal(summaries.length, 1);
  assert.match(JSON.stringify(summaries[0].messages), /OLD-MARKER/);
  assert.ok(summaries[0].max_completion_tokens <= 700);
  assert.equal(normal[1].reasoning_effort, 'low');
  assert.match(JSON.stringify(normal[2].messages), /Summary: retain checkpoint A/);
  assert.match(JSON.stringify(normal[2].messages), /Recent note/);
  assert.doesNotMatch(JSON.stringify(normal[2].messages), /OLD-MARKER/);
});

test('Writer reports the final response after an overflow summary and retry', { timeout: 30000 }, async t => {
  const dir = fixture(t), writer = createWriter(dir), api = Fastify();
  writer.on('request', request => { setImmediate(() => writer.respond(request.id, { success: false, contentItems: [] })); });
  const events: any[] = [];
  writer.on('notification', event => events.push(event));
  let calls = 0, outcome: 'success' | 'transient' | 'error' | 'cancel' = 'success';
  api.post('/v1/chat/completions', async (request, reply) => {
    const summary = !(request.body as any).tools?.length;
    if (!summary && ++calls === 2) return reply.code(400).send({ error: { code: 'context_length_exceeded', message: 'maximum context length exceeded' } });
    if (!summary && calls === 3 && outcome === 'error') return reply.code(401).send({ error: { message: 'Retry credential rejected' } });
    if (!summary && calls === 3 && outcome === 'transient') return reply.header('x-should-retry', 'false').code(503).send({ error: { message: 'Service temporarily overloaded (503)' } });
    const text = summary ? 'Original task summary.' : calls === 4 ? 'Recovered after transient error.' : calls === 3 ? 'Recovered answer.' : 'OK';
    const chunks = [
      { choices: [{ index: 0, delta: { role: 'assistant', content: text.slice(0, 6) }, finish_reason: null }] },
      { choices: [{ index: 0, delta: { content: text.slice(6) }, finish_reason: 'stop' }] },
    ];
    return reply.type('text/event-stream').send(chunks.map(chunk => 'data: ' + JSON.stringify(chunk) + '\n\n').join('') + 'data: [DONE]\n\n');
  });
  const baseUrl = await api.listen({ host: '127.0.0.1', port: 0 }) + '/v1';
  t.after(async () => { writer.close(); await api.close(); });
  await writer.start();
  writer.credentials!.setCustomApi({ baseUrl, key: 'local-key', model: 'paper', contextWindow: 24000 });
  const { data: [{ model }] } = await writer.request('model/list');
  for (outcome of ['success', 'transient', 'error', 'cancel'] as const) {
    calls = 0; events.length = 0;
    const { thread } = await writer.request('thread/start', { cwd: dir, model });
    for (const text of ['Start the paper.', 'Continue the paper.']) {
      const done = new Promise<any>(resolve => {
        const listen = (event: any) => {
          if (outcome === 'cancel' && event.params.item?.text === 'Summarized earlier turns to make room in the context') {
            setImmediate(() => { void writer.request('turn/interrupt', { turnId: event.params.turnId }); });
          }
          if (event.method === 'turn/completed') { writer.off('notification', listen); resolve(event.params.turn); }
        };
        writer.on('notification', listen);
      });
      await writer.request('turn/start', { threadId: thread.id, input: [{ type: 'text', text }] });
      const final = await done;
      if (text === 'Continue the paper.') {
        if (outcome === 'cancel') {
          assert.equal(final.status, 'interrupted');
          // The SDK defers overflow recovery by 100 ms; a cancelled turn must not send it.
          await new Promise(resolve => setTimeout(resolve, 200));
          assert.equal(calls, 2);
          continue;
        }
        assert.equal(calls, outcome === 'transient' ? 4 : 3);
        assert.equal(final.status, outcome === 'error' ? 'failed' : 'completed', final.error?.message);
        if (outcome === 'error') assert.match(final.error.message, /Retry credential rejected/);
        else if (outcome === 'transient') {
          assert.ok(events.some(event => event.params.item?.text?.includes('Retrying after a provider error')));
          assert.ok(events.some(event => event.params.item?.text === 'Recovered after transient error.'));
        }
        else assert.ok(events.some(event => event.params.item?.text === 'Recovered answer.'));
      }
    }
    await writer.closeThread(thread.id);
  }
});
