// While any model works, show what it does, for how long, and how much it wrote, for example
// "Running a command (2m 10s of 5m) · 6m 05s · ↓ 2.3k tokens". The first time is the activity's, the second the whole work's.
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { baseName } from "./compact-tool-calls.ts";
import type { Progress } from "./gondolin/bridge.ts";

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
	// Claude Code's own.
	Agent: "Waiting for a subagent",
	compact: "Compacting the conversation",
};
const WAITING = "Waiting for the model";
/** Seconds. Show the time of an activity only once it is this long, and this much shorter than the whole work. */
const LONG_ACTIVITY = 5;
/** Seconds without data after which the user may wonder whether the model still works. */
const LONG_SILENCE = 20;

type Args = { tool?: unknown; timeout?: unknown } | undefined;
/** `limit` is in seconds. */
type Activity = { label: string; since: number; limit?: number };

function describe(toolName: string, args: Args): string {
	const name = baseName(toolName);
	// Any other tool of Claude Code or agy names itself in its arguments.
	const tool = name === "claude" && typeof args?.tool === "string" ? args.tool : name;
	return activities[tool] ?? `Using ${tool}`;
}

function duration(seconds: number): string {
	return seconds < 60 ? `${seconds}s` : `${Math.floor(seconds / 60)}m ${String(seconds % 60).padStart(2, "0")}s`;
}

const count = (tokens: number) => (tokens < 1000 ? String(Math.round(tokens)) : `${(tokens / 1000).toFixed(1)}k`);

export default function (pi: ExtensionAPI) {
	let context: ExtensionContext | undefined;
	let timer: ReturnType<typeof setInterval> | undefined;
	let started = 0;
	/** When the model last sent anything. */
	let heard = 0;
	/** What the model does while no tool runs. */
	let phase: Activity = { label: WAITING, since: 0 };
	/** Replaces the activity, for example while Claude waits to repeat a request. */
	let notice: string | undefined;
	/** Tokens of the finished messages, and characters of the running one. */
	let written = 0;
	let characters = 0;
	/** What the agent itself reports: its tokens, if it counts them, and its background tasks. */
	let reported: number | undefined;
	let background = 0;
	/** The displayed count. It approaches the real one in steps, because agents report many tokens at once. */
	let displayed = 0;
	const running = new Map<string, Activity>();

	function show() {
		if (!timer) return;
		const now = Date.now();
		const since = (time: number) => Math.floor((now - time) / 1000);
		const total = since(started);
		// The oldest call. Claude Code runs commands one after another, unless they only read.
		const [call] = running.values();
		const { label, since: begin, limit } = call ?? phase;
		const details: string[] = [];
		const own = since(begin);
		if (limit) details.push(`${duration(own)} of ${duration(limit).replace(" 00s", "")}`);
		else if (own >= LONG_ACTIVITY && total - own >= LONG_ACTIVITY) details.push(duration(own));
		if (!call && since(heard) >= LONG_SILENCE) details.push(`no data for ${duration(since(heard))}`);
		const parts = [notice ?? label + (details.length ? ` (${details.join(", ")})` : ""), duration(total)];
		if (displayed >= 1) parts.push(`↓ ${count(displayed)} tokens`);
		if (background) parts.push(`${background} in background`);
		context?.ui.setWorkingMessage(parts.join(" · "));
	}
	function tick() {
		const tokens = reported ?? written + characters / 4;
		displayed = Math.min(tokens, displayed + Math.max(1, (tokens - displayed) * 0.15));
		show();
	}
	function enter(label: string) {
		if (label === phase.label) return;
		phase = { label, since: Date.now() };
		show();
	}
	function stop() {
		clearInterval(timer);
		timer = undefined;
		running.clear();
		notice = undefined;
		reported = undefined;
		background = 0;
		written = 0;
		characters = 0;
		displayed = 0;
	}

	// A tab can open while its conversation already works.
	pi.on("session_start", (_event, ctx) => {
		context = ctx;
		show();
	});
	// An automatic retry starts the agent again within the same work.
	pi.on("agent_start", (_event, ctx) => {
		context = ctx;
		heard = Date.now();
		if (!timer) {
			started = heard;
			timer = setInterval(tick, 100);
		}
		phase = { label: WAITING, since: heard };
		show();
	});
	pi.on("message_update", ({ assistantMessageEvent: event }) => {
		heard = Date.now();
		switch (event.type) {
			case "text_delta":
				characters += event.delta.length;
				enter("Responding");
				break;
			case "thinking_start":
				enter("Thinking");
				break;
			case "thinking_delta":
				characters += event.delta.length;
				enter("Thinking");
				break;
			case "toolcall_start": {
				// Claude Code already runs this call. Pi starts to show its execution only when it ends.
				const call = event.partial.content[event.contentIndex];
				if (call?.type === "toolCall") enter(describe(call.name, call.arguments));
				break;
			}
			case "toolcall_delta":
				characters += event.delta.length;
				break;
		}
	});
	pi.on("message_end", ({ message }) => {
		if (message.role !== "assistant") return;
		written += message.usage.output || characters / 4;
		characters = 0;
	});
	pi.on("tool_execution_start", ({ toolCallId, toolName, args }) => {
		const timeout = (args as Args)?.timeout;
		running.set(toolCallId, { label: describe(toolName, args), since: Date.now(), limit: typeof timeout === "number" ? timeout : undefined });
		show();
	});
	pi.on("tool_execution_end", ({ toolCallId, toolName }) => {
		running.delete(toolCallId);
		const [next] = running.values();
		if (next && toolName === "claude_bash") next.since = Date.now();
		heard = Date.now();
		phase = { label: WAITING, since: heard };
		show();
	});
	pi.events.on("working:progress", (data) => {
		const { phase: next, tokens, background: tasks } = data as Progress;
		heard = Date.now();
		background = tasks;
		if (tokens !== undefined) reported = (reported ?? 0) + tokens;
		if (next) enter(next === "thinking" ? "Thinking" : WAITING);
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
