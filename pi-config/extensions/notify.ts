import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

function notify(message: string) {
	if (process.env.KITTY_WINDOW_ID) {
		process.stdout.write(`\x1b]99;;Pi — ${message}\x1b\\`);
	} else {
		process.stdout.write(`\x1b]777;notify;Pi;${message}\x07`);
	}
}

export default function (pi: ExtensionAPI) {
	pi.events.on("slop:review", () => notify("Host approval required"));
	pi.on("agent_settled", (event, ctx) => {
		if (ctx.mode === "tui" && !event.aborted) notify("Ready for input");
	});
}
