import { CustomEditor, type ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { CURSOR_MARKER, renderFakeCursor, matchesKey, truncateToWidth, visibleWidth, type TuiAltScreen } from "@earendil-works/pi-tui";

type Mode = "normal" | "insert";
type Operator = "delete" | "change" | undefined;
type Visual = "visual" | "visual line" | "visual block";
type Position = { line: number; col: number };
type Range = { start: number; end: number };

// Pi does not expose selection, cursor writes, or its wrapped-row geometry.
// Keep access to the installed editor's runtime API in one place.
type VisualLayout = { rows: { logicalLine: number; startCol: number; length: number }[] };
type EditorInternals = {
  state: { lines: string[]; cursorLine: number };
  setCursorCol(col: number): void;
  segment(text: string, mode: "grapheme"): Iterable<{ index: number; segment: string }>;
  moveCursor(rows: number, cols: number): void;
  pushUndoSnapshot(): void;
  cancelAutocomplete(): void;
  exitHistoryBrowsing(): void;
  lastAction: unknown;
  lastWidth: number;
  scrollOffset: number;
  renderedVisibleLineCount: number;
  getVisualLayout(width: number): VisualLayout;
  findCurrentVisualLine(layout: VisualLayout): number;
  layoutRows(layout: VisualLayout, start: number, end: number, cursorRow: number): { text: string; cursorPos?: number }[];
};

type Find = { character: string; direction: 1 | -1; till: boolean };

/** A pragmatic Vim layer over Pi's normal editor. */
class VimEditor extends CustomEditor {
  /** Switch tabs. The gondolin extension listens for this. */
  moveTab?: (step: number) => void;
  private mode: Mode = "insert";
  private operator: Operator;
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
    this.editor.cancelAutocomplete();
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
    // Avoid instanceof: Pi loads extensions across jiti module boundaries.
    const viewport = this.tui as TuiAltScreen;
    if (typeof viewport.scrollBy !== "function" ||
        typeof viewport.scrollToTop !== "function" ||
        typeof viewport.scrollToBottom !== "function") return false;

    const wasG = this.pendingG;
    this.pendingG = false;
    if (matchesKey(data, "g") && !wasG) {
      this.pendingG = true;
      this.redraw();
      return true;
    }
    // Half a terminal screen; line counts (e.g. 5J) also work.
    const halfPage = Math.max(1, Math.floor(this.tui.terminal.rows / 2));
    const count = Math.min(10000, Math.max(1, Number(this.count) || 1));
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

  private insert(): void {
    this.pendingG = false;
    this.selection = undefined;
    this.mode = "insert";
    this.operator = undefined;
    this.pendingFind = undefined;
    this.pendingReplace = false;
    this.count = "";
    this.redraw();
  }

  private normal(): void {
    this.pendingG = false;
    this.selection = undefined;
    this.mode = "normal";
    this.operator = undefined;
    this.pendingFind = undefined;
    this.pendingReplace = false;
    this.count = "";
    this.redraw();
  }

  private repeat(action: () => void): void {
    const count = Math.max(1, Number(this.count) || 1);
    this.count = "";
    for (let i = 0; i < count; i++) action();
  }

  private send(data: string): void {
    super.handleInput(data);
  }

  /** Move to a Vim f/F/t/T target. Searches only the current logical line. */
  private find(find: Find): void {
    const { line, col } = this.getCursor();
    const text = this.getLines()[line] ?? "";
    const hit = find.direction === 1
      ? text.indexOf(find.character, col + 1)
      : text.lastIndexOf(find.character, col - 1);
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
    const available = Math.max(0, (this.getLines()[line] ?? "").length - col);
    const count = Math.min(available, Math.max(1, Number(this.count) || 1));
    this.count = "";
    this.pendingReplace = false;
    if (count === 0) {
      this.redraw();
      return;
    }

    for (let i = 0; i < count; i++) {
      this.send("\x1b[3~"); // Delete
      this.send(character);
    }
    this.send("\x1b[D"); // Leave the cursor on the final replacement.
    this.redraw();
  }

  private deleteMotion(key: string): boolean {
    const finish = (sequence: string) => {
      this.repeat(() => this.send(sequence));
      const change = this.operator === "change";
      this.operator = undefined;
      if (change) this.insert();
      else this.redraw();
    };

    switch (key) {
      case "d": // dd
        // Delete the current line's contents and its following newline.
        this.repeat(() => {
          this.send("\x01"); // Ctrl-A
          this.send("\x0b"); // Ctrl-K
          this.send("\x1b[3~"); // Delete (joins next line when present)
        });
        {
          const change = this.operator === "change";
          this.operator = undefined;
          if (change) this.insert(); else this.redraw();
        }
        return true;
      // Use Kitty's unambiguous Alt-D sequence rather than ESC+d.  Pi enables
      // the Kitty keyboard protocol in terminals that support it, where the
      // legacy ESC+d sequence is deliberately not recognized as Alt-D.
      case "w": case "e": finish("\x1b[100;3u"); return true; // Alt-D, delete word forward
      case "b": finish("\x17"); return true; // Ctrl-W, delete word backward
      case "$": finish("\x0b"); return true; // Ctrl-K
      case "0": finish("\x15"); return true; // Ctrl-U
      case "h": finish("\x7f"); return true;
      case "l": finish("\x1b[3~"); return true;
      default: return false;
    }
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
        this.send("\x17"); // Same word deletion/undo behavior as Ctrl-W.
        return;
      }
      super.handleInput(data);
      return;
    }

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
      if (data.length === 1 && data.charCodeAt(0) >= 32) {
        this.replace(data);
      } else {
        this.pendingReplace = false;
        this.count = "";
        super.handleInput(data);
      }
      return;
    }

    if (!this.operator && matchesKey(data, "ctrl+v")) {
      this.visual("visual block");
      return;
    }

    if (matchesKey(data, "shift+v")) data = "V";
    else if (matchesKey(data, "v")) data = "v";
    else if (matchesKey(data, "shift+g")) data = "G";
    else if (matchesKey(data, "g")) data = "g";
    else if (matchesKey(data, "shift+h")) data = "H";
    else if (matchesKey(data, "shift+l")) data = "L";

    // In Visual mode only movement/selection keys may reach the editor.
    if (this.selection) {
      for (const [key, motion] of [["left", "h"], ["down", "j"], ["up", "k"],
        ["right", "l"], ["home", "0"], ["end", "$"]] as const) {
        if (matchesKey(data, key)) { data = motion; break; }
      }
      if (matchesKey(data, "delete") || matchesKey(data, "backspace")) data = "d";
    }
    if (data.length !== 1 || data.charCodeAt(0) < 32) {
      if (!this.selection) super.handleInput(data);
      return;
    }

    if (this.operator) {
      if (this.deleteMotion(data)) return;
      // Invalid operator/motion: cancel it, as Vim does.
      this.operator = undefined;
      this.redraw();
      return;
    }

    if (/^[1-9]$/.test(data) || (data === "0" && this.count)) {
      this.count += data;
      this.redraw();
      return;
    }

    const wasG = this.pendingG;
    this.pendingG = false;
    switch (data) {
      case "g":
        if (wasG) this.jumpDraft(false);
        else { this.pendingG = true; this.redraw(); }
        return;
      case "G": this.jumpDraft(true); return;
      case "H": case "L":
        this.count = "";
        this.moveTab?.(data === "L" ? 1 : -1);
        return;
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
          const line = this.getCursor().line + delta * (Number(this.count) || 1);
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

    switch (data) {
      case "i": this.insert(); return;
      case "a": this.send("\x1b[C"); this.insert(); return;
      case "I": this.send("\x01"); this.insert(); return;
      case "A": this.send("\x05"); this.insert(); return;
      case "h": this.repeat(() => this.send("\x1b[D")); return;
      case "j": this.repeat(() => this.send("\x1b[B")); return;
      case "k": this.repeat(() => this.send("\x1b[A")); return;
      case "l": this.repeat(() => this.send("\x1b[C")); return;
      case "w": this.repeat(() => this.send("\x1b[1;5C")); return; // Ctrl-Right
      case "b": this.repeat(() => this.send("\x1b[1;5D")); return; // Ctrl-Left
      case "0": this.send("\x01"); return;
      case "^": this.send("\x01"); return;
      case "$": this.send("\x05"); return;
      case "x": this.repeat(() => this.send("\x1b[3~")); return;
      case "X": this.repeat(() => this.send("\x7f")); return;
      case "d": this.operator = "delete"; this.redraw(); return;
      case "c": this.operator = "change"; this.redraw(); return;
      case "C": this.operator = "change"; this.deleteMotion("$"); return;
      case "r": this.pendingReplace = true; this.redraw(); return;
      case "f": this.beginFind(1, false); return;
      case "F": this.beginFind(-1, false); return;
      case "t": this.beginFind(1, true); return;
      case "T": this.beginFind(-1, true); return;
      case ";": if (this.lastFind) this.find(this.lastFind); return;
      case ",":
        if (this.lastFind) this.find({ ...this.lastFind, direction: this.lastFind.direction === 1 ? -1 : 1 });
        return;
      case "o": this.send("\x05"); this.send("\x0a"); this.insert(); return;
      case "O": this.send("\x01"); this.send("\x0a"); this.send("\x1b[A"); this.insert(); return;
      case "u": this.send("\x1f"); return; // Ctrl-_, Pi's undo binding
      default: this.count = ""; this.redraw(); return;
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
