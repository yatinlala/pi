// Ctrl+Enter interrupts the running work and sends the draft at once, as in Claude Code. Enter waits for a tool call,
// or for the whole turn of Claude Code and agy, to end. It only uses Pi's own interrupt, so it works with every model.
import { setTimeout } from "node:timers/promises";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

export default function (pi: ExtensionAPI) {
	pi.registerShortcut("ctrl+enter", {
		description: "Interrupt and send now, with all queued messages",
		async handler(ctx) {
			const draft = ctx.ui.getEditorText().trim();
			// Only the editor's own Enter runs Pi's commands.
			if (/^[/!]/.test(draft)) return ctx.ui.notify("Commands do not need an interrupt. Send them with Enter.", "warning");
			if (!draft && !ctx.hasPendingMessages()) return;
			// This also moves the queued messages into the editor, before the draft.
			if (!ctx.isIdle()) ctx.abort();
			const text = ctx.ui.getEditorText().trim();
			ctx.ui.setEditorText("");
			while (!ctx.isIdle()) await setTimeout(10);
			pi.sendUserMessage(text, { expandPromptTemplates: true });
		},
	});
}
