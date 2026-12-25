import { CustomEditor, type ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { CURSOR_MARKER, decodePrintableKey, renderFakeCursor, matchesKey, truncateToWidth, visibleWidth, type KeybindingsManager, type KeyId, type TuiAltScreen } from "@earendil-works/pi-tui";

type Mode = "normal" | "insert";
type Operator = "delete" | "change" | undefined;
type Visual = "visual" | "visual line" | "visual block";
type Position = { line: number; col: number };
type Range = { start: number; end: number };

// Pi does not expose selection, cursor writes, its wrapped-row geometry, or its
// editing operations. Synthesized keys would depend on the user's keybindings.
// Keep access to the installed editor's runtime API in one place.
type VisualLayout = { rows: { logicalLine: number; startCol: number; length: number }[] };
type EditorInternals = {
  keybindings: KeybindingsManager;
  state: { lines: string[]; cursorLine: number; cursorCol: number };
  jumpMode: "forward" | "backward" | null;
  historyIndex: number;
  isEditorEmpty(): boolean;
  isOnFirstVisualLine(): boolean;
  isOnLastVisualLine(): boolean;
  navigateHistory(direction: 1 | -1): void;
  moveToLineStart(): void;
  moveToLineEnd(): void;
  moveWordForwards(): void;
  moveWordBackwards(): void;
  deleteWordForward(): void;
  deleteWordBackwards(): void;
  deleteToEndOfLine(): void;
  deleteToStartOfLine(): void;
  handleBackspace(): void;
  handleForwardDelete(): void;
  insertCharacter(character: string): void;
  addNewLine(): void;
  undo(): void;
  setCursorCol(col: number): void;
  segment(text: string, mode: "grapheme"): Iterable<{ index: number; segment: string }>;
  moveCursor(rows: number, cols: number): void;
  pushUndoSnapshot(): void;
  cancelAutocomplete(): void;
  exitHistoryBrowsing(): void;
  lastAction: unknown;
  undoStack: { stack: unknown[] };
  killRing: { push(text: string, options: { prepend: boolean }): void };
  lastWidth: number;
  scrollOffset: number;
  renderedVisibleLineCount: number;
  getVisualLayout(width: number): VisualLayout;
  findCurrentVisualLine(layout: VisualLayout): number;
  layoutRows(layout: VisualLayout, start: number, end: number, cursorRow: number): { text: string; cursorPos?: number }[];
};

type Find = { character: string; direction: 1 | -1; till: boolean };

/** Pi's editor operations that delete over each motion. */
const deletions: Record<string, ((editor: EditorInternals) => void) | undefined> = {
  w: (editor) => editor.deleteWordForward(),
  e: (editor) => editor.deleteWordForward(),
  b: (editor) => editor.deleteWordBackwards(),
  $: (editor) => editor.deleteToEndOfLine(),
  "0": (editor) => editor.deleteToStartOfLine(),
  h: (editor) => editor.handleBackspace(),
  l: (editor) => editor.handleForwardDelete(),
};

/** Normal and Visual mode keys. Pi keeps unknown names in keybindings.json for extensions. */
const tabKeys: { action: string; fallback: KeyId; step: number }[] = [
  { action: "vim.tab.next", fallback: "shift+l", step: 1 },
  { action: "vim.tab.previous", fallback: "shift+h", step: -1 },
];

/** A pragmatic Vim layer over Pi's normal editor. */
class VimEditor extends CustomEditor {
  /** Switch tabs. The gondolin extension listens for this. */
  moveTab?: (step: number) => void;
  private mode: Mode = "insert";
  private operator: Operator;
  private operatorCount = 1;
  private count = "";
  private pendingFind?: Omit<Find, "character">;
  private pendingReplace = false;
  private lastFind?: Find;
  private pendingG = false;
  private selection?: { kind: Visual; anchor: Position; blockColumn?: number };

  private get editor(): EditorInternals {
    return this as unknown as EditorInternals;
  }

  private position(line: number, col: number): void {
    this.editor.state.cursorLine = line;
    this.editor.setCursorCol(col);
    this.redraw();
  }

  private visual(kind: Visual): void {
    const previous = this.selection;
    this.normal();
    if (previous?.kind === kind) return;
    this.selection = { kind, anchor: previous?.anchor ?? this.getCursor() };
  }

  private characterEnd(text: string, col: number): number {
    for (const { index, segment } of this.editor.segment(text, "grapheme")) {
      if (index + segment.length > col) return index + segment.length;
    }
    return text.length;
  }

  // Block columns are terminal cells, not UTF-16 offsets. A wide character
  // that intersects the rectangle is selected whole, as is a paste marker.
  private blockRange(text: string, left: number, right: number): Range {
    let width = 0;
    let start = text.length;
    let end = text.length;
    for (const { index, segment } of this.editor.segment(text, "grapheme")) {
      if (width >= right) break;
      const next = width + visibleWidth(segment);
      if (next > left) {
        start = Math.min(start, index);
        end = index + segment.length;
      }
      width = next;
    }
    return { start, end };
  }

  private selectedRows(lines: string[]) {
    const { kind, anchor, blockColumn } = this.selection!;
    const cursor = this.getCursor();
    const [first, last] = anchor.line < cursor.line || (anchor.line === cursor.line && anchor.col <= cursor.col)
      ? [anchor, cursor] : [cursor, anchor];
    const ranges: Range[] = [];
    const a = visibleWidth(lines[anchor.line]!.slice(0, anchor.col));
    const b = blockColumn ?? visibleWidth(lines[cursor.line]!.slice(0, cursor.col));
    for (let row = first.line; row <= last.line; row++) {
      const text = lines[row]!;
      if (kind === "visual block") {
        ranges.push(this.blockRange(text, Math.min(a, b), Math.max(a, b) + 1));
      } else if (kind === "visual line") {
        ranges.push({ start: 0, end: text.length });
      } else {
        ranges.push({ start: row === first.line ? first.col : 0,
          end: row === last.line ? this.characterEnd(text, last.col) : text.length });
      }
    }
    return { first: first.line, last: last.line, ranges };
  }

  private deleteSelection(change: boolean): void {
    const kind = this.selection!.kind;
    const lines = this.getLines();
    const { first, last, ranges } = this.selectedRows(lines);
    const start = ranges[0]!.start;
    const end = ranges[ranges.length - 1]!.end;
    if (kind === "visual block") {
      for (let row = first; row <= last; row++) {
        const range = ranges[row - first]!;
        lines[row] = lines[row]!.slice(0, range.start) + lines[row]!.slice(range.end);
      }
    } else if (kind === "visual line") {
      if (change) lines.splice(first, last - first + 1, "");
      else lines.splice(first, last - first + 1);
    } else {
      lines.splice(first, last - first + 1, lines[first]!.slice(0, start) + lines[last]!.slice(end));
    }
    if (!lines.length) lines.push("");
    if (lines.join("\n") !== this.getText()) {
      // Public setText clears the paste registry, including markers outside the selection.
      const editor = this.editor;
      editor.exitHistoryBrowsing();
      editor.pushUndoSnapshot();
      editor.lastAction = null;
      editor.state.lines = lines;
      this.position(Math.min(first, lines.length - 1), start);
      this.onChange?.(this.getText());
    }
    if (change) this.insert(); else this.normal();
  }

  private moveBlockTo(line: number): void {
    const selection = this.selection!;
    const lines = this.getLines();
    const cursor = this.getCursor();
    const column = selection.blockColumn ?? visibleWidth(lines[cursor.line]!.slice(0, cursor.col));
    selection.blockColumn = column;
    this.position(line, this.blockRange(lines[line]!, column, column + 1).start);
  }

  private jumpDraft(bottom: boolean): void {
    const lines = this.getLines();
    const counted = Boolean(this.count);
    const line = counted ? Math.min(lines.length, Number(this.count)) - 1 : bottom ? lines.length - 1 : 0;
    this.count = "";
    if (this.selection?.kind === "visual block") this.moveBlockTo(line);
    else this.position(line, bottom && !counted ? lines[line]!.length : 0);
  }

  /** Handle scrolling where Pi has already routed input to this editor.
   * Viewport input listeners run BEFORE extension listeners, so translating
   * keys in onTerminalInput cannot invoke fullscreen keybindings.
   */
  private scrollTranscript(data: string): boolean {
    if (this.tui.mode !== "fullscreen" || this.operator ||
        this.pendingFind || this.pendingReplace) return false;
    const viewport = this.tui as TuiAltScreen;

    const wasG = this.pendingG;
    this.pendingG = false;
    if (matchesKey(data, "g") && !wasG) {
      this.pendingG = true;
      this.redraw();
      return true;
    }
    // Half a terminal screen; line counts (e.g. 5J) also work.
    const halfPage = Math.max(1, Math.floor(this.tui.terminal.rows / 2));
    const count = this.repeats;
    if (matchesKey(data, "shift+j")) viewport.scrollBy(count);
    else if (matchesKey(data, "shift+k")) viewport.scrollBy(-count);
    else if (matchesKey(data, "ctrl+u")) viewport.scrollBy(-halfPage * count);
    else if (matchesKey(data, "ctrl+d")) viewport.scrollBy(halfPage * count);
    else if (wasG && matchesKey(data, "g")) viewport.scrollToTop();
    else if (matchesKey(data, "shift+g")) viewport.scrollToBottom();
    else {
      if (wasG) { this.count = ""; this.redraw(); }
      return false;
    }
    this.count = "";
    this.redraw();
    return true;
  }

  private redraw(): void {
    this.tui.requestRender();
  }

  private enter(mode: Mode): void {
    this.pendingG = false;
    this.selection = undefined;
    this.mode = mode;
    this.operator = undefined;
    this.pendingFind = undefined;
    this.pendingReplace = false;
    this.count = "";
    this.redraw();
  }

  private insert(): void {
    this.enter("insert");
  }

  private normal(): void {
    // An open completion menu would take the j, k and Enter of Normal mode.
    this.editor.cancelAutocomplete();
    this.enter("normal");
  }

  private get repeats(): number {
    return Math.min(10000, Math.max(1, Number(this.count) || 1));
  }

  /** Run an action `count` times, as one undo step. */
  private repeat(action: () => void, count = this.repeats): void {
    const { stack } = this.editor.undoStack;
    const depth = stack.length;
    this.count = "";
    for (let i = 0; i < count; i++) action();
    if (stack.length > depth + 1) stack.length = depth + 1;
  }

  /** Move by one wrapped row. Like Pi's Up and Down keys, browse the prompt history at the edges. */
  private moveRow(direction: 1 | -1): void {
    const editor = this.editor;
    const up = direction === -1;
    const browsing = editor.historyIndex > -1;
    if (!(up ? editor.isOnFirstVisualLine() : editor.isOnLastVisualLine())) editor.moveCursor(direction, 0);
    else if (browsing || (up && (editor.isEditorEmpty() || editor.state.cursorCol === 0))) editor.navigateHistory(direction);
    else if (up) editor.moveToLineStart();
    else editor.moveToLineEnd();
  }

  /** Switch tabs if `data` is a tab key. The configuration is read here because /reload updates it after creating the editor. */
  private switchTab(data: string): boolean {
    const configured = this.editor.keybindings.getUserBindings();
    const tab = tabKeys.find(({ action, fallback }) =>
      [configured[action] ?? fallback].flat().some((key) => matchesKey(data, key)));
    if (!tab) return false;
    this.pendingG = false;
    this.count = "";
    this.redraw();
    this.moveTab?.(tab.step);
    return true;
  }

  /** Move to a Vim f/F/t/T target. Searches only the current logical line. */
  private find(find: Find, repeated = false): void {
    const { line, col } = this.getCursor();
    const text = this.getLines()[line] ?? "";
    // A repeated t or T already stands next to its target and looks for the next one.
    const from = col + find.direction * (repeated && find.till ? 2 : 1);
    if (from < 0) return;
    const hit = find.direction === 1 ? text.indexOf(find.character, from) : text.lastIndexOf(find.character, from);
    if (hit < 0) return;

    // t stops just before its target; reverse T stops just after it.
    const target = find.till ? hit + (find.direction === -1 ? find.character.length : -1) : hit;
    for (const { index, segment } of this.editor.segment(text, "grapheme")) {
      if (target < index + segment.length) { this.position(line, index); return; }
    }
    this.position(line, text.length);
  }

  private beginFind(direction: 1 | -1, till: boolean): void {
    this.pendingFind = { direction, till };
    this.count = "";
    this.redraw();
  }

  /** Replace the character(s) under the cursor without entering insert mode. */
  private replace(character: string): void {
    const { line, col } = this.getCursor();
    const available = [...this.editor.segment(this.getLines()[line]!.slice(col), "grapheme")].length;
    if (available) {
      this.repeat(() => {
        this.editor.handleForwardDelete();
        this.editor.insertCharacter(character);
      }, Math.min(available, this.repeats));
      this.editor.moveCursor(0, -1); // Leave the cursor on the final replacement.
    }
    this.normal();
  }

  private beginOperator(operator: Operator): void {
    this.operator = operator;
    this.operatorCount = this.repeats;
    this.count = "";
    this.redraw();
  }

  private finishOperator(key: string): void {
    const change = this.operator === "change";
    const count = Math.min(10000, this.operatorCount * this.repeats);
    this.operator = undefined;
    this.count = "";
    if (key === (change ? "c" : "d")) { // cc, dd: whole lines
      const lines = this.getLines();
      const { line } = this.getCursor();
      const last = Math.min(lines.length, line + count) - 1;
      this.editor.killRing.push(lines.slice(line, last + 1).join("\n"), { prepend: false });
      this.selection = { kind: "visual line", anchor: { line: last, col: 0 } };
      this.deleteSelection(change);
      return;
    }
    // Any other key cancels the operator, as Vim does.
    const deletion = deletions[key];
    if (deletion) this.repeat(() => deletion(this.editor), count);
    if (deletion && change) this.insert(); else this.redraw();
  }

  setText(text: string): void {
    if (this.selection) this.normal();
    super.setText(text);
  }

  handleInput(data: string): void {
    if (matchesKey(data, "escape")) {
      // Unlike the stock editor, Esc is strictly the modal switch requested here.
      this.normal();
      return;
    }

    if (this.mode === "insert") {
      if (matchesKey(data, "ctrl+backspace")) {
        this.editor.jumpMode = null;
        this.editor.deleteWordBackwards();
        return;
      }
      super.handleInput(data);
      return;
    }

    data = decodePrintableKey(data) ?? data;
    if (!this.operator && !this.pendingFind && !this.pendingReplace && this.switchTab(data)) return;
    if (!this.selection && this.scrollTranscript(data)) return;

    if (this.pendingFind) {
      const pending = this.pendingFind;
      this.pendingFind = undefined;
      this.lastFind = { ...pending, character: data };
      if (this.selection) this.selection.blockColumn = undefined;
      this.find(this.lastFind);
      return;
    }

    if (this.pendingReplace) {
      if (!/\p{Cc}/u.test(data)) { this.replace(data); return; }
      this.normal();
    }

    if (!this.operator && matchesKey(data, "ctrl+v")) {
      this.visual("visual block");
      return;
    }

    // In Visual mode only movement/selection keys may reach the editor.
    if (this.selection) {
      for (const [key, motion] of [["left", "h"], ["down", "j"], ["up", "k"],
        ["right", "l"], ["home", "0"], ["end", "$"]] as const) {
        if (matchesKey(data, key)) { data = motion; break; }
      }
      if (matchesKey(data, "delete") || matchesKey(data, "backspace")) data = "d";
    }
    if (data.length !== 1 || data.charCodeAt(0) < 32) {
      this.count = "";
      if (!this.selection) super.handleInput(data);
      return;
    }
    this.editor.jumpMode = null; // A Vim command cancels Pi's pending character jump.

    if (/^[1-9]$/.test(data) || (data === "0" && this.count)) {
      this.count += data;
      this.redraw();
      return;
    }
    if (this.operator) { this.finishOperator(data); return; }

    const wasG = this.pendingG;
    this.pendingG = false;
    switch (data) {
      case "g":
        if (wasG) this.jumpDraft(false);
        else { this.pendingG = true; this.redraw(); }
        return;
      case "G": this.jumpDraft(true); return;
      case "v": this.visual("visual"); return;
      case "V": this.visual("visual line"); return;
    }

    if (this.selection) {
      if (data === "d" || data === "x" || data === "c") {
        this.deleteSelection(data === "c");
        return;
      }
      if (data === "j" || data === "k") {
        const delta = data === "j" ? 1 : -1;
        if (this.selection.kind === "visual block") {
          const line = this.getCursor().line + delta * this.repeats;
          this.count = "";
          this.moveBlockTo(Math.max(0, Math.min(this.getLines().length - 1, line)));
        } else {
          this.repeat(() => this.editor.moveCursor(delta, 0));
          this.redraw();
        }
        return;
      }
      if (!"hlwb0^$fFtT;,".includes(data)) { this.count = ""; this.redraw(); return; }
      this.selection.blockColumn = undefined;
    }

    if (!"hjklwbxXdcCr".includes(data)) this.count = ""; // Every other key ignores its count.
    const editor = this.editor;
    switch (data) {
      case "i": this.insert(); return;
      case "a": editor.moveCursor(0, 1); this.insert(); return;
      case "I": editor.moveToLineStart(); this.insert(); return;
      case "A": editor.moveToLineEnd(); this.insert(); return;
      case "h": this.repeat(() => editor.moveCursor(0, -1)); return;
      case "j": this.repeat(() => this.moveRow(1)); return;
      case "k": this.repeat(() => this.moveRow(-1)); return;
      case "l": this.repeat(() => editor.moveCursor(0, 1)); return;
      case "w": this.repeat(() => editor.moveWordForwards()); return;
      case "b": this.repeat(() => editor.moveWordBackwards()); return;
      case "0": case "^": editor.moveToLineStart(); return;
      case "$": editor.moveToLineEnd(); return;
      case "x": this.repeat(() => editor.handleForwardDelete()); return;
      case "X": this.repeat(() => editor.handleBackspace()); return;
      case "d": this.beginOperator("delete"); return;
      case "c": this.beginOperator("change"); return;
      case "C": this.beginOperator("change"); this.finishOperator("$"); return;
      case "r": this.pendingReplace = true; this.redraw(); return;
      case "f": this.beginFind(1, false); return;
      case "F": this.beginFind(-1, false); return;
      case "t": this.beginFind(1, true); return;
      case "T": this.beginFind(-1, true); return;
      case ";": if (this.lastFind) this.find(this.lastFind, true); return;
      case ",":
        if (this.lastFind) this.find({ ...this.lastFind, direction: this.lastFind.direction === 1 ? -1 : 1 }, true);
        return;
      case "o": editor.moveToLineEnd(); editor.addNewLine(); this.insert(); return;
      case "O": editor.moveToLineStart(); editor.addNewLine(); editor.moveCursor(-1, 0); this.insert(); return;
      case "u": editor.undo(); return;
      default: this.redraw(); return;
    }
  }

  private highlightSelection(rendered: string[], width: number): void {
    const editor = this.editor;
    const { first, last, ranges } = this.selectedRows(this.getLines());
    const layout = editor.getVisualLayout(editor.lastWidth);
    const top = editor.scrollOffset;
    const visible = editor.layoutRows(layout, top, top + editor.renderedVisibleLineCount, editor.findCurrentVisualLine(layout));
    const padding = Math.min(this.getPaddingX(), Math.max(0, Math.floor((width - 1) / 2)));
    for (let i = 0; i < editor.renderedVisibleLineCount; i++) {
      const { logicalLine, startCol } = layout.rows[top + i]!;
      const range = ranges[logicalLine - first];
      if (!range) continue;
      const { text, cursorPos } = visible[i]!;
      const start = Math.max(0, range.start - startCol);
      const end = Math.min(text.length, range.end - startCol);
      const kind = this.selection!.kind;
      const blankSelected = !text.length && (kind === "visual line" || (kind === "visual" && logicalLine < last));
      if (!blankSelected && start >= end) continue;
      // Render inserts a zero-width cursor wrapper into the text. Keep that
      // wrapper intact when mapping logical offsets back into the output.
      const cursorEnd = cursorPos === undefined ? undefined : this.characterEnd(text, cursorPos);
      const overhead = renderFakeCursor("").length + (this.focused ? CURSOR_MARKER.length : 0);
      const from = padding + start + (cursorEnd !== undefined && start >= cursorEnd && cursorEnd > cursorPos! ? overhead : 0);
      const to = blankSelected
        ? padding + 1 + (cursorPos !== undefined ? overhead : 0)
        : padding + end + (cursorPos !== undefined && end > cursorPos ? overhead : 0);
      const line = rendered[i + 1]!;
      rendered[i + 1] = `${line.slice(0, from)}\x1b[100m${line.slice(from, to)}\x1b[49m${line.slice(to)}`;
    }
  }

  render(width: number): string[] {
    const lines = [...super.render(width)];
    if (lines.length === 0) return lines;
    const pending = this.operator === "delete"
      ? " d"
      : this.operator === "change"
        ? " c"
        : this.pendingReplace
          ? " r"
          : this.pendingG ? " g" : "";
    if (this.selection) this.highlightSelection(lines, width);
    const label = ` ${(this.selection?.kind ?? this.mode).toUpperCase()}${pending} `;
    const last = this.editor.renderedVisibleLineCount + 1;
    const borderWidth = visibleWidth(lines[last]!);
    if (borderWidth >= label.length) {
      lines[last] = truncateToWidth(lines[last]!, width - label.length, "") + label;
    }
    return lines;
  }
}

export default function (pi: ExtensionAPI) {
  pi.on("session_start", (_event, ctx) => {
    if (ctx.mode !== "tui") return;
    ctx.ui.setEditorComponent((tui, theme, keybindings) => {
      const editor = new VimEditor(tui, theme, keybindings);
      editor.moveTab = (step) => pi.events.emit("tab:move", step);
      return editor;
    });
  });
}
