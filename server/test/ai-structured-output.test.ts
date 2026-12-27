import assert from 'node:assert/strict';
import test, { mock } from 'node:test';

const requests: any[] = [];
mock.module(new URL('../src/config.js', import.meta.url).href, { namedExports: { config: {
  deepseek: { url: 'https://ai.example', apiKey: 'test', model: 'deepseek-v4-pro' },
  ollama: { url: 'http://local.example', model: 'local-model' },
} } });
mock.module(new URL('../src/services/outbound-http.js', import.meta.url).href, { namedExports: {
  OutboundHttpError: class extends Error {},
  outboundVoid: async () => {}, validateOutboundUrl: (url: string) => url,
  outboundJson: async (url: string, opts: any) => {
    if (url.endsWith('/api/tags')) return { body: { models: [{ name: 'local-model' }] } };
    requests.push({ url, body: JSON.parse(opts.body), signal: opts.signal });
    return { body: { choices: [{ message: { content: '{"movies":[]}' } }], message: { content: '{"movies":[]}' } } };
  },
} });
const { instruct } = await import('../src/services/ai.js');

test('structured recommendations opt out of thinking and bound output on both providers', async () => {
  const signal = new AbortController().signal;
  for (const provider of ['external', 'local'] as const) {
    assert.equal(await instruct('Return JSON', 'Recommend movies', 0.7,
      { provider, signal, json: true, thinking: false, maxTokens: 2400 }), '{"movies":[]}');
  }
  const [external, local] = requests;
  assert.deepEqual(external.body.thinking, { type: 'disabled' });
  assert.deepEqual(external.body.response_format, { type: 'json_object' });
  assert.equal(external.body.max_tokens, 2400);
  assert.equal(local.body.think, false);
  assert.equal(local.body.format, 'json');
  assert.equal(local.body.options.num_predict, 2400);
  assert.equal(external.signal, signal);
  assert.equal(local.signal, signal);
});

test('ordinary instruct calls keep existing provider defaults', async () => {
  await instruct('Help', 'Hello', 0.4, { provider: 'external' });
  const { body } = requests.at(-1);
  for (const key of ['thinking', 'response_format', 'max_tokens']) assert.ok(!(key in body));
});
