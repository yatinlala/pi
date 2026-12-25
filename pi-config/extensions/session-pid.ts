// Publish this process's session file at $XDG_RUNTIME_DIR/pi-PID (used by `sm`).
import { rmSync, writeFileSync } from "node:fs";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

export default function (pi: ExtensionAPI) {
	if (!process.env.XDG_RUNTIME_DIR) return;
	const path = `${process.env.XDG_RUNTIME_DIR}/pi-${process.pid}`;
	pi.on("session_start", (_event, ctx) => {
		const session = ctx.sessionManager.getSessionFile();
		if (session) writeFileSync(path, session);
	});
	pi.on("session_shutdown", () => rmSync(path, { force: true }));
}
