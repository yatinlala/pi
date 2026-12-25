// Run: node pi-config/tests/vim-editor.mjs /path/to/pi-coding-agent
// In Gondolin after reload: node /pi-config/tests/vim-editor.mjs /opt/pi
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { stripTypeScriptTypes } from 'node:module';
import { createRequire } from 'node:module';

const pkg = process.argv[2] ?? '/opt/pi';
const load = (file) => import(pathToFileURL(path.join(pkg, file)).href);
const { CustomEditor } = await load('dist/modes/interactive/components/custom-editor.js');
const { KeybindingsManager } = await load('dist/core/keybindings.js');
const { createChatViewport } = await load('dist/modes/interactive/chat-viewport.js');
const tuiLib = await import(pathToFileURL(createRequire(path.resolve(pkg, 'package.json')).resolve('@earendil-works/pi-tui')).href);
const { CURSOR_MARKER, renderFakeCursor, TuiAltScreen, TuiMainScreen, decodePrintableKey, matchesKey, truncateToWidth, visibleWidth, setKeybindings, setKittyProtocolActive } = tuiLib;
const bindings = new KeybindingsManager(JSON.parse(fs.readFileSync(new URL('../keybindings.json', import.meta.url), 'utf8')));
setKeybindings(bindings);
const source = fs.readFileSync(new URL('../extensions/vim-editor.ts', import.meta.url), 'utf8')
  .replace(/^import .*;\n/gm, '').replace('export default function', 'function extension');
const VimEditor = new Function('CURSOR_MARKER', 'renderFakeCursor', 'CustomEditor', 'decodePrintableKey', 'matchesKey', 'truncateToWidth', 'visibleWidth',
  stripTypeScriptTypes(source) + '; return VimEditor;')(CURSOR_MARKER, renderFakeCursor, CustomEditor, decodePrintableKey, matchesKey, truncateToWidth, visibleWidth);
const theme = { borderColor: s => s, selectList: new Proxy({}, { get: () => s => s }) };

function setup(fullscreen = true) {
  let input;
  const terminal = new Proxy({ rows: 30, columns: 100, kittyProtocolActive: false,
    start(onInput) { input = onInput; } }, { get: (obj, key) => obj[key] ?? (() => {}) });
  const tui = fullscreen ? new TuiAltScreen(terminal) : new TuiMainScreen(terminal);
  const editor = new VimEditor(tui, theme, bindings);
  const empty = { render: () => [], invalidate() {} };
  const document = { render: () => Array.from({ length: 200 }, (_, i) => `Message ${i}`), invalidate() {} };
  if (fullscreen) {
    const chat = createChatViewport({ document, editor, pendingMessages: empty, status: empty, footer: empty });
    tui.setLayoutRoot(chat.root);
  } else { tui.addChild(document); tui.addChild(editor); }
  tui.setFocus(editor);
  tui.start();
  tui.renderNow();
  return { tui, editor, key(data) { input(data); tui.renderNow(); } };
}

for (const kitty of [false, true]) {
  setKittyProtocolActive(kitty);
  const { tui, editor, key } = setup();
  try {
    key('draft words');
    key('\x1b[127;5u');
    assert.equal(editor.getText(), 'draft ', 'insert Ctrl-Backspace deletes one word');
    key('\x1b');
    const bottom = tui.viewportTop;
    const draft = editor.getText();
    const cursor = editor.getCursor();
    key('K'); assert.equal(tui.viewportTop, bottom - 1);
    key('J'); assert.equal(tui.viewportTop, bottom);
    key('\x15'); assert.equal(tui.viewportTop, bottom - 15);
    key('\x04'); assert.equal(tui.viewportTop, bottom);
    key('g'); assert.equal(tui.viewportTop, bottom);
    key('g'); assert.equal(tui.viewportTop, 0);
    key('5'); key('J'); assert.equal(tui.viewportTop, 5);
    key('G'); assert.equal(tui.viewportTop, bottom); assert.equal(tui.isFollowingOutput, true);
    assert.equal(editor.getText(), draft); assert.deepEqual(editor.getCursor(), cursor);
    key('g'); key('\x1b'); key('g'); assert.equal(tui.viewportTop, bottom); key('g'); assert.equal(tui.viewportTop, 0);
    key('G');
    key('\x1b[107;2:3u'); assert.equal(tui.viewportTop, bottom, 'key release does not scroll');
    key('d'); key('b'); assert.equal(editor.getText(), '', 'delete operator still works');
    key('u'); assert.equal(editor.getText(), draft, 'undo still works');
    const received = [];
    const overlay = tui.showOverlay({ render: () => ['Dialog'], invalidate() {}, handleInput: d => received.push(d) });
    for (const d of ['K', 'J', '\x15', '\x04', 'g', 'g', 'G']) key(d);
    assert.equal(received.length, 7); assert.equal(tui.viewportTop, bottom);
    overlay.hide();
    key('i'); key('jkggG'); assert.equal(editor.getText(), 'draft jkggG', 'insert letters remain text');
    editor.setText('one\ntwo');
    key('\x1b');
    const beforeNavigation = tui.viewportTop;
    key('k'); assert.equal(editor.getCursor().line, 0);
    key('j'); assert.equal(editor.getCursor().line, 1);
    assert.equal(tui.viewportTop, beforeNavigation, 'lowercase j/k navigate draft without scrolling chat');
    key('i'); key('JK'); assert.equal(editor.getText(), 'one\ntwoJK');
    const keys = (...data) => data.forEach(key);
    const check = (text, message) => assert.equal(editor.getText(), text, message);
    const draftAt = (text, ...motion) => { editor.setText(text); keys('\x1b', ...motion); };
    draftAt('one\ntwo\nthree');
    keys('v', 'g', 'g');
    assert.equal(tui.isFollowingOutput, true, "Visual gg does not scroll the transcript");
    assert(editor.render(100).at(-1).includes('VISUAL'));
    assert(editor.render(100)[1].includes('\x1b[100m'), 'first selected row is highlighted');
    keys('d'); check('', 'reverse character selection across the whole prompt');
    key('u'); check('one\ntwo\nthree', 'Visual delete is one undo step');
    draftAt('one\ntwo\nthree', 'k'); keys('V', 'G', 'd'); check('one', 'linewise G removes whole lines including the final newline');

    draftAt('abcd\nx\nABCD', 'k', 'k', '0', 'l');
    keys(kitty ? '\x1b[118;5u' : '\x16', 'l', '2', 'j');
    assert(editor.render(100).at(-1).includes('VISUAL BLOCK'));
    keys('x'); check('ad\nx\nAD', 'block delete preserves the rectangle across a short row');
    key('u'); check('abcd\nx\nABCD', 'block delete is one undo step');
    draftAt('a界c\na12', 'k', '0', 'l');
    keys('\x16', 'G', 'd'); check('ac\na2', 'block uses display columns and deletes wide graphemes intact');

    draftAt('prefix 👩‍💻 suffix', '0', '7', 'l');
    keys('v', 'c', '+'); check('prefix + suffix', 'Visual change handles a grapheme and enters Insert');
    draftAt('abc', '0');
    keys('v', 'l', '\x1b', 'x'); check('ac', 'Escape cancels without deleting the selection');
    draftAt('one\ntwo\nthree\nfour');
    keys('V', '2', 'g', 'g', 'd'); check('one', 'counted gg jumps to a draft line');

    draftAt('keep\nremove'); key('i');
    const paste = 'p'.repeat(2000);
    keys('\x1b[200~' + paste + '\x1b[201~');
    assert(editor.getText().includes('[paste #'));
    keys('\x1b', 'k', 'V', 'd');
    assert(editor.getExpandedText().endsWith(paste), 'visual deletion preserves an unrelated paste marker');

    draftAt('one two three four', '0');
    keys('v', '$');
    const wrapped = editor.render(7);
    assert(wrapped.slice(1).filter(row => row.includes('\x1b[100m')).length > 1, 'highlight follows soft wrapping');
    key('d'); check('', 'soft wrapping does not affect the deleted range');

    // text, cursor (line, column), keys, expected text, then what one undo restores (default: the text)
    const nav = (line, col) => ['v', 'g', 'g', '\x1b', ...'j'.repeat(line), '0', ...'l'.repeat(col)];
    for (const [text, at, typed, expected, undone = text] of [
      ['one\n\ntwo', [1, 0], ['d', 'd'], 'one\ntwo'],
      ['one\ntwo', [1, 0], ['d', 'd'], 'one'],
      ['one\ntwo\nthree', [0, 1], ['2', 'd', 'd'], 'three'],
      ['one\ntwo', [0, 1], ['c', 'c'], '\ntwo'],
      ['one two three', [0, 0], ['2', 'd', 'w'], ' three'],
      ['one two three', [0, 0], ['d', '2', 'w'], ' three'],
      ['a b c d e f', [0, 0], ['2', 'd', '2', 'w'], ' e f'],
      ['one two', [0, 4], ['2', 'd', '0'], 'two'],
      ['abcd', [0, 0], ['3', 'x'], 'd'],
      ['abcd', [0, 0], ['3', 'r', 'z'], 'zzzd'],
      ['👩‍💻a\nnext', [0, 0], ['9', 'r', 'z'], 'zz\nnext'],
      ['abc', [0, 1], ['r', '👍'], 'a👍c'],
      ['abc', [0, 1], ['r', '\x7f', 'x'], 'ac'],
      ['abcd', [0, 2], ['3', '^', 'x'], 'bcd'],
      ['a x b x', [0, 0], ['t', 'x', ';', 'x'], 'a x bx'],
      ['abc', [0, 0], ['T', 'a', 'x'], 'bc'],
      // xterm's modifyOtherKeys form of a shifted key
      ['one two', [0, 4], ['\x1b[27;2;67~'], 'one '],
      ['one', [0, 0], ['\x1b[27;2;90~', 'x'], 'ne'],
    ]) {
      draftAt(text, ...nav(...at)); keys(...typed);
      const label = `${JSON.stringify(typed.join(''))} at ${at} in ${JSON.stringify(text)}`;
      check(expected, label); keys('\x1b', 'u'); check(undone, `${label} is one undo step`);
    }
    draftAt('one\ntwo', 'V', 'g', 'g', '\x1b'); keys('d', 'd', '\x19');
    check('onetwo', 'Ctrl-Y yanks the line dd deleted');
    draftAt('abc'); keys(...'9'.repeat(6), 'l'); check('abc', 'a huge count does not hang');
    editor.setAutocompleteProvider({ getSuggestions: async () => ({ prefix: '/', items: [{ value: 'a', label: 'a' }] }) });
    editor.setText(''); keys('i', '/');
    await new Promise(setImmediate);
    assert(editor.isShowingAutocomplete()); key('\x1b');
    assert(!editor.isShowingAutocomplete(), 'Escape closes the completion menu');
    editor.setText('');
    console.log(`PASS Visual modes (Kitty ${kitty ? 'on' : 'off'}): movement, highlighting, delete/change, undo, Unicode, paste markers`);
    console.log(`PASS real fullscreen input routing (Kitty ${kitty ? 'on' : 'off'}): scrolling, counts, draft preservation, Ctrl-Backspace, undo, operators, Escape, releases, overlays`);
  } finally { tui.stop(); }
}
setKittyProtocolActive(false);
const { tui, editor, key } = setup(false);
try {
  editor.setText('one\ntwo'); key('\x1b'); key('k'); assert.equal(editor.getCursor().line, 0);
  key('j'); assert.equal(editor.getCursor().line, 1);
  console.log('PASS regular-screen j/k draft navigation');
} finally { tui.stop(); }
