// Run with bun test ./pi-config/tests/send-now.test.mjs
import { test } from "bun:test";
import assert from "node:assert/strict";
import sendNow from "../extensions/send-now.ts";

/** Press Ctrl+Enter. `queued` are the messages that Pi puts back into the editor on an interrupt. */
async function press({ draft = "", queued = [], idle = false }) {
	const calls = [];
	let shortcut;
	const pi = {
		registerShortcut: (_key, { handler }) => (shortcut = handler),
		sendUserMessage: (text) => calls.push(["send", text, idle]),
	};
	sendNow(pi);
	await shortcut({
		isIdle: () => idle,
		hasPendingMessages: () => queued.length > 0,
		abort() {
			calls.push(["abort"]);
			draft = [...queued, draft].filter(Boolean).join("\n\n");
			setTimeout(() => (idle = true), 30);
		},
		ui: { getEditorText: () => draft, setEditorText: (text) => (draft = text), notify: () => calls.push(["notify"]) },
	});
	return { calls, draft };
}

test("Ctrl+Enter sends the queue and the draft once the interrupted turn ended", async () => {
	assert.deepEqual(await press({ draft: "now", queued: ["first"] }), { calls: [["abort"], ["send", "first\n\nnow", true]], draft: "" });
	assert.deepEqual(await press({ queued: ["first"] }), { calls: [["abort"], ["send", "first", true]], draft: "" });
	assert.deepEqual(await press({ draft: "now", idle: true }), { calls: [["send", "now", true]], draft: "" });
});

test("Ctrl+Enter interrupts nothing without a message, or for a command", async () => {
	assert.deepEqual(await press({}), { calls: [], draft: "" });
	assert.deepEqual(await press({ draft: "/model" }), { calls: [["notify"]], draft: "/model" });
	assert.deepEqual(await press({ draft: "!ls" }), { calls: [["notify"]], draft: "!ls" });
});
