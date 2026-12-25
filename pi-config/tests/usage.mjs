// Run: node pi-config/tests/usage.mjs. Uses a fake Codex endpoint and dummy credentials.
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { setImmediate } from 'node:timers/promises';
import usage from '../extensions/usage.ts';

const handlers = {}, events = new EventEmitter();
let status, used = 12.4, requests = 0;
const claims = Buffer.from(JSON.stringify({ 'https://api.openai.com/auth': { chatgpt_account_id: 'account' } })).toString('base64url');
globalThis.fetch = async (_url, { headers }) => {
  requests++;
  assert.equal(headers['ChatGPT-Account-Id'], 'account');
  if (used === undefined) return new Response(null, { status: 500 });
  return Response.json({ rate_limit: {
    primary_window: { used_percent: used, limit_window_seconds: 18000 },
    secondary_window: { used_percent: 95, limit_window_seconds: 604800 },
  } });
};
usage({ events, on: (name, handler) => { handlers[name] = handler; } });
const emit = async (name, provider) => {
  handlers[name]({}, {
    model: { provider },
    modelRegistry: { getProviderAuth: async () => ({ auth: { apiKey: `h.${claims}.s` } }) },
    ui: { theme: { fg: (color, text) => color === 'dim' ? text : `<${color}>${text}` }, setStatus: (_key, text) => { status = text; } },
  });
  await setImmediate();
  await setImmediate();
};
const claudeReply = (headers) => events.emit('claude:reply', new Headers(headers));

await emit('session_start', 'openai-codex');
assert.equal(status, 'Usage: 5h 12% <error>week 95%');
used = undefined;
await emit('agent_settled', 'openai-codex');
assert.equal(status, 'Usage: 5h 12% <error>week 95%', 'a failed request keeps the last usage');
await emit('model_select', 'claude-code');
assert.equal(status, undefined);
claudeReply({ 'anthropic-ratelimit-unified-5h-utilization': '0.75', 'anthropic-ratelimit-unified-7d-utilization': '0.4' });
assert.equal(status, 'Usage: <warning>5h 75% week 40%');
claudeReply({});
assert.equal(status, 'Usage: <warning>5h 75% week 40%');
await emit('model_select', 'mock');
assert.equal(status, undefined);
assert.equal(requests, 2, 'other models ask nothing');
handlers.session_shutdown();
claudeReply({ 'anthropic-ratelimit-unified-5h-utilization': '1' });
assert.equal(status, undefined);
console.log('PASS: the footer shows Codex and Claude usage for the current model only');
