// Run: bun pi-config/tests/transcript.mjs. Checks what transcript.ts and working.ts show, with Pi's Markdown parser.
import assert from 'node:assert/strict';
import { mock } from 'node:test';
import { Markdown } from '../../packages/tui/src/components/markdown.ts';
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

mock.timers.enable({ apis: ['setInterval', 'Date'] });
const handlers = {};
let notice, shown;
working({ on: (name, handler) => { handlers[name] = handler; }, events: { on: (_name, handler) => { notice = handler; } } });
const ctx = { ui: { setWorkingMessage: (text) => { shown = text; } } };
const emit = (name, event = {}) => handlers[name](event, ctx);
emit('session_start');
assert.equal(shown, undefined);
emit('agent_start');
assert.equal(shown, 'Thinking · 0s');
mock.timers.tick(3000);
assert.equal(shown, 'Thinking · 3s');
emit('message_update', { assistantMessageEvent: { type: 'text_delta' } });
assert.equal(shown, 'Responding · 3s');
const content = [{ type: 'text', text: 'a' }, { type: 'toolCall', name: 'claude_grep', arguments: {} }];
emit('message_update', { assistantMessageEvent: { type: 'toolcall_start', contentIndex: 1, partial: { content } } });
assert.equal(shown, 'Searching · 3s');
emit('tool_execution_start', { toolCallId: '1', toolName: 'claude_bash', args: {} });
emit('tool_execution_start', { toolCallId: '2', toolName: 'claude', args: { tool: 'WebSearch' } });
assert.equal(shown, 'Using WebSearch · 3s');
emit('tool_execution_end', { toolCallId: '2' });
assert.equal(shown, 'Running a command · 3s');
mock.timers.tick(62_000);
assert.equal(shown, 'Running a command · 1m 05s');
notice('Retry');
assert.equal(shown, 'Retry · 1m 05s');
notice();
emit('tool_execution_end', { toolCallId: '1' });
emit('agent_start');
assert.equal(shown, 'Thinking · 1m 05s', 'an automatic retry continues the same work');
emit('agent_settled');
assert.equal(shown, undefined);
mock.timers.tick(5000);
assert.equal(shown, undefined);
console.log('PASS: typed text is literal, thinking has no label, guest links open here, and one status line shows the activity');
