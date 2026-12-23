import assert from "node:assert";
import { describe, it } from "node:test";
import { parseKittyMouseEvent, parseKittyMouseModeReport } from "../src/kitty-mouse.ts";
import { StdinBuffer } from "../src/stdin-buffer.ts";

const parse = (params: string) => parseKittyMouseEvent(`\x1b[>${params}M`);

describe("parseKittyMouseEvent", () => {
	// Written by the handlers of kitty itself (nightly of 2026-12-21, touch_scroll_multiplier 2), not from the spec.
	it("reads the buttons and motion kitty reports", () => {
		const cases = [
			["1:1190887832;4;1;35;10;1;1;0:1000;1;1", { kind: "press", x: 3, y: 0, pixelY: 10, sgrButton: 0 }],
			["3:1190925308;6;1;55;10;1;1;0:1000", { kind: "motion", x: 5, y: 0, pixelY: 10, sgrButton: 32 }],
			["2:1190946588;6;1;55;10;0;1;0:1000;1;1", { kind: "release", x: 5, y: 0, pixelY: 10, sgrButton: 0 }],
			["1:1190951060;4;1;35;10;4;1;0:1000;3;1", { kind: "press", x: 3, y: 0, pixelY: 10, sgrButton: 2 }],
			["3:1190969575;8;1;75;10;0;1;0:1000", { kind: "motion", x: 7, y: 0, pixelY: 10, sgrButton: 35 }],
			["5:1190514446;1;1;0;0;0;1;0:0", { kind: "ignored" }],
			["6:1190514447;1;1;0;0;0;1;0:0", { kind: "leave" }],
		] as const;
		for (const [params, expected] of cases) assert.deepStrictEqual(parse(params), expected, params);
	});

	it("reads the scrolling kitty reports", () => {
		const scroll = (params: string) => {
			const event = parse(params);
			assert.ok(event?.kind === "scroll", params);
			return [event.delta, event.unit, event.multiplier, event.gestureStart, event.sgrModifiers];
		};
		assert.deepStrictEqual(scroll("4:1190665867;1;1;0;0;0;1;0:0;0;9:1;2:2000;2;1;0"), [-9, "pixel", 2, true, 0]);
		assert.deepStrictEqual(scroll("4:1190704190;1;1;0;0;0;1;0:0;0;13;2:2000;2;2;0"), [13, "pixel", 2, false, 0]);
		assert.deepStrictEqual(scroll("4:1190718645;1;1;0;0;0;3;0:0;0;13;2:2000;2;2;0"), [13, "pixel", 2, false, 8]);
		assert.deepStrictEqual(scroll("4:1190842526;1;1;0;0;0;1;0:0;0;15:1;2:2000;2;2;1"), [-15, "pixel", 2, false, 0]);
		assert.deepStrictEqual(scroll("4:1190524086;1;1;0;0;0;1;0:0;0;120:1;1:5000;0;0;0"), [-1, "click", 5, false, 0]);
		assert.deepStrictEqual(scroll("4:1190573400;1;1;0;0;0;1;0:0;0;30:1;1:5000;0;0;0"), [-0.25, "click", 5, false, 0]);
	});

	it("reads the example of a press and a release outside the window from the spec", () => {
		assert.deepStrictEqual(parse("1:101;10;5;95;83;1;1;4:16000;1;1"), {
			kind: "press",
			x: 9,
			y: 4,
			pixelY: 83,
			sgrButton: 0,
		});
		assert.deepStrictEqual(parse("2:104;1;5;30:1;83;0;1;4:52000;1;1"), {
			kind: "release",
			x: 0,
			y: 4,
			pixelY: 83,
			sgrButton: 0,
		});
	});

	it("ignores unknown types, extra buttons and unknown units, and accepts added parameters", () => {
		assert.deepStrictEqual(parse("9:1;1;1;0;0;0;1;0:0"), { kind: "ignored" });
		assert.deepStrictEqual(parse("1:1;1;1;0;0;8;1;0:0;4;1"), { kind: "ignored" });
		assert.deepStrictEqual(parse("4:1;1;1;0;0;0;1;0:0;0;5;3;1;0;0"), { kind: "ignored" });
		assert.strictEqual(parse("1:1:5;1;1;0;0;1;1;0:0:7;1;1;99")?.kind, "press");
		assert.strictEqual(parseKittyMouseEvent("\x1b[<0;1;1M"), undefined);
	});

	it("reads the mode report", () => {
		assert.strictEqual(parseKittyMouseModeReport("\x1b[?5523;2$y"), true);
		assert.strictEqual(parseKittyMouseModeReport("\x1b[?5523;0$y"), false);
		assert.strictEqual(parseKittyMouseModeReport("\x1b[?2026;2$y"), undefined);
	});

	it("arrives as one sequence when split across chunks", () => {
		const buffer = new StdinBuffer();
		const sequences: string[] = [];
		buffer.on("data", (sequence) => sequences.push(sequence));
		const event = "\x1b[>4:9;3;2;20;30;0;1;1:0;0;7:1;2;2;1;0M";
		const reply = "\x1b]2254;a=q:e=s:P=0\x1b\\";
		buffer.process(event.slice(0, 12));
		buffer.process(event.slice(12) + reply.slice(0, 14));
		buffer.process(reply.slice(14));
		assert.deepStrictEqual(sequences, [event, reply]);
	});
});
