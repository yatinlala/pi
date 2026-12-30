import assert from "node:assert";
import { after, before, describe, it } from "node:test";
import { inflateSync } from "node:zlib";
import { ScrollView, type ScrollViewScrollbar } from "../src/components/scroll-view.ts";
import { Text } from "../src/components/text.ts";
import { VStack } from "../src/components/v-stack.ts";
import type { Terminal } from "../src/terminal.ts";
import {
	encodeKitty,
	registerKittyImageMetadata,
	resetCapabilitiesCache,
	setCapabilities,
} from "../src/terminal-image.ts";
import { TuiAltScreen, type TuiAltScreenOptions } from "../src/tui-alt-screen.ts";
import { stripTerminalSequences, visibleWidth } from "../src/utils.ts";
import { VirtualTerminal } from "./virtual-terminal.ts";

const CELL_HEIGHT = 20;
const COLUMNS = 40;

interface Region {
	x: number;
	y: number;
	width: number;
	height: number;
	position: number;
	row: number;
	before: string;
	after: string;
}

/** Implements the parts of OSC 2254 and mode 5523 pi uses, by the text of the spec, on a grid of plain text. */
class SmoothTerminal extends VirtualTerminal implements Terminal {
	readonly supported: boolean;
	grid: string[];
	region: Region | undefined;
	kittyMouse = false;
	image: { width: number; height: number; pixels: Buffer } | undefined;
	/** Pixels from the top of the screen to the thumb image. */
	thumbTop: number | undefined;
	placements: { row: number; rows: number; sourceY: number }[] = [];
	uploads = 0;
	written = "";
	cellHeight = CELL_HEIGHT;

	constructor(rows: number, supported = true) {
		super(COLUMNS, rows);
		this.supported = supported;
		this.grid = Array.from({ length: rows }, () => " ".repeat(COLUMNS));
	}

	override write(data: string): void {
		this.written += data;
		super.write(data);
		let row = 0;
		const pattern =
			/\x1b\]2254;([^\x1b]*)\x1b\\|\x1b\[(\d+);\d+H(?:\x1b\[2K((?:(?!\x1b\[\d+;\d+H|\x1b\]2254|\x1b\[\?|\x1b_G).)*))?|\x1b\[\?5523(\$p|h|l)|\x1b\[(16t|2J)|\x1b_G([^;\x1b]*)(?:;([^\x1b]*))?\x1b\\/gs;
		for (const match of data.matchAll(pattern)) {
			if (match[1] !== undefined) this.command(match[1]);
			else if (match[2] !== undefined) {
				row = Number(match[2]) - 1;
				if (match[3] !== undefined) this.grid[row] = pad(stripTerminalSequences(match[3]));
			} else if (match[4] === "$p") this.reply(`\x1b[?5523;${this.supported ? 2 : 0}$y`);
			else if (match[4]) this.kittyMouse = match[4] === "h";
			else if (match[5] === "16t") this.reply(`\x1b[6;${this.cellHeight};10t`);
			else if (match[6] !== undefined) this.graphics(match[6], match[7] ?? "", row);
			else this.grid.fill(" ".repeat(COLUMNS));
		}
	}

	override resize(columns: number, rows: number): void {
		this.region = undefined;
		this.grid = Array.from({ length: rows }, () => " ".repeat(columns));
		super.resize(columns, rows);
	}

	private reply(data: string): void {
		setImmediate(() => this.sendInput(data));
	}

	private graphics(body: string, payload: string, row: number): void {
		const keys = new Map(body.split(",").map((pair) => pair.split("=") as [string, string]));
		if (keys.get("a") === "d") {
			this.thumbTop = undefined;
			if (keys.get("d") === "a") this.placements = this.placements.filter(({ row, rows }) => row + rows <= 0);
			if (keys.get("d") === "i" && keys.get("i") === "123") this.placements = [];
		} else if (keys.get("i") === "123") {
			if (keys.get("a") === "T") this.uploads++;
			assert.strictEqual(this.uploads, 1);
			this.placements.push({ row, rows: Number(keys.get("r")), sourceY: Number(keys.get("y") ?? 0) });
		} else if (keys.get("a") === "t") {
			assert.ok(payload.length <= 4096, "one graphics command holds at most 4096 bytes");
			const pixels = inflateSync(Buffer.from(payload, "base64"));
			const [width, height] = [Number(keys.get("s")), Number(keys.get("v"))];
			assert.strictEqual(pixels.length, width * height * 4);
			this.image = { width, height, pixels };
			this.thumbTop = undefined;
		} else {
			assert.ok(this.image, "only an uploaded image is placed");
			assert.ok(Number(keys.get("Y")) < CELL_HEIGHT);
			this.thumbTop = row * CELL_HEIGHT + Number(keys.get("Y"));
		}
	}

	private command(body: string): void {
		if (!this.supported) return;
		const keys = new Map(body.split(":").map((pair) => [pair[0]!, pair.slice(2)]));
		const number = (key: string) => Number(keys.get(key));
		switch (keys.get("a")) {
			case "q":
				this.reply(`\x1b]2254;${body}\x1b\\`);
				return;
			case "d":
				// A frame sent before pi knows of a new cell size defines a region the terminal rejects.
				if (number("P") % this.cellHeight !== 0) return;
				assert.ok(number("y") - 1 + number("h") <= this.rows && number("x") - 1 + number("w") <= COLUMNS);
				this.region = {
					x: number("x") - 1,
					y: number("y") - 1,
					width: number("w"),
					height: number("h"),
					position: number("P"),
					row: number("P") / this.cellHeight,
					before: "",
					after: "",
				};
				return;
			case "r":
				this.region = undefined;
				return;
			case "s": {
				const region = this.region;
				assert.ok(region || this.cellHeight !== CELL_HEIGHT, "only defined regions are scrolled");
				if (!region) return;
				const position = number("P");
				if (position === region.position) return;
				const exact = position / this.cellHeight;
				const row = position > region.position ? Math.ceil(exact) : Math.floor(exact);
				this.moveRows(region, row - region.row);
				region.row = row;
				region.position = position;
			}
		}
	}

	private moveRows(region: Region, count: number): void {
		for (const placement of this.placements) placement.row -= count;
		for (let step = 0; step < Math.abs(count); step++) {
			const cells = this.cells(region);
			if (count > 0) {
				const entering = region.after || "?".repeat(region.width);
				region.after = "";
				region.before = cells.shift()!;
				cells.push(entering);
			} else {
				const entering = region.before || "?".repeat(region.width);
				region.before = "";
				region.after = cells.pop()!;
				cells.unshift(entering);
			}
			for (const [index, text] of cells.entries()) {
				const line = this.grid[region.y + index]!;
				this.grid[region.y + index] = line.slice(0, region.x) + text + line.slice(region.x + region.width);
			}
		}
	}

	private cells(region: Region): string[] {
		return this.grid
			.slice(region.y, region.y + region.height)
			.map((line) => line.slice(region.x, region.x + region.width));
	}

	/** The rows drawn in the region from top to bottom with their pixel offset, the partly visible one included. */
	displayed(): Array<{ y: number; text: string }> {
		assert.ok(this.region, "a region is defined");
		const { cellHeight } = this;
		const offset = this.region.row * cellHeight - this.region.position;
		const rows = this.cells(this.region).map((text, index) => ({ y: index * cellHeight + offset, text }));
		if (offset > 0) rows.unshift({ y: offset - cellHeight, text: this.region.before });
		if (offset < 0) rows.push({ y: this.region.height * cellHeight + offset, text: this.region.after });
		return rows.map(({ y, text }) => ({ y, text: text.trimEnd() }));
	}
}

function pad(text: string): string {
	return text + " ".repeat(Math.max(0, COLUMNS - visibleWidth(text)));
}

function scroll(pixels: number, y = 2, phase = 2): string {
	const delta = pixels < 0 ? `${-pixels}:1` : `${pixels}`;
	return `\x1b[>4:1;3;${y};20;30;0;1;1:0;0;${delta};2;2;${phase};0M`;
}

async function setup(
	options: {
		scrollbar?: ScrollViewScrollbar;
		supported?: boolean;
		lines?: string[];
		thumbStyle?: (text: string) => string;
		tui?: TuiAltScreenOptions;
	} = {},
) {
	const terminal = new SmoothTerminal(8, options.supported);
	const lines = options.lines ?? Array.from({ length: 60 }, (_, index) => `line ${index}`);
	const text = new Text(lines.join("\n"), 0, 0);
	const view = new ScrollView(text, {
		follow: "end",
		primary: true,
		scrollbar: options.scrollbar ?? "auto",
		...(options.thumbStyle ? { scrollbarThumbStyle: options.thumbStyle } : {}),
	});
	const dock = new Text("dock 1\ndock 2", 0, 0);
	const tui = new TuiAltScreen(terminal, undefined, undefined, {
		smoothScroll: true,
		scrollToEndIndicator: () => "[end]",
		...options.tui,
	});
	tui.setLayoutRoot(
		new VStack([
			{ component: view, basis: 0, grow: 1 },
			{ component: dock, basis: "auto" },
		]),
	);
	tui.start();
	const settle = async () => {
		await new Promise((resolve) => setTimeout(resolve, 40));
		await terminal.waitForRender();
	};
	await settle();
	const send = async (...inputs: string[]) => {
		for (const input of inputs) terminal.sendInput(input);
		await settle();
	};
	/** Every displayed row is the content row that belongs at its pixel position. */
	const assertDisplay = (content = lines) => {
		const position = terminal.region!.position;
		const { cellHeight } = terminal;
		assert.strictEqual(position, view.scrollTop * cellHeight - view.rowOffset);
		for (const { y, text: shown } of terminal.displayed()) {
			assert.strictEqual(shown, content[(position + y) / cellHeight], `at pixel ${position + y}`);
		}
	};
	return { terminal, tui, view, text, lines, send, settle, assertDisplay };
}

describe("smooth scrolling", () => {
	before(() => setCapabilities({ images: null, trueColor: true, hyperlinks: true }));
	after(() => resetCapabilitiesCache());

	it("follows pixel deltas in both directions and draws every row where it belongs", async () => {
		const { terminal, tui, view, send, assertDisplay } = await setup();
		assert.strictEqual(terminal.kittyMouse, true);
		assert.strictEqual(tui.isFollowingOutput, true);
		const end = 54 * CELL_HEIGHT;

		await send(scroll(-7));
		assert.strictEqual(terminal.region!.position, end - 7);
		assert.strictEqual(tui.isFollowingOutput, false);
		assert.strictEqual(terminal.region!.height, 5, "the jump-to-end row is outside the region");
		assert.strictEqual(terminal.grid[5]!.replace(/[│┃]/, "").trim(), "[end]");
		assertDisplay();

		// One frame can hold events of both directions, larger moves, and moves past the content.
		for (const moves of [[-5], [3], [-30, 4], [30, -4], [-333], [1], [-1], [-1, 1], [250, -249], [-9999], [13]]) {
			await send(...moves.map((pixels) => scroll(pixels)));
			assertDisplay();
		}
		await send(scroll(9999));
		assert.strictEqual(tui.isFollowingOutput, true);
		assert.strictEqual(view.rowOffset, 0);
		assertDisplay();

		tui.stop();
		assert.strictEqual(terminal.kittyMouse, false);
		assert.strictEqual(terminal.region, undefined);
	});

	it("stays correct over a random mix of input", async () => {
		const { terminal, tui, send, assertDisplay } = await setup({ scrollbar: "always" });
		let seed = 42;
		const random = (limit: number) => {
			seed = (seed * 1103515245 + 12345) & 0x7fffffff;
			return (seed >> 8) % limit;
		};
		for (let frame = 0; frame < 60; frame++) {
			const inputs = Array.from({ length: 1 + random(4) }, () => {
				if (random(8) === 0) return random(2) === 0 ? "\x1b[5~" : "\x1b[6~";
				return scroll(random(120) - 65);
			});
			await send(...inputs);
			assertDisplay();
			const scrollbar = terminal.grid.slice(0, 6).map((line) => line[COLUMNS - 1]);
			assert.ok(scrollbar.every((cell) => cell === "│" || cell === "┃") && scrollbar.includes("┃"));
		}
		tui.stop();
	});

	it("moves less than a row without writing rows", async () => {
		const { terminal, tui, send, assertDisplay } = await setup({ scrollbar: "hidden" });
		await send(scroll(-105));
		terminal.written = "";
		await send(scroll(-3));
		assert.match(terminal.written, /\x1b\]2254;a=s:i=1:P=\d+\x1b\\/);
		assert.doesNotMatch(terminal.written, /\x1b\[2K/);
		assertDisplay();
		tui.stop();
	});

	it("redraws the partly visible row when its content changes", async () => {
		const { tui, text, lines, send, settle, view, assertDisplay } = await setup();
		await send(scroll(-305), scroll(2));
		const edge = view.scrollTop + (view.rowOffset > 0 ? -1 : 5);
		const changed = lines.map((line, index) => (index === edge ? "changed" : line));
		text.setText(changed.join("\n"));
		tui.requestRender();
		await settle();
		assertDisplay(changed);
		tui.stop();
	});

	it("keeps the position while output is appended", async () => {
		const { terminal, tui, text, lines, send, settle, assertDisplay } = await setup();
		await send(scroll(-105));
		const position = terminal.region!.position;
		const longer = [...lines, "more", "output"];
		text.setText(longer.join("\n"));
		tui.requestRender();
		await settle();
		assert.strictEqual(terminal.region!.position, position);
		assertDisplay(longer);
		tui.stop();
	});

	it("draws on whole rows while an overlay is open, and defines the region again after a resize", async () => {
		const { terminal, tui, view, send, settle, assertDisplay } = await setup();
		await send(scroll(-105));
		const overlay = tui.showOverlay(new Text("overlay", 0, 0));
		await settle();
		assert.strictEqual(terminal.region, undefined);
		assert.strictEqual(view.rowOffset, 0);
		const before = view.scrollTop;
		await send(scroll(-15, 1));
		assert.strictEqual(view.scrollTop, before);
		await send(scroll(-15, 1));
		assert.strictEqual(view.scrollTop, before - 1);
		overlay.hide();
		await settle();
		await send(scroll(-3));
		assertDisplay();
		terminal.resize(COLUMNS, 10);
		await settle();
		assertDisplay();
		tui.stop();
	});

	it("draws every row where it belongs after the font size changed between two rows", async () => {
		const { terminal, tui, send, settle, assertDisplay } = await setup();
		await send(scroll(-605));
		terminal.cellHeight = 10;
		terminal.resize(COLUMNS, 16);
		await settle();
		assertDisplay();
		tui.stop();
	});

	it("follows new output again when scrolling down at an end reached without following it", async () => {
		const { tui, view, send } = await setup();
		view.scrollTo(54, { disableFollow: true });
		await send(scroll(5));
		assert.strictEqual(tui.isFollowingOutput, true);
		tui.stop();
	});

	it("scrolls by rows when the terminal lacks the protocols", async () => {
		const { terminal, tui, view, send } = await setup({ supported: false });
		assert.strictEqual(terminal.kittyMouse, false);
		await send("\x1b[<64;1;1M");
		assert.strictEqual(view.scrollTop, 53);
		assert.strictEqual(terminal.region, undefined);
		tui.stop();
	});

	it("does not query the terminal unless enabled", async () => {
		const { terminal, tui } = await setup({ tui: { smoothScroll: false } });
		assert.doesNotMatch(terminal.written, /2254|5523/);
		tui.stop();
	});

	it("scales touchpad distances, but not wheel clicks, by the configured speed", async () => {
		const { terminal, tui, send, assertDisplay } = await setup({ tui: { smoothScrollSpeed: 1.5 } });
		// Halves of a pixel add up over events.
		await send(scroll(-7), scroll(-7));
		assert.strictEqual(terminal.region!.position, 54 * CELL_HEIGHT - 21);
		assertDisplay();
		await send("\x1b[>4:1190524086;3;2;20;30;0;1;0:0;0;120:1;1:5000;0;0;0M");
		assert.strictEqual(terminal.region!.position, 49 * CELL_HEIGHT - 21);
		tui.stop();
	});

	it("moves wheel clicks by the terminal's lines per click", async () => {
		const { tui, view, send } = await setup();
		await send("\x1b[>4:1190524086;3;2;20;30;0;1;0:0;0;120:1;1:5000;0;0;0M");
		assert.deepStrictEqual([view.scrollTop, view.rowOffset], [49, 0]);
		tui.stop();
	});

	it("selects text from detailed mouse reports, treating motion inside a cell as no motion", async () => {
		const copied: string[] = [];
		const { tui, send } = await setup({
			tui: {
				copySelection: async (value) => {
					copied.push(value);
					return true;
				},
			},
		});
		const pointer = (type: number, x: number, held: number, extra = "") =>
			`\x1b[>${type}:1;${x};1;5;5;${held};1;1:0${extra}M`;
		await send(pointer(1, 1, 1, ";1;1"), pointer(3, 1, 1), pointer(2, 1, 0, ";1;1"));
		assert.deepStrictEqual(copied, []);
		await send(pointer(1, 6, 1, ";1;1"), pointer(3, 7, 1), pointer(2, 7, 0, ";1;1"));
		assert.deepStrictEqual(copied, ["54"]);
		tui.stop();
	});
});

describe("smooth scrollbar", () => {
	before(() => setCapabilities({ images: "kitty", trueColor: true, hyperlinks: true }));
	after(() => resetCapabilitiesCache());
	const thumbStyle = (text: string) => `\x1b[38;2;10;20;30m${text}\x1b[39m`;
	// 60 rows of 20 pixels in a view of 6 rows: the thumb has its minimum height of 2 rows on a track of 120 pixels.
	const TRAVEL = 120 - 40;
	const MAX_POSITION = 54 * CELL_HEIGHT;
	const pointer = (type: number, pixelY: number, held: number) =>
		`\x1b[>${type}:1;${COLUMNS};${Math.floor(pixelY / CELL_HEIGHT) + 1};395;${pixelY};${held};1;1:0${type === 3 ? "" : ";1;1"}M`;
	const thumbCells = (terminal: SmoothTerminal) => terminal.grid.filter((line) => /[┃█]/.test(line)).length;

	it("scrolls an image through both partial rows without gaps, duplicates or repeated uploads", async () => {
		const lines = Array.from({ length: 60 }, (_, index) => `line ${index}`);
		registerKittyImageMetadata({ imageId: 123, columns: 4, rows: 3, widthPx: 40, heightPx: 60 });
		lines.splice(48, 3, encodeKitty("AAAA", { imageId: 123, columns: 4, rows: 3, moveCursor: false }), "", "");
		const { terminal, tui, send } = await setup({
			lines,
			scrollbar: "hidden",
			tui: { scrollToEndIndicator: undefined },
		});
		let position = MAX_POSITION;
		for (const delta of [-65, -2, -20, -30, -80, -39, 2, 7, 20, 61, 43, 20, -3, 20, 10]) {
			await send(scroll(delta));
			position += delta;
			assert.strictEqual(terminal.region?.position, position);
			const visible = [];
			for (const { row, rows, sourceY } of terminal.placements) {
				for (let i = 0; i < rows; i++) {
					const contentRow: number = terminal.region.row + row + i;
					assert.strictEqual(sourceY + i * CELL_HEIGHT, (contentRow - 48) * CELL_HEIGHT);
					visible.push(contentRow);
				}
			}
			const expected = [48, 49, 50].filter(
				(row) => (row + 1) * CELL_HEIGHT > position && row * CELL_HEIGHT < position + 6 * CELL_HEIGHT,
			);
			assert.deepStrictEqual(
				visible.sort((a, b) => a - b),
				expected,
			);
		}
		tui.stop();
	});

	it("moves the thumb by pixels in the theme's color, over an unbroken track", async () => {
		const { terminal, tui, send } = await setup({ scrollbar: "always", thumbStyle });
		assert.deepStrictEqual([terminal.image?.height, terminal.thumbTop], [40, TRAVEL]);
		const { width, pixels } = terminal.image!;
		const center = (20 * width + width / 2) * 4;
		assert.deepStrictEqual([...pixels.subarray(center, center + 4)], [10, 20, 30, 255]);
		assert.strictEqual(pixels[3], 0, "the corners are transparent");
		await send(scroll(-100));
		assert.strictEqual(terminal.thumbTop, Math.round(((MAX_POSITION - 100) / MAX_POSITION) * TRAVEL));
		assert.strictEqual(thumbCells(terminal), 0);
		assert.ok(terminal.grid.slice(0, 6).every((line) => line.endsWith("│")));
		tui.stop();
		assert.strictEqual(terminal.thumbTop, undefined);
	});

	it("follows a drag inside a cell and grows wider under the pointer", async () => {
		const { terminal, tui, view, send, assertDisplay } = await setup({ scrollbar: "always", thumbStyle });
		const opaque = () => terminal.image!.pixels.filter((value, index) => index % 4 === 3 && value === 255).length;
		const idle = opaque();
		await send(pointer(1, 101, 1));
		assert.strictEqual(terminal.region!.position, MAX_POSITION, "a press on the thumb does not move it");
		await send(pointer(3, 98, 1), pointer(3, 97, 1));
		assert.strictEqual(terminal.thumbTop, TRAVEL - 4);
		assert.strictEqual(terminal.region!.position, Math.round(((TRAVEL - 4) / TRAVEL) * MAX_POSITION));
		assert.ok(opaque() > idle);
		assertDisplay();
		await send(
			pointer(3, -50, 1)
				.replace("-50", "50:1")
				.replace(/;-?\d+;395/, ";1;395"),
		);
		assert.deepStrictEqual([view.scrollTop, terminal.thumbTop], [0, 0]);
		await send(pointer(2, 5, 0), pointer(3, 60, 0));
		assert.strictEqual(view.scrollTop, 0, "the drag ended");
		tui.stop();
	});

	it("hides with an auto scrollbar", async () => {
		const { terminal, tui, send, view } = await setup({ thumbStyle });
		assert.strictEqual(terminal.thumbTop, undefined);
		await send(scroll(-50));
		assert.notStrictEqual(terminal.thumbTop, undefined);
		await new Promise((resolve) => setTimeout(resolve, 1100));
		assert.strictEqual(view.isScrollbarVisible, false);
		assert.strictEqual(terminal.thumbTop, undefined);
		tui.stop();
	});

	it("draws the thumb with characters where something covers it, or without a 24-bit color", async () => {
		const { terminal, tui, settle } = await setup({ scrollbar: "always", thumbStyle });
		const bottom = tui.showOverlay(new Text("overlay", 0, 0), { anchor: "bottom-right", margin: { bottom: 2 } });
		await settle();
		assert.strictEqual(terminal.thumbTop, undefined);
		assert.ok(thumbCells(terminal) > 0);
		bottom.hide();
		const top = tui.showOverlay(new Text("overlay", 0, 0), { anchor: "top-left" });
		await settle();
		assert.strictEqual(terminal.thumbTop, TRAVEL, "an overlay elsewhere leaves the image");
		top.hide();
		tui.stop();

		const plain = await setup({ scrollbar: "always" });
		assert.strictEqual(plain.terminal.thumbTop, undefined);
		assert.strictEqual(thumbCells(plain.terminal), 2);
		plain.tui.stop();
	});

	it("places the thumb again after a resize", async () => {
		const { terminal, tui, settle } = await setup({ scrollbar: "always", thumbStyle });
		terminal.thumbTop = undefined;
		terminal.resize(COLUMNS, 10);
		await settle();
		assert.strictEqual(terminal.thumbTop, 8 * CELL_HEIGHT - terminal.image!.height);
		tui.stop();
	});
});
