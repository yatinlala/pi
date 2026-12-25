import assert from "node:assert";
import { after, before, describe, it } from "node:test";
import { ScrollView } from "../src/components/scroll-view.ts";
import { SelectList } from "../src/components/select-list.ts";
import { Text } from "../src/components/text.ts";
import { VStack } from "../src/components/v-stack.ts";
import { isOverText } from "../src/pointer-shape.ts";
import { hyperlink } from "../src/terminal-image.ts";
import { TuiAltScreen } from "../src/tui-alt-screen.ts";
import { VirtualTerminal } from "./virtual-terminal.ts";

const URL = "https://example.com/docs";
const MULTIPLEXER_ENV = ["TMUX", "ZELLIJ", "STY", "TERM"];

class PointerTerminal extends VirtualTerminal {
	/** The shape last set, undefined while the terminal chooses it. */
	shape: string | undefined;
	shapeWrites = 0;

	override write(data: string): void {
		for (const match of data.matchAll(/\x1b\]22;([^\x1b]*)\x1b\\/g)) {
			this.shape = match[1] || undefined;
			this.shapeWrites++;
		}
		super.write(data);
	}
}

async function setup(lines: string[]) {
	const terminal = new PointerTerminal(40, 6);
	const list = new SelectList([{ value: "a", label: "first item" }], 5, {
		selectedPrefix: (text) => text,
		selectedText: (text) => text,
		description: (text) => text,
		scrollInfo: (text) => text,
		noMatch: (text) => text,
	});
	const view = new ScrollView(new Text(lines.join("\n"), 0, 0), { primary: true, scrollbar: "always" });
	const tui = new TuiAltScreen(terminal, undefined, undefined, { copyOnSelect: false });
	tui.setLayoutRoot(
		new VStack([
			{ component: view, basis: 0, grow: 1 },
			{ component: list, basis: "auto" },
		]),
	);
	tui.start();
	await terminal.waitForRender();
	const at = (column: number, row: number, button = 35, end = "M") => {
		terminal.sendInput(`\x1b[<${button};${column + 1};${row + 1}${end}`);
		return terminal.shape;
	};
	return { terminal, tui, view, at };
}

describe("pointer shapes", () => {
	const saved = new Map(MULTIPLEXER_ENV.map((name) => [name, process.env[name]]));
	before(() => {
		for (const name of MULTIPLEXER_ENV) delete process.env[name];
	});
	after(() => {
		for (const [name, value] of saved) {
			if (value === undefined) delete process.env[name];
			else process.env[name] = value;
		}
	});

	it("tells text from blanks and borders", () => {
		const line = "\x1b[31m│ two words\x1b[0m   漢 │";
		const text = Array.from({ length: 20 }, (_, column) => (isOverText(line, column) ? "x" : ".")).join("");
		assert.strictEqual(text, "..xxxxxxxxx...xx....");
	});

	it("follows text, links, the scrollbar and list items", async () => {
		const lines = [`see ${hyperlink("docs", URL)} here`, ...Array.from({ length: 20 }, () => "row")];
		const { terminal, tui, view, at } = await setup(lines);
		assert.strictEqual(terminal.shape, undefined, "nothing is set before the mouse moves");
		assert.strictEqual(at(1, 0), "text");
		assert.strictEqual(at(5, 0), "pointer");
		assert.strictEqual(at(25, 0), "default");
		assert.strictEqual(at(39, 0), "grab");
		assert.strictEqual(at(39, 4), "pointer");
		assert.strictEqual(at(4, 5), "pointer");
		const writes = terminal.shapeWrites;
		at(5, 5);
		assert.strictEqual(terminal.shapeWrites, writes, "an unchanged shape is not sent again");

		at(39, 0);
		assert.strictEqual(at(39, 0, 0), "grabbing");
		assert.strictEqual(at(20, 2, 32), "grabbing", "also away from the scrollbar during the drag");
		assert.notStrictEqual(view.scrollTop, 0);
		assert.strictEqual(at(25, 2, 0, "m"), "default");
		assert.strictEqual(at(25, 1, 0), "text", "selecting");
		at(25, 1, 0, "m");
		tui.stop();
		assert.strictEqual(terminal.shape, undefined);
	});

	it("follows the content that scrolls under a resting pointer", async () => {
		const { terminal, tui, at } = await setup(["text", "", ...Array.from({ length: 20 }, () => "")]);
		assert.strictEqual(at(1, 0), "text");
		tui.scrollBy(1);
		await terminal.waitForRender();
		assert.strictEqual(terminal.shape, "default");
		tui.stop();
	});

	it("shows a link's target after a moment, until the pointer leaves it or scrolls", async () => {
		const { terminal, tui, at } = await setup([`see ${hyperlink("docs", URL)} here`, "second"]);
		const shown = () => terminal.getViewport().findIndex((line) => line.includes(URL));
		const wait = async (ms: number) => {
			await new Promise((resolve) => setTimeout(resolve, ms));
			await terminal.waitForRender();
		};
		at(5, 0);
		await wait(50);
		assert.strictEqual(shown(), -1);
		await wait(1000);
		assert.strictEqual(shown(), 1);
		at(6, 0);
		await wait(30);
		assert.strictEqual(shown(), 1, "moving within the link keeps it");
		at(1, 0);
		await wait(30);
		assert.strictEqual(shown(), -1);
		assert.ok(terminal.getViewport()[1]!.startsWith("second"));

		at(5, 0);
		at(1, 0);
		await wait(1050);
		assert.strictEqual(shown(), -1, "passing over a link shows nothing");

		at(5, 0);
		await wait(1050);
		assert.strictEqual(shown(), 1);
		at(5, 0, 65);
		await wait(30);
		assert.strictEqual(shown(), -1);
		tui.stop();
	});

	it("notices the pointer coming back to the cell where it left the window", async () => {
		const { terminal, tui } = await setup([`see ${hyperlink("docs", URL)} here`, "second"]);
		terminal.sendInput("\x1b[>3:1;6;1;55;10;0;1;0:0M");
		terminal.sendInput("\x1b[>6:1;1;1;0;0;0;1;0:0M");
		terminal.sendInput("\x1b[>3:1;6;1;55;10;0;1;0:0M");
		await new Promise((resolve) => setTimeout(resolve, 1050));
		await terminal.waitForRender();
		assert.ok(terminal.getViewport()[1]!.includes(URL));
		tui.stop();
	});

	it("leaves the shape to the terminal inside a multiplexer, which reports no hovering", async () => {
		process.env.TMUX = "/tmp/tmux";
		try {
			const { terminal, tui, at } = await setup(["text"]);
			at(1, 0, 0);
			at(1, 0, 0, "m");
			assert.strictEqual(terminal.shapeWrites, 0);
			tui.stop();
		} finally {
			delete process.env.TMUX;
		}
	});
});
