// Run after building pi-coding-agent: bun pi-config/tests/host-edit.mjs. Edits only a temporary directory.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import hostBash from '../extensions/host-bash.ts';

const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'pi-host-edit-')));
process.env.PI_CODING_AGENT_DIR = path.join(root, 'agent');
try {
  const config = path.join(root, 'dotfiles');
  fs.mkdirSync(path.join(config, 'extensions'), { recursive: true });
  fs.mkdirSync(process.env.PI_CODING_AGENT_DIR);
  fs.symlinkSync(path.join(config, 'extensions'), path.join(process.env.PI_CODING_AGENT_DIR, 'extensions'));
  const file = path.join(config, 'settings.json');
  const tools = {};
  hostBash({ registerTool: (tool) => { tools[tool.name] = tool; }, events: { emit() {} } });
  let dialog;
  const edit = (target, decide, edits = [{ oldText: 'two', newText: 'TWO' }], hasUI = true) => {
    dialog = undefined;
    const ui = { confirm: async (_title, text) => { dialog = text; return decide(); } };
    return tools.host_edit.execute('id', { path: target, edits, description: 'Test' }, undefined, undefined, { cwd: root, hasUI, mode: 'rpc', ui });
  };
  const reset = (text = 'one\ntwo\nthree\n') => fs.writeFileSync(file, text);
  const content = () => fs.readFileSync(file, 'utf8');

  reset();
  const result = await edit(file, () => { assert.equal(content(), 'one\ntwo\nthree\n'); return true; });
  assert.equal(content(), 'one\nTWO\nthree\n');
  assert.match(dialog, /-two\n\+TWO/);
  assert.match(result.details.diff, /TWO/);

  reset();
  await assert.rejects(edit(file, () => false), /denied by user/);
  await assert.rejects(edit(file, () => true, undefined, false), /no interactive UI/);
  await assert.rejects(edit(file, () => true, [{ oldText: 'missing', newText: 'x' }]));
  assert.equal(dialog, undefined, 'an edit that does not match is never shown');
  assert.equal(content(), 'one\ntwo\nthree\n');

  await assert.rejects(edit(file, () => { reset('changed two\n'); return true; }), /changed after preview/);
  assert.equal(content(), 'changed two\n');

  reset();
  const secret = path.join(root, 'secret');
  fs.writeFileSync(secret, 'one\ntwo\nthree\n');
  await assert.rejects(edit(file, () => { fs.rmSync(file); fs.symlinkSync(secret, file); return true; }), /changed after preview/);
  assert.equal(fs.readFileSync(secret, 'utf8'), 'one\ntwo\nthree\n');

  // The TUI shows numbered lines on red and green, and wraps a long line instead of cutting it.
  reset();
  const theme = { fg: (_color, text) => text, bg: (_color, text) => text, inverse: (text) => text, style: (text, { bg }) => `\x1b[4${bg.r > bg.g ? 1 : 2}m${text}\x1b[49m` };
  const tui = { terminal: { rows: 40 }, requestRender() {} };
  let rows;
  const custom = async (make) => { rows = make(tui, theme, {}, () => {}).render(44); return true; };
  await tools.host_edit.execute('id', { path: file, edits: [{ oldText: 'two', newText: 'x'.repeat(50) }] }, undefined, undefined, { cwd: root, hasUI: true, mode: 'tui', ui: { custom } });
  assert.match(rows.join('\n'), /1    one[^]*\x1b\[41m2 -  two[^]*\x1b\[42m2 \+  x{35}\x1b[^]*\x1b\[42m ↪   x{15} [^]*3    three/);

  // The dialog shows the file behind a link.
  reset();
  await edit(file, () => true);
  assert.ok(dialog.includes(`File: ${secret}`));
  fs.rmSync(file);

  reset();
  await edit('/pi-config/settings.json', () => true);
  assert.equal(content(), 'one\nTWO\nthree\n');

  reset('one\r\ntwo\u202e\r\n');
  await edit(file, () => true, [{ oldText: 'one', newText: 'ONE' }]);
  assert.ok(dialog.includes('\\u{202e}'));
  assert.equal(content(), 'ONE\r\ntwo\u202e\r\n');
  fs.writeFileSync(file, Buffer.from([0x74, 0x77, 0x6f, 0xff]));
  await assert.rejects(edit(file, () => true), /UTF-8/);
  console.log('PASS: host_edit shows the diff, needs approval, and refuses files that changed during the review');
} finally {
  fs.rmSync(root, { recursive: true, force: true });
}
