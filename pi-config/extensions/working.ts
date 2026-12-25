// While any model works, show what it does and for how long, for example "Running a command · 1m 05s".
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";

const activities: Record<string, string> = {
	bash: "Running a command",
	host_bash: "Running a command on the host",
	read: "Reading",
	ls: "Reading",
	grep: "Searching",
	find: "Searching",
	edit: "Editing",
	host_edit: "Editing",
	write: "Writing a file",
	subagent: "Waiting for a subagent",
};

function describe(toolName: string, args: { tool?: unknown } | undefined): string {
	const name = toolName.replace(/^claude_/, "");
	// Any other tool of Claude Code or agy names itself in its arguments.
	return activities[name] ?? `Using ${name === "claude" && typeof args?.tool === "string" ? args.tool : name}`;
}

export default function (pi: ExtensionAPI) {
	let context: ExtensionContext | undefined;
	let started = 0;
	let timer: ReturnType<typeof setInterval> | undefined;
	let phase = "Thinking";
	/** Replaces the activity, for example while Claude waits to repeat a request. */
	let notice: string | undefined;
	const running = new Map<string, string>();

	function show() {
		if (!timer) return;
		const seconds = Math.floor((Date.now() - started) / 1000);
		const time = seconds < 60 ? `${seconds}s` : `${Math.floor(seconds / 60)}m ${String(seconds % 60).padStart(2, "0")}s`;
		context?.ui.setWorkingMessage(`${notice ?? [...running.values()].at(-1) ?? phase} · ${time}`);
	}
	function stop() {
		clearInterval(timer);
		timer = undefined;
		running.clear();
		notice = undefined;
		phase = "Thinking";
	}

	// A tab can open while its conversation already works.
	pi.on("session_start", (_event, ctx) => {
		context = ctx;
		show();
	});
	// An automatic retry starts the agent again within the same work.
	pi.on("agent_start", (_event, ctx) => {
		context = ctx;
		if (!timer) {
			started = Date.now();
			timer = setInterval(show, 1000);
		}
		show();
	});
	pi.on("message_update", ({ assistantMessageEvent: event }) => {
		let next = event.type === "text_delta" ? "Responding" : event.type === "thinking_delta" ? "Thinking" : phase;
		if (event.type === "toolcall_start") {
			// Claude Code already runs this call. Pi starts to show its execution only when it ends.
			const call = event.partial.content[event.contentIndex];
			if (call?.type === "toolCall") next = describe(call.name, call.arguments);
		}
		if (next === phase) return;
		phase = next;
		show();
	});
	pi.on("tool_execution_start", ({ toolCallId, toolName, args }) => {
		running.set(toolCallId, describe(toolName, args));
		show();
	});
	pi.on("tool_execution_end", ({ toolCallId }) => {
		running.delete(toolCallId);
		phase = "Thinking";
		show();
	});
	pi.events.on("working:notice", (text) => {
		notice = text as string | undefined;
		show();
	});
	pi.on("agent_settled", (_event, ctx) => {
		stop();
		ctx.ui.setWorkingMessage();
	});
	pi.on("session_shutdown", stop);
}
