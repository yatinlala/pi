// Run: bun pi-config/tests/transcript.test.mjs. Checks what transcript.ts, compact-tool-calls.ts and working.ts show, with Pi's Markdown parser.
import assert from 'node:assert/strict';
import { mock } from 'node:test';
import { Markdown } from '../../packages/tui/src/components/markdown.ts';
import { Text } from '../../packages/tui/src/components/text.ts';
import compact from '../extensions/compact-tool-calls.ts';
import transcript, { literal } from '../extensions/transcript.ts';
import working from '../extensions/working.ts';

const same = (text) => text;
const mark = (tag) => (text) => `<${tag}>${text}</${tag}>`;
const theme = { heading: same, link: same, linkUrl: same, code: mark('code'), codeBlock: same, codeBlockBorder: same, quote: same, quoteBorder: same,
  hr: same, listBullet: same, bold: mark('b'), italic: mark('i'), strikethrough: mark('s'), underline: same };
const draw = (text) => new Markdown(literal(text), 0, 0, theme, undefined, { preserveOrderedListMarkers: true, preserveBackslashEscapes: true })
  .render(100).map((line) => line.replace(/\x1b\]8;.*?\x1b\\/g, '').trimEnd()).join('\n');
for (const text of ['7*6*1001', '2**10 or 3**2', 'call __init__ or foo.__init__()', 'src/**/*.ts and lib/**/*.js', 'a *b* c', 'snake_case_name _x_',
  '* one\n* two', 'https://example.org/a_b_c*d*', 'C:\\*\\x', '5 * 3 * 2'])
  assert.equal(draw(text), text);
assert.equal(draw('run `a*b*c` or x*y*z'), 'run <code>a*b*c</code> or x*y*z');
assert.equal(draw('```\na*b*c __x__\n```').split('\n')[1].trim(), 'a*b*c __x__');
assert.match(draw('text\n\n    a*b*c'), /^ +a\*b\*c$/m);

let label, transform;
transcript({ on: (_name, handler) => handler({}, { ui: { setHiddenThinkingLabel: (value) => { label = value; } } }),
  registerMarkdownTransformer: (added) => {
    assert.equal(transform, undefined, 'Pi keeps only one transformer for each extension');
    transform = added;
  } });
assert.equal(label, '');
assert.equal(transform('7*6*1001', { messageType: 'user' }), literal('7*6*1001'));
assert.equal(transform('*a*', { messageType: 'assistant' }), '*a*', 'the emphasis of an answer stays');
assert.equal(transform('[a](file:///workspace/src/a.ts#L10) [b](/workspace/b.ts) [c](/workspaces/c) /workspace/d', { messageType: 'assistant' }),
  `[a](file://${process.cwd()}/src/a.ts#L10) [b](file://${process.cwd()}/b.ts) [c](/workspaces/c) /workspace/d`);

// Tools that the compact renderer does not list.
let resolve;
compact({ on() {}, registerToolRenderer: (resolver) => { resolve = resolver; } });
const colors = { fg: (_color, text) => text, bold: same, bg: (color, text) => `<${color}>${text}` };
const card = (own, args, expanded) => {
  const { renderCall, renderResult } = resolve('other_tool', () => own);
  const context = { toolCallId: String(expanded), args, expanded, isPartial: false, isError: false, outputPad: 1 };
  const result = renderResult({ content: [{ type: 'text', text: 'one\ntwo' }] }, { expanded, isPartial: false }, colors, context);
  return [renderCall(args, colors, context), result].flatMap((part) => part.render(40)).map((line) => line.trimEnd());
};
const own = { renderCall: () => new Text('OWN CALL', 0, 0), renderResult: () => new Text('OWN RESULT', 0, 0) };
assert.deepEqual(card(own, {}, false), [' OWN CALL', ' OWN RESULT']);
assert.deepEqual(card(own, {}, true), ['<selectedBg> OWN CALL', '<selectedBg> OWN RESULT']);
assert.deepEqual(card(undefined, { a: 1 }, false), ['● other_tool({ "a": 1 })', '  ⎿  one', '     two']);
assert.ok(card({}, { a: 1 }, true).every((line) => line.startsWith('<selectedBg>')));
const self = { renderShell: 'self' };
assert.equal(resolve('other_tool', () => self), self, 'a tool that draws its own frame stays as it is');

mock.timers.enable({ apis: ['setInterval', 'Date'] });
const handlers = {};
const signals = {};
let shown;
working({ on: (name, handler) => { handlers[name] = handler; }, events: { on: (name, handler) => { signals[name] = handler; } } });
const ctx = { ui: { setWorkingMessage: (text) => { shown = text; } } };
const emit = (name, event = {}) => handlers[name](event, ctx);
const update = (assistantMessageEvent) => emit('message_update', { assistantMessageEvent });
const notice = signals['working:notice'];
const progress = (report) => signals['working:progress']({ background: 0, ...report });
const wait = (seconds) => mock.timers.tick(seconds * 1000);
emit('session_start');
assert.equal(shown, undefined);
emit('agent_start');
assert.equal(shown, 'Waiting for the model · 0s');
wait(3);
assert.equal(shown, 'Waiting for the model · 3s');
update({ type: 'text_delta', delta: 'x'.repeat(8000) });
assert.equal(shown, 'Responding · 3s');
wait(0.1);
assert.equal(shown, 'Responding · 3s · ↓ 300 tokens', 'the count rises in steps');
emit('message_end', { message: { role: 'assistant', usage: { output: 1500 } } });
wait(0.9);
assert.equal(shown, 'Responding · 4s · ↓ 1.2k tokens');
const content = [{ type: 'text', text: 'a' }, { type: 'toolCall', name: 'claude_grep', arguments: {} }];
update({ type: 'toolcall_start', contentIndex: 1, partial: { content } });
assert.equal(shown, 'Searching · 4s · ↓ 1.2k tokens');
emit('tool_execution_start', { toolCallId: '1', toolName: 'claude_bash', args: { timeout: 300 } });
emit('tool_execution_start', { toolCallId: '2', toolName: 'claude', args: { tool: 'WebSearch' } });
wait(70);
assert.equal(shown, 'Running a command (1m 10s of 5m) · 1m 14s · ↓ 1.5k tokens', 'the exact count replaces the estimate');
notice('Retry');
assert.equal(shown, 'Retry · 1m 14s · ↓ 1.5k tokens');
notice();
emit('tool_execution_end', { toolCallId: '1', toolName: 'claude_bash' });
assert.equal(shown, 'Using WebSearch · 1m 14s · ↓ 1.5k tokens', 'it waited for the command');
emit('tool_execution_end', { toolCallId: '2', toolName: 'claude' });
progress({ phase: 'waiting', tokens: 0 });
wait(30);
assert.equal(shown, 'Waiting for the model (30s, no data for 30s) · 1m 44s');
progress({ phase: 'thinking', tokens: 40, background: 1 });
progress({ phase: 'thinking', tokens: 50, background: 1 });
wait(6);
assert.equal(shown, 'Thinking (6s) · 1m 50s · ↓ 90 tokens · 1 in background', 'hidden thinking is a sign of life');
emit('agent_start');
assert.match(shown, /^Waiting for the model · 1m 50s/, 'an automatic retry continues the same work');
emit('agent_settled');
assert.equal(shown, undefined);
wait(5);
assert.equal(shown, undefined);
emit('agent_start');
assert.equal(shown, 'Waiting for the model · 0s');
emit('agent_settled');
console.log('PASS: typed text is literal, every expanded tool is highlighted, thinking has no label, guest links open here, and one status line shows the activity');
