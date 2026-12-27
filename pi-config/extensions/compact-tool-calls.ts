// Dense tool rows, with a continuous highlight when expanded. Neighbouring lookups share one line, as in Claude Code.
import { stripVTControlCharacters } from "node:util";
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type { ExtensionAPI, ExtensionContext, ExtensionUIContext, Theme, ToolRenderers } from "@earendil-works/pi-coding-agent";
import { Box, type Component, truncateToWidth, visibleWidth, wrapTextWithAnsi } from "@earendil-works/pi-tui";

const removedBg = { kind: "rgb", r: 74, g: 32, b: 35 } as const;
const addedBg = { kind: "rgb", r: 30, g: 58, b: 66 } as const;

function clean(text: string): string {
	return stripVTControlCharacters(text).replaceAll("\t", "    ").replace(/(?!\n)[\p{Cc}\p{Bidi_Control}]/gu, "");
}

function rows(theme: Theme, expanded: boolean, layout: (width: number) => string[], call?: Call, header?: () => string[]) {
	let cached: { width: number; version?: number; lines: string[] } | undefined;
	return {
		invalidate() { cached = undefined; },
		render(width: number) {
			const version = call?.run?.version;
			if (cached?.width === width && cached.version === version) return cached.lines;
			const lines = width > 0 ? (header?.() ?? []).map((line) => truncateToWidth(line, width, "…")) : [];
			const hidden = call?.run && !call.run.open;
			if (!hidden && width > 0) for (const line of layout(width)) {
				const fitted = truncateToWidth(line, width, "…", expanded);
				lines.push(expanded ? theme.bg("selectedBg", fitted) : fitted);
			}
			cached = { width, version, lines };
			return lines;
		},
	};
}

/**
 * Neighbouring calls that share one line. `open` shows their cards below it, `allExpanded` is the last seen state
 * of the global expand key, and `version` changes with every state that affects the drawn lines.
 */
type Run = { calls: Call[]; live: boolean; open: boolean; allExpanded: boolean; version: number };
type Call = { name: string; target: string; failed: boolean; run?: Run };

const plural = (count: number, one: string, many = `${one}s`) => `${count} ${count === 1 ? one : many}`;
/** What a run says about its calls while it is live, and after it. */
const activities: { names: string[]; live: string; done: string; count: (n: number) => string }[] = [
	{ names: ["grep", "find"], live: "searching for", done: "searched for", count: (n) => plural(n, "pattern") },
	{ names: ["read"], live: "reading", done: "read", count: (n) => plural(n, "file") },
	{ names: ["ls"], live: "listing", done: "listed", count: (n) => plural(n, "directory", "directories") },
	{ names: ["bash"], live: "running", done: "ran", count: (n) => plural(n, "shell command") },
];
export const foldable = new Set(activities.flatMap(({ names }) => names));
// Claude Code's calls have a prefix, because Pi only displays them.
export const baseName = (toolName: string) => toolName.replace(/^claude_/, "");

export function runSummary(calls: Pick<Call, "name" | "failed">[], live: boolean) {
	const text = activities.flatMap((activity) => {
		const count = calls.filter(({ name }) => activity.names.includes(name)).length;
		return count ? [`${live ? activity.live : activity.done} ${activity.count(count)}`] : [];
	}).join(", ");
	const failed = calls.filter((call) => call.failed).length;
	return text[0].toUpperCase() + text.slice(1) + (live ? "…" : "") + (failed ? ` · ${failed} failed` : "");
}

/** The lines of a run. A live run also names its latest call. */
function runLines({ calls, live, open }: Run, theme: Theme): string[] {
	const line = runSummary(calls, live);
	if (open) return [`${theme.fg("accent", "▾")} ${line}`];
	if (!live) return [theme.fg("muted", `  ${line}`)];
	return [`${theme.fg("accent", "●")} ${line}`, theme.fg("muted", `  ⎿  ${calls.at(-1)!.target}`)];
}

/** Record the drawn state of `call`, and open or close its run with the global expand key. */
function updateCall(call: Call, target: string, failed: boolean, ui: ExtensionUIContext | undefined) {
	const run = call.run;
	const allExpanded = ui?.getToolsExpanded() ?? false;
	if (run && run.allExpanded !== allExpanded) {
		run.allExpanded = run.open = allExpanded;
		run.version++;
	}
	if (run && (call.target !== target || call.failed !== failed)) run.version++;
	call.target = target;
	call.failed = failed;
}

/** Find runs of calls. Text, another tool, another message or the end of the agent's work ends a run. Thinking does not. */
function trackRuns(pi: ExtensionAPI) {
	const calls = new Map<string, Call>();
	let run: Run | undefined;
	let ui: ExtensionUIContext | undefined;
	const get = (id: string, name: string) => {
		let call = calls.get(id);
		if (!call) calls.set(id, call = { name, target: "", failed: false });
		return call;
	};
	/** Only the latest run is live, and only until something follows it. */
	const setLive = (target: Run | undefined, live: boolean) => {
		if (!target || target.live === live) return;
		target.live = live;
		target.version++;
	};
	const end = () => {
		setLive(run, false);
		run = undefined;
	};
	// Streaming repeats a message with more content, so this must accept calls that it already knows.
	const scan = (message: AgentMessage) => {
		if (message.role === "toolResult") return;
		if (message.role !== "assistant") { run = undefined; return; }
		for (const block of message.content) {
			if (block.type === "text" && block.text.trim()) run = undefined;
			if (block.type !== "toolCall") continue;
			const name = baseName(block.name);
			if (!foldable.has(name)) { run = undefined; continue; }
			const call = get(block.id, name);
			if (!call.run) {
				call.run = run ?? { calls: [], live: false, open: false, allExpanded: false, version: 0 };
				call.run.calls.push(call);
				call.run.version++;
			}
			run = call.run;
		}
	};
	const add = (message: AgentMessage) => {
		const before = run;
		scan(message);
		if (before !== run) setLive(before, false);
		setLive(run, true);
	};
	const rescan = (_event: unknown, ctx: ExtensionContext) => {
		ui = ctx.ui;
		for (const call of calls.values()) call.run = undefined;
		run = undefined;
		for (const entry of ctx.sessionManager.getBranch()) if (entry.type === "message") scan(entry.message);
		run = undefined;
	};
	pi.on("session_start", rescan);
	pi.on("session_tree", rescan);
	pi.on("message_start", (event) => add(event.message));
	pi.on("message_update", (event) => add(event.message));
	pi.on("message_end", (event) => add(event.message));
	pi.on("agent_end", end);
	return { getCall: get, getUi: () => ui };
}

/** Numbered diff lines on red and green. `fit` cuts or wraps the text of a line to a width. */
export function diffRows(lines: string[], width: number, theme: Theme, fit: (text: string, width: number) => string[]): string[] {
	const changes = lines.map((line) => /^([+ -])\s*(\d+) (.*)$/.exec(line));
	const digits = changes.reduce((max, change) => Math.max(max, change?.[2].length ?? 0), 1);
	return changes.flatMap((change) => {
		if (!change) return [theme.fg("muted", "…")];
		const [, sign, number, code] = change;
		const color = sign === "+" ? "toolDiffAdded" : sign === "-" ? "toolDiffRemoved" : "toolDiffContext";
		const bg = sign === "+" ? addedBg : sign === "-" ? removedBg : undefined;
		return fit(code, Math.max(1, width - digits - 4)).map((part, index) => {
			const line = theme.fg(color, index ? "↪ ".padStart(digits + 2) : `${number.padStart(digits)} ${sign}`) + `  ${part}`;
			return bg ? theme.style(truncateToWidth(line, width, "…", true), { bg }) : line;
		});
	});
}

const titles: Record<string, string> = {
	bash: "Bash", host_bash: "Host Bash", edit: "Edit", host_edit: "Edit", write: "Write",
	read: "Read", grep: "Grep", find: "Find", ls: "List", claude: "Claude", subagent: "Subagent", subagent_models: "Models",
};

/** Add the highlight to a tool's own component. */
function highlighted(inner: Component, theme: Theme, { expanded, outputPad }: { expanded: boolean; outputPad: number }): Box {
	const box = new Box(outputPad, 0, expanded ? (text) => theme.bg("selectedBg", text) : undefined);
	box.addChild(inner);
	return box;
}

export default function compactToolCalls(pi: ExtensionAPI) {
	const { getCall, getUi } = trackRuns(pi);
	pi.registerToolRenderer((toolName, next) => {
		const name = baseName(toolName);
		const own = Object.hasOwn(titles, name) ? undefined : next();
		if (own?.renderShell === "self") return own;
		const label = Object.hasOwn(titles, name) ? titles[name] : clean(toolName);
		const shell = name === "bash" || name === "host_bash";
		const edit = name === "edit" || name === "host_edit";
		const search = name === "grep" || name === "find";

		const compact: Required<Pick<ToolRenderers, "renderCall" | "renderResult">> = {
			renderCall(args, theme, context) {
				const fields = args as Record<string, unknown> | undefined;
				// Any other Claude Code tool names itself in its arguments.
				const title = name === "claude" && typeof fields?.tool === "string" ? clean(fields.tool) : label;
				const target = shell ? fields?.command : search ? fields?.pattern : name === "claude" ? fields?.title : name === "subagent_models" ? [fields?.agent, fields?.search].filter(Boolean).join(": ") : name === "subagent" ? fields?.task :
					fields?.path ?? fields?.file_path ?? (name === "ls" ? "." : Object.hasOwn(titles, name) || !fields ? undefined :
						Object.keys(fields).length ? JSON.stringify(fields, null, 2) : "");
				const from = Number(fields?.offset ?? 1);
				const range = name === "read" && (fields?.offset || fields?.limit) ? `:${from}${fields?.limit ? `-${from + Number(fields.limit) - 1}` : ""}` : "";
				// The task alone does not show which conversation runs it, or with what access.
				const scope = name === "subagent"
					? `${[fields?.agent ?? fields?.id, fields?.model, fields?.write && "write", fields?.background && "background"].filter(Boolean).join(", ")}: ` : "";
				const detail = typeof target === "string" ? clean(scope + target) + range : "…";
				if (edit && !context.expanded && !context.isPartial && !context.isError) return rows(theme, false, () => []);
				const dot = theme.fg(context.isError ? "error" : "accent", "●");
				const call = getCall(context.toolCallId, name);
				const line = detail.replace(/\s+/gu, " ").trim();
				updateCall(call, shell ? `$ ${line}` : search ? `"${line}"` : line, context.isError, getUi());
				// The first call draws the line of its run.
				const header = () => (call.run?.calls[0] === call ? runLines(call.run, theme) : []);
				const card = rows(theme, context.expanded, (width) => {
					const prefix = `${dot} ${theme.bold(title)}(`;
					const color = shell ? (line: string) => theme.fg("text", line) : (line: string) => line;
					const prefixWidth = visibleWidth(prefix);
					const hanging = " ".repeat(Math.min(prefixWidth, Math.max(0, width - 2)));
					if (context.expanded) {
						return `${detail})`.split("\n").flatMap((line, index) => {
							const lead = index ? hanging : prefix;
							return wrapTextWithAnsi(line, Math.max(1, width - visibleWidth(lead)))
								.map((part, partIndex) => (partIndex ? hanging : lead) + color(part));
						});
					}
					const input = `${line})`;
					const firstWidth = width - prefixWidth;
					if (firstWidth < 1 || visibleWidth(input) <= firstWidth) return [prefix + color(input)];
					const wrapped = wrapTextWithAnsi(input, firstWidth);
					const tail = truncateToWidth(wrapped.slice(1).join(" ").replace(/\)$/, ""), width - hanging.length - 1, "…");
					return [prefix + color(wrapped[0]), hanging + color(tail + ")")];
				}, call, header);
				const handleMouse: Component["handleMouse"] = (event) => {
					if (event.type !== "click" || event.button !== "left" || call.run?.calls[0] !== call) return;
					// Below an open line is the card, which Pi expands itself.
					if (call.run.open && event.y !== 0) return;
					call.run.open = !call.run.open;
					call.run.version++;
					return { handled: true };
				};
				return { ...card, handleMouse };
			},
			renderResult(result, options, theme, context) {
				const args = context.args as { path?: unknown; file_path?: unknown } | undefined;
				const rawPath = args?.path ?? args?.file_path;
				const path = typeof rawPath === "string" ? clean(rawPath).replaceAll("\n", " ") : "file";
				const text = clean(result.content.flatMap((part) => part.type === "text" ? [part.text] : []).join("\n")).replace(/\n+$/, "");
				const details: { diff?: unknown; id?: string; model?: string; shown?: number; total?: number } | undefined = result.details;
				const indent = " ".repeat(shell || name === "subagent" ? label.length + 3 : 5);
				const gutter = theme.fg("muted", "  ⎿") + indent.slice(3);
				const timeout = (context.args as { timeout?: unknown } | undefined)?.timeout;
				if (name === "subagent_models" && !options.expanded && details?.total !== undefined)
					return rows(theme, false, () => [gutter + `${details.shown} of ${details.total} models`]);
				if (edit && !context.isError && !options.isPartial) {
					const diff = typeof details?.diff === "string" && details.diff ? clean(details.diff).split("\n") : [];
					const added = diff.filter((line) => line.startsWith("+")).length;
					const removed = diff.filter((line) => line.startsWith("-")).length;
					const counts = (added ? ` ${theme.fg("toolDiffAdded", `+${added}`)}` : "") +
						(removed ? ` ${theme.fg("toolDiffRemoved", `-${removed}`)}` : "");
					return rows(theme, options.expanded, (width) => {
						const shown = options.expanded ? diff : diff.slice(0, 14);
						const lines = diffRows(shown, width - indent.length, theme, (text) => [text]).map((line) => indent + line);
						lines.unshift(gutter + `Updated ${theme.bold(path)}` + counts);
						if (diff.length > shown.length) lines.push(indent + theme.fg("muted", `… +${plural(diff.length - shown.length, "line")}`));
						return lines;
					});
				}
				const content = (context.args as { content?: unknown } | undefined)?.content;
				if (name === "write" && typeof content === "string" && !context.isError && !options.isPartial) {
					// The result only says that the write succeeded. The file text is in the arguments.
					const source = clean(content).replace(/\n$/, "");
					const written = source ? source.split("\n") : [];
					const shown = options.expanded ? written : written.slice(0, 14);
					const digits = String(shown.length).length;
					return rows(theme, options.expanded, (width) => {
						const output = [gutter + `Wrote ${plural(written.length, "line")} to ${theme.bold(path)}`];
						const hanging = indent + " ".repeat(digits + 2);
						for (const [index, line] of shown.entries()) {
							const lead = indent + theme.fg("muted", String(index + 1).padStart(digits)) + "  ";
							const body = theme.fg("toolOutput", line);
							const parts = options.expanded ? wrapTextWithAnsi(body, Math.max(1, width - hanging.length)) : [body];
							for (const [partIndex, part] of parts.entries()) output.push((partIndex ? hanging : lead) + part);
						}
						const hidden = written.length - shown.length;
						if (hidden > 0) output.push(indent + theme.fg("muted", `… +${plural(hidden, "line")}`));
						return output;
					});
				}
				const lines = text ? text.split("\n") : [];
				const call = getCall(context.toolCallId, name);
				if (name === "read" && !options.expanded && !context.isError && !options.isPartial && lines.length)
					return rows(theme, false, () => [gutter + theme.fg("muted", plural(lines.length, "line"))], call);
				const preview = options.expanded ? lines : context.isError
					? [lines.findLast((line) => /^Command (exited with code|timed out|aborted)/.test(line)) ?? lines[0] ?? "Failed"]
					: lines.slice(0, 2);
				return rows(theme, options.expanded, (width) => {
					const output: string[] = [];
					if (name === "subagent" && details?.model) output.push(gutter + `${details.id} · ${details.model}`);
					for (const [index, line] of preview.entries()) {
						const body = theme.fg(context.isError ? "error" : shell ? "thinkingText" : "toolOutput", line);
						const parts = options.expanded ? wrapTextWithAnsi(body, Math.max(1, width - indent.length)) : [body];
						for (const [partIndex, part] of parts.entries()) output.push((index || partIndex ? indent : gutter) + part);
					}
					const hidden = lines.length - preview.length;
					if (hidden > 0) output.push(indent + theme.fg("muted", `… +${plural(hidden, "line")}`));
					if (shell && !options.isPartial && typeof timeout === "number" && timeout > 0) {
						const minutes = Math.floor(timeout / 60);
						const seconds = timeout % 60;
						output.push((output.length ? indent : gutter) + theme.fg("muted", `(timeout ${minutes ? `${minutes}m ` : ""}${seconds}s)`));
					}
					return output;
				}, call);
			},
		};
		const { renderCall, renderResult } = own ?? {};
		const innerOf = (box: Component | undefined) => (box as Box | undefined)?.children[0];
		return {
			renderShell: "self",
			renderCall: renderCall ? (args, theme, context) =>
				highlighted(renderCall(args, theme, { ...context, lastComponent: innerOf(context.lastComponent) }), theme, context) : compact.renderCall,
			renderResult: renderResult ? (result, options, theme, context) =>
				highlighted(renderResult(result, options, theme, { ...context, lastComponent: innerOf(context.lastComponent) }), theme, context) : compact.renderResult,
		};
	});
}
