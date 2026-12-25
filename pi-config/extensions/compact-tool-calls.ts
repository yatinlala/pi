// Dense shell and file tool rows, with a continuous highlight when expanded. Finished lookups in a row share a line that opens and closes.
import { stripVTControlCharacters } from "node:util";
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type { ExtensionAPI, ExtensionContext, ExtensionUIContext, Theme } from "@earendil-works/pi-coding-agent";
import { type Component, truncateToWidth, visibleWidth, wrapTextWithAnsi } from "@earendil-works/pi-tui";

const removedBg = { kind: "rgb", r: 74, g: 32, b: 35 } as const;
const addedBg = { kind: "rgb", r: 30, g: 58, b: 66 } as const;

function clean(text: string): string {
	return stripVTControlCharacters(text).replaceAll("\t", "    ").replace(/(?!\n)[\p{Cc}\p{Bidi_Control}]/gu, "");
}

function rows(theme: Theme, expanded: boolean, layout: (width: number) => string[], call?: Call, header?: () => string | undefined) {
	let cached: { width: number; version?: number; lines: string[] } | undefined;
	return {
		invalidate() { cached = undefined; },
		render(width: number) {
			const version = call?.run?.version;
			if (cached?.width === width && cached.version === version) return cached.lines;
			const lines: string[] = [];
			const top = header?.();
			if (top && width > 0) lines.push(truncateToWidth(top, width, "…"));
			const hidden = call && !call.run?.open && foldedCalls(call).length > 0;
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
 * Neighbouring calls that may share one line. `open` shows their cards below it, `allExpanded` is the last seen state
 * of the global expand key, and `version` changes with every state that affects the drawn lines.
 */
type Run = { calls: Call[]; open: boolean; allExpanded: boolean; version: number };
type Call = { name: string; done: boolean; expanded: boolean; run?: Run };

const foldable: Record<string, (count: number) => string> = {
	bash: (n) => `ran ${n} shell ${n === 1 ? "command" : "commands"}`,
	read: (n) => `read ${n} ${n === 1 ? "file" : "files"}`,
	grep: (n) => `searched ${n} ${n === 1 ? "time" : "times"}`,
	find: (n) => `found files ${n} ${n === 1 ? "time" : "times"}`,
	ls: (n) => `listed ${n} ${n === 1 ? "directory" : "directories"}`,
};
// Claude Code's calls have a prefix, because Pi only displays them.
const baseName = (toolName: string) => toolName.replace(/^claude_/, "");

/** The finished calls that share a line with `call`. Empty if it has its card to itself. */
function foldedCalls(call: Call): Call[] {
	const done = call.run?.calls.filter((other) => other.done) ?? [];
	return call.done && done.length > 1 ? done : [];
}

/** The shared line, if `call` is the one that draws it. */
function sharedLine(call: Call): string | undefined {
	const done = foldedCalls(call);
	if (done[0] !== call) return;
	const text = Object.entries(foldable).flatMap(([name, label]) => {
		const count = done.filter((other) => other.name === name).length;
		return count ? [label(count)] : [];
	}).join(", ");
	return text[0].toUpperCase() + text.slice(1);
}

/** Record the drawn state of `call`, and open or close its run where that state requires it. */
function updateCall(call: Call, done: boolean, expanded: boolean, ui: ExtensionUIContext | undefined) {
	const run = call.run;
	if (run && ui) {
		const allExpanded = ui.getToolsExpanded();
		if (run.allExpanded !== allExpanded) {
			run.allExpanded = run.open = allExpanded;
			run.version++;
		} else if (expanded && !call.expanded && !allExpanded) {
			// A card opened on its own must not disappear when a later call finishes.
			run.open = true;
			run.version++;
		}
		if (call.done !== done) run.version++;
	}
	call.done = done;
	call.expanded = expanded;
}

/** Find runs of calls. Text, visible thinking, another tool or another message ends a run. */
function trackRuns(pi: ExtensionAPI) {
	const calls = new Map<string, Call>();
	let run: Run | undefined;
	let ui: ExtensionUIContext | undefined;
	const get = (id: string, name: string) => {
		let call = calls.get(id);
		if (!call) calls.set(id, call = { name, done: false, expanded: false });
		return call;
	};
	// Streaming repeats a message with more content, so this must accept calls that it already knows.
	const add = (message: AgentMessage) => {
		if (message.role === "toolResult") return;
		if (message.role !== "assistant") { run = undefined; return; }
		for (const block of message.content) {
			if (block.type === "text" ? block.text.trim() : block.type === "thinking" && block.thinking.trim()) run = undefined;
			if (block.type !== "toolCall") continue;
			const name = baseName(block.name);
			if (!Object.hasOwn(foldable, name)) { run = undefined; continue; }
			const call = get(block.id, name);
			if (!call.run) {
				call.run = run ?? { calls: [], open: false, allExpanded: false, version: 0 };
				call.run.calls.push(call);
				call.run.version++;
			}
			run = call.run;
		}
	};
	const rescan = (_event: unknown, ctx: ExtensionContext) => {
		ui = ctx.ui;
		for (const call of calls.values()) call.run = undefined;
		run = undefined;
		for (const entry of ctx.sessionManager.getBranch()) if (entry.type === "message") add(entry.message);
	};
	pi.on("session_start", rescan);
	pi.on("session_tree", rescan);
	pi.on("message_start", (event) => add(event.message));
	pi.on("message_update", (event) => add(event.message));
	pi.on("message_end", (event) => add(event.message));
	return { getCall: get, getUi: () => ui };
}

function diffFromPatch(patch: string): string[] {
	const lines: string[] = [];
	let oldLine = 0;
	let newLine = 0;
	for (const line of patch.replace(/\n$/, "").split("\n")) {
		const hunk = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(line);
		if (hunk) {
			if (lines.length) lines.push(" …");
			oldLine = Number(hunk[1]);
			newLine = Number(hunk[2]);
		} else if (oldLine || newLine) {
			const sign = line[0];
			if (sign === "-") lines.push(`-${oldLine++} ${line.slice(1)}`);
			if (sign === "+") lines.push(`+${newLine++} ${line.slice(1)}`);
			if (sign === " ") {
				oldLine++;
				lines.push(` ${newLine++} ${line.slice(1)}`);
			}
		}
	}
	return lines;
}

const titles: Record<string, string> = {
	bash: "Bash", host_bash: "Host Bash", edit: "Edit", host_edit: "Edit", write: "Write",
	read: "Read", grep: "Grep", find: "Find", ls: "List", claude: "Claude",
};

export default function compactToolCalls(pi: ExtensionAPI) {
	const { getCall, getUi } = trackRuns(pi);
	pi.registerToolRenderer((toolName, next) => {
		const name = baseName(toolName);
		if (!Object.hasOwn(titles, name)) return next();
		const shell = name === "bash" || name === "host_bash";
		const edit = name === "edit" || name === "host_edit";
		const search = name === "grep" || name === "find";

		return {
			renderShell: "self",
			renderCall(args, theme, context) {
				const fields = args as Record<string, unknown> | undefined;
				// Any other Claude Code tool names itself in its arguments.
				const title = name === "claude" && typeof fields?.tool === "string" ? clean(fields.tool) : titles[name];
				const target = shell ? fields?.command : search ? fields?.pattern : name === "claude" ? fields?.title :
					fields?.path ?? fields?.file_path ?? (name === "ls" ? "." : undefined);
				const from = Number(fields?.offset ?? 1);
				const range = name === "read" && (fields?.offset || fields?.limit) ? `:${from}${fields?.limit ? `-${from + Number(fields.limit) - 1}` : ""}` : "";
				const detail = typeof target === "string" ? clean(target) + range : "…";
				if (edit && !context.expanded && !context.isPartial && !context.isError) return rows(theme, false, () => []);
				const dot = theme.fg(context.isError ? "error" : "accent", "●");
				const call = getCall(context.toolCallId, name);
				// Running and failed calls keep their cards.
				updateCall(call, !context.isPartial && !context.isError, context.expanded, getUi());
				const header = () => {
					const line = sharedLine(call);
					return line && `${theme.fg("accent", call.run?.open ? "▾" : "▸")} ${line}`;
				};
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
					const input = `${detail.replace(/\s+/gu, " ").trim()})`;
					const firstWidth = width - prefixWidth;
					if (firstWidth < 1 || visibleWidth(input) <= firstWidth) return [prefix + color(input)];
					const wrapped = wrapTextWithAnsi(input, firstWidth);
					const tail = truncateToWidth(wrapped.slice(1).join(" ").replace(/\)$/, ""), width - hanging.length - 1, "…");
					return [prefix + color(wrapped[0]), hanging + color(tail + ")")];
				}, call, header);
				const handleMouse: Component["handleMouse"] = (event) => {
					// Other rows belong to the card, which Pi expands itself.
					if (event.type !== "click" || event.button !== "left" || event.y !== 0 || !call.run || !sharedLine(call)) return;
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
				const details: { diff?: unknown; patch?: unknown } | undefined = result.details;
				const indent = " ".repeat(shell ? titles[name].length + 3 : 5);
				const gutter = theme.fg("muted", "  ⎿") + indent.slice(3);
				const timeout = (context.args as { timeout?: unknown } | undefined)?.timeout;
				if (edit && !context.isError && !options.isPartial) {
					const diff = typeof details?.diff === "string" && details.diff ? details.diff.split("\n") :
						typeof details?.patch === "string" ? diffFromPatch(details.patch) : [];
					const changes = diff.map((line) => /^([+ -])\s*(\d+) (.*)$/.exec(clean(line)));
					const added = changes.filter((line) => line?.[1] === "+").length;
					const removed = changes.filter((line) => line?.[1] === "-").length;
					const digits = changes.reduce((max, line) => Math.max(max, line?.[2].length ?? 0), 1);
					const counts = (added ? ` ${theme.fg("toolDiffAdded", `+${added}`)}` : "") +
						(removed ? ` ${theme.fg("toolDiffRemoved", `-${removed}`)}` : "");
					return rows(theme, options.expanded, (width) => {
						const lines = [gutter + `Updated ${theme.bold(path)}` + counts];
						const limit = options.expanded ? changes.length : 14;
						for (const change of changes.slice(0, limit)) {
							if (!change) {
								lines.push(indent + theme.fg("muted", "…"));
								continue;
							}
							const [, sign, number, code] = change;
							const color = sign === "+" ? "toolDiffAdded" : sign === "-" ? "toolDiffRemoved" : "toolDiffContext";
							const line = theme.fg(color, `${number.padStart(digits)} ${sign}`) + `  ${code}`;
							const bg = sign === "+" ? addedBg : sign === "-" ? removedBg : undefined;
							lines.push(indent + (bg ? theme.style(truncateToWidth(line, width - indent.length, "…", true), { bg }) : line));
						}
						if (changes.length > limit) lines.push(indent + theme.fg("muted", `… +${changes.length - limit} lines`));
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
					const count = `${written.length} ${written.length === 1 ? "line" : "lines"}`;
					return rows(theme, options.expanded, (width) => {
						const output = [gutter + `Wrote ${count} to ${theme.bold(path)}`];
						const hanging = indent + " ".repeat(digits + 2);
						for (const [index, line] of shown.entries()) {
							const lead = indent + theme.fg("muted", String(index + 1).padStart(digits)) + "  ";
							const body = theme.fg("toolOutput", line);
							const parts = options.expanded ? wrapTextWithAnsi(body, Math.max(1, width - hanging.length)) : [body];
							for (const [partIndex, part] of parts.entries()) output.push((partIndex ? hanging : lead) + part);
						}
						const hidden = written.length - shown.length;
						if (hidden > 0) output.push(indent + theme.fg("muted", `… +${hidden} ${hidden === 1 ? "line" : "lines"}`));
						return output;
					});
				}
				const lines = text ? text.split("\n") : [];
				const call = getCall(context.toolCallId, name);
				if (name === "read" && !options.expanded && !context.isError && !options.isPartial && lines.length)
					return rows(theme, false, () => [gutter + theme.fg("muted", `${lines.length} ${lines.length === 1 ? "line" : "lines"}`)], call);
				const preview = options.expanded ? lines : context.isError
					? [lines.findLast((line) => /^Command (exited with code|timed out|aborted)/.test(line)) ?? lines[0] ?? "Failed"]
					: lines.slice(0, 2);
				return rows(theme, options.expanded, (width) => {
					const output: string[] = [];
					for (const [index, line] of preview.entries()) {
						const body = theme.fg(context.isError ? "error" : shell ? "thinkingText" : "toolOutput", line);
						const parts = options.expanded ? wrapTextWithAnsi(body, Math.max(1, width - indent.length)) : [body];
						for (const [partIndex, part] of parts.entries()) output.push((index || partIndex ? indent : gutter) + part);
					}
					const hidden = lines.length - preview.length;
					if (hidden > 0) output.push(indent + theme.fg("muted", `… +${hidden} ${hidden === 1 ? "line" : "lines"}`));
					if (shell && !options.isPartial && typeof timeout === "number" && timeout > 0) {
						const minutes = Math.floor(timeout / 60);
						const seconds = timeout % 60;
						output.push((output.length ? indent : gutter) + theme.fg("muted", `(timeout ${minutes ? `${minutes}m ` : ""}${seconds}s)`));
					}
					return output;
				}, call);
			},
		};
	});
}
