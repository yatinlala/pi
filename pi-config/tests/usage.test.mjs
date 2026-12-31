// Run: bun pi-config/tests/usage.test.mjs. Uses a fake Codex endpoint, a fake agy and dummy credentials.
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import { join } from 'node:path';
import { setImmediate, setTimeout } from 'node:timers/promises';

// The extension looks for agy in the home directory when it loads.
const home = mkdtempSync(join(os.tmpdir(), 'pi-usage-'));
os.homedir = () => home;
process.on('exit', () => rmSync(home, { recursive: true }));
const buckets = [{ window: 'weekly', remaining_fraction: 0.25 }, { window: '5h' }];
mkdirSync(join(home, '.local/bin'), { recursive: true });
writeFileSync(join(home, '.local/bin/agy'), `#!/bin/sh
[ "$HOME $*" = "${home}/.local/state/pi/agy --log-file /dev/null usage --json" ] && echo '${JSON.stringify({ command: { data: { groups: [{ buckets }] } } })}'
`, { mode: 0o755 });
const { default: usage } = await import('../extensions/usage.ts');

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
assert.equal(status, 'Used: 5h 12% <muted>week 95%');
used = 77;
await emit('turn_end', 'openai-codex');
assert.equal(status, 'Used: 5h 77% <muted>week 95%', 'each turn updates the usage');
used = undefined;
await emit('turn_end', 'openai-codex');
assert.equal(status, 'Used: 5h 77% <muted>week 95%', 'a failed request keeps the last usage');
await emit('model_select', 'claude-code');
assert.equal(status, undefined);
claudeReply({ 'anthropic-ratelimit-unified-5h-utilization': '0.75', 'anthropic-ratelimit-unified-7d-utilization': '0.4' });
assert.equal(status, 'Used: 5h 75% week 40%');
claudeReply({});
assert.equal(status, 'Used: 5h 75% week 40%');
await emit('model_select', 'antigravity');
for (let i = 0; i < 200 && !status; i++) await setTimeout(10);
assert.equal(status, 'Used: <muted>5h 100% week 75%', 'agy leaves out a remaining fraction of zero');
await emit('model_select', 'mock');
assert.equal(status, undefined);
assert.equal(requests, 3, 'other models ask nothing');
handlers.session_shutdown();
claudeReply({ 'anthropic-ratelimit-unified-5h-utilization': '1' });
assert.equal(status, undefined);
console.log('PASS: the footer shows Codex, Claude and Antigravity usage for the current model only');
