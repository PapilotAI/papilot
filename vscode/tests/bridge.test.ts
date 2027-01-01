import assert from 'node:assert/strict';
import test from 'node:test';
import { Backend } from '../src/backend.ts';

test('conversation DELETE reaches the worker without a JSON payload', async t => {
  const sent: any[] = [];
  let receive!: (event: any) => void;
  const backend = new Backend('', '', '', () => {});
  const mock = backend as any;
  mock.ready = Promise.resolve();
  mock.child = { send(request: any) {
    sent.push(request);
    mock.pending.get(request.id).resolve({ status: 200 });
  } };
  const globals = globalThis as any;
  const stubs = {
    document: { documentElement: { dataset: {} }, body: { classList: { contains: () => false } } },
    MutationObserver: class { observe() {} },
    window: { fetch: globalThis.fetch, addEventListener: (_: string, callback: typeof receive) => { receive = callback; } },
    acquireVsCodeApi: () => ({ async postMessage(message: any) {
      const value = await backend.request(message.route, message.body, message.file, message.method);
      receive({ data: { id: message.id, value } });
    } }),
  };
  Object.assign(globals, stubs);
  t.after(() => { for (const key of Object.keys(stubs)) delete globals[key]; });
  const { api } = await import('../web/bridge.ts');
  await api('/tasks/t/pending-sync?revision=sync%3A1&notifyPending=false', undefined, undefined, undefined, undefined, 'DELETE');
  assert.equal(sent[0].method, 'DELETE');
  assert.equal(sent[0].route, '/api/tasks/t/pending-sync?revision=sync%3A1&notifyPending=false');
  assert.equal(sent[0].body, undefined);
  assert.equal(sent[0].headers['content-type'], undefined);
});
