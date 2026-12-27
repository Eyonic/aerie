import assert from 'node:assert/strict';
import { once } from 'node:events';
import test, { after, beforeEach, mock } from 'node:test';
import express from 'express';

let turn: (step: number, signal: AbortSignal) => Promise<any> = async () => ({ content: '', toolCalls: [] });
let final: () => AsyncGenerator<string> = async function* () {};
let steps = 0;
let finals = 0;
let ran: string[] = [];
let runTool: (name: string) => Promise<any> = async () => ({ ok: true });
const at = (path: string) => new URL(path, import.meta.url).href;

mock.module(at('../src/config.js'), { namedExports: { config: { deepseek: { apiKey: '' } } } });
mock.module(at('../src/lib/db.js'), { namedExports: { audit: () => {} } });
mock.module(at('../src/lib/auth.js'), { namedExports: {} });
mock.module(at('../src/services/whisper.js'), { namedExports: {} });
mock.module(at('../src/services/policy.js'), { namedExports: { adminPolicy: () => ({}), aiDecision: () => ({ provider: 'local', external: false }) } });
mock.module(at('../src/services/translation-preferences.js'), {
  namedExports: { assertTranslationProviderAllowed: () => 'local', configuredTranslationTarget: () => 'en', getTranslationPreferences: () => ({}), languageName: () => 'English' },
});
mock.module(at('../src/services/ai.js'), {
  namedExports: {
    chatWithTools: (_m: any, _t: any, options: any) => turn(steps++, options.signal),
    chatStream: () => { finals++; return final(); },
  },
});
mock.module(at('../src/services/aitools.js'), {
  namedExports: { toolsForUser: () => [], execTool: (name: string) => { ran.push(name); return runTool(name); } },
});

const { default: router } = await import('../src/routes/ai.js');
const app = express();
app.use(express.json(), (req: any, _res, next) => { req.user = { id: 1, username: 'ada' }; next(); }, router);
const server = app.listen(0, '127.0.0.1');
await once(server, 'listening');
const url = `http://127.0.0.1:${(server.address() as any).port}/agent`;
after(() => { server.closeAllConnections(); server.close(); mock.reset(); });
beforeEach(() => { steps = 0; finals = 0; ran = []; runTool = async () => ({ ok: true }); final = async function* () {}; });

const post = (signal?: AbortSignal) => fetch(url, { method: 'POST', signal, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ messages: [{ role: 'user', content: 'hi' }] }) });
const events = async () => (await (await post()).text()).trim().split('\n').map(line => JSON.parse(line));
const calls = (...names: string[]) => ({ content: '', rawMessage: {}, toolCalls: names.map((name, id) => ({ id: String(id), name, args: {} })) });

test('a written answer is sent once, without a second model run', async () => {
  turn = async () => ({ content: 'Hello there', toolCalls: [] });
  const seen = await events();
  assert.equal(seen.filter(e => e.type === 'text').map(e => e.content).join(''), 'Hello there');
  assert.equal(seen.at(-1).type, 'done');
  assert.equal(finals, 0);
});

test('when every step goes to tools, the member still gets an answer', async () => {
  turn = async () => calls('search_files');
  final = async function* () { yield 'Here is '; yield 'what I found'; };
  const seen = await events();
  assert.equal(ran.length, 6);
  assert.equal(seen.filter(e => e.type === 'text').map(e => e.content).join(''), 'Here is what I found');
  assert.equal(seen.some(e => e.type === 'error'), false);
});

test('a failing model is reported as an error, not as an answer', async () => {
  turn = async () => { throw new Error('ollama_unavailable'); };
  assert.deepEqual(await events(), [{ type: 'error', error: 'ai_unavailable' }, { type: 'done' }]);
  turn = async () => ({ content: ' ', toolCalls: [] });
  assert.deepEqual((await events()).map(e => e.type), ['error', 'done']);
});

test('stop also stops the steps that were still to come', async () => {
  const controller = new AbortController();
  let closed: () => void = () => {};
  const gone = new Promise<void>(resolve => { closed = resolve; });
  turn = async (_step, signal) => { signal.addEventListener('abort', () => closed()); return calls('search_files', 'generate_image'); };
  runTool = async () => { controller.abort(); await gone; return { ok: true }; };
  await assert.rejects(async () => (await post(controller.signal)).text());
  await gone;
  await new Promise(resolve => setTimeout(resolve, 50));
  assert.deepEqual(ran, ['search_files']);
  assert.equal(steps, 1);
});
