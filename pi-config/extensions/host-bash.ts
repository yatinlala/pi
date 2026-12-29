/**
 * Approval-gated host shell access for sandboxed Pi sessions.
 *
 * The tool is available to the agent, but every command runs only after the
 * user approves that exact invocation. Non-interactive sessions fail closed.
 * gondolin/index.ts passes another gate for /vm auto and /vm off.
 */

import { constants, existsSync, lstatSync, realpathSync } from "node:fs";
import { access, mkdir, readFile, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { AgentTool } from "@earendil-works/pi-agent-core";
import { type AgentToolResult, createBashTool, createEditToolDefinition, createWriteToolDefinition, defineTool, type EditOperations, type ExtensionAPI, type ExtensionContext, generateDiffString, generateUnifiedPatch, type Theme, type ToolDefinition } from "@earendil-works/pi-coding-agent";
import { matchesKey, ScrollView, truncateToWidth, visibleWidth, wrapTextWithAnsi } from "@earendil-works/pi-tui";
import { type TSchema, Type } from "typebox";
import { diffRows } from "./compact-tool-calls.ts";
import { GUEST_CONFIG, piConfigDir } from "./gondolin/paths.ts";

/**
 * What is about to run. `input` is the exact command or request, `file` the real path that it changes or reads.
 * It never has text that only the file contains: the reviewer gets it before the user decides.
 */
export type HostAction = { tool: "bash"; input: string } | { tool: "edit" | "write" | ReadTool; input: string; file: string };
type ReadTool = "read" | "grep" | "find" | "ls";
/** Who allowed an action, or false if it must not run. */
export type Approval = "user" | "reviewer" | "unreviewed" | false;
type AskOptions = {
	/** Why the reviewer of /vm auto did not allow the action. */
	concern?: string;
	/** Adds a choice that approves the action and calls this to switch to /vm auto. */
	auto?: () => void;
};
/** Decides whether an action runs. `ask` opens the approval dialog. */
export type Gate = (action: HostAction, ask: (options?: AskOptions) => Promise<boolean>, ctx: ExtensionContext, signal?: AbortSignal) => Promise<Approval>;
const askUser: Gate = async (_action, ask) => (await ask()) && "user";

/** Ends each result, so that the agent does not have to guess who allowed the action. */
const approvalNote = (approval: Approval) =>
	approval === "user" ? "[Approved by user]" : approval === "reviewer" ? "[Allowed by reviewer]" : undefined;

function withNote<T>(result: AgentToolResult<T>, approval: Approval): AgentToolResult<T> {
	const text = approvalNote(approval);
	return text ? { ...result, content: [...result.content, { type: "text", text }] } : result;
}

const segmenter = new Intl.Segmenter();
const purposeField = Type.Optional(Type.String({
	description: "Brief, one-line statement of what this action is intended to do, shown before approval",
	maxLength: 120,
}));

function escapeControls(text: string): string {
	// Render terminal controls and invisible characters (zero-width, bidi overrides) visibly; never send them to the terminal.
	return text.replace(/[\p{Cc}\p{Default_Ignorable_Code_Point}\u2028\u2029]/gu, (ch) =>
		ch === "\n" ? ch : `\\u{${ch.codePointAt(0)!.toString(16)}}`,
	);
}

function displayPatch(patch: string): string {
	// Expand tabs for readability, but keep other controls and literal escapes distinguishable.
	return escapeControls(patch.replaceAll("\\", "\\\\").replaceAll("\t", "    "))
		.replaceAll("\n\\\\ No newline at end of file", "\n\\ No newline at end of file");
}

/** Break a line at the width without dropping spaces, as `wrapTextWithAnsi` does. */
function wrap(line: string, width: number): string[] {
	const parts = [""];
	let columns = 0;
	for (const { segment } of segmenter.segment(line)) {
		const size = visibleWidth(segment);
		if (columns + size > width && columns > 0) {
			parts.push("");
			columns = 0;
		}
		parts[parts.length - 1] += segment;
		columns += size;
	}
	return parts;
}

function commandRows(command: string, width: number, theme: Theme): string[] {
	const rows: string[] = [];
	const lines = command.split("\n");
	let oldLeft = 0;
	let newLeft = 0;
	let inPatch = false;
	for (const [i, line] of lines.entries()) {
		let style = (text: string) => text;
		const hunk = /^@@ -\d+(?:,(\d+))? \+\d+(?:,(\d+))? @@/.exec(line);
		if (inPatch && hunk) {
			oldLeft = Number(hunk[1] ?? 1);
			newLeft = Number(hunk[2] ?? 1);
			style = (text) => theme.fg("mdLink", text);
		} else if ((oldLeft > 0 || newLeft > 0) && /^[ +\-]/.test(line)) {
			if (!line.startsWith("+")) oldLeft--;
			if (!line.startsWith("-")) newLeft--;
			if (line.startsWith("+")) style = (text) => theme.fg("toolDiffAdded", text);
			if (line.startsWith("-")) style = (text) => theme.fg("toolDiffRemoved", text);
		} else if (/^diff --git /.test(line) ||
			(line.startsWith("--- ") && lines[i + 1]?.startsWith("+++ "))) {
			inPatch = true;
			oldLeft = newLeft = 0;
			style = (text) => theme.bold(text);
		} else if (inPatch && ((line.startsWith("+++ ") && lines[i - 1]?.startsWith("--- ")) ||
			/^index [0-9a-f]+\.\.[0-9a-f]+(?: \d+)?$/.test(line))) {
			style = (text) => theme.bold(text);
		} else if (line !== "\\ No newline at end of file") {
			oldLeft = newLeft = 0;
		}
		rows.push(...wrap(line, width - 2).map((part, index) => style((index ? "↪ " : "  ") + part)));
	}
	return rows;
}

type Review = AskOptions & {
	title: string; target: string; preview: string; rowLabel: string; description?: string;
	/** Shown in the TUI in place of `preview`, which goes to remote clients. */
	diff?: string;
};

let lastReview: Promise<unknown> = Promise.resolve();
/** Shows one dialog at a time: parallel calls would stack them, and the phone shows only one. */
function reviewHostChange(pi: ExtensionAPI, ctx: ExtensionContext, review: Review, signal?: AbortSignal): Promise<boolean> {
	if (!ctx.hasUI) throw new Error("Host action denied: no interactive UI is available for approval");
	const answer = lastReview.then(() => showReview(pi, ctx, review, signal));
	lastReview = answer.catch(() => {});
	return answer;
}

async function showReview(pi: ExtensionAPI, ctx: ExtensionContext, review: Review, signal?: AbortSignal): Promise<boolean> {
	const { title, target, preview, rowLabel, diff, auto } = review;
	const oneLine = (text = "") => escapeControls(text.replace(/\s+/gu, " ").trim());
	const intent = oneLine(review.description);
	const concern = review.concern && `Reviewer: ${oneLine(review.concern)}`;
	const summary = [...(intent ? [intent] : []), ...(concern ? [concern] : []), target, "", preview].join("\n");
	if (signal?.aborted) return false;
	// RPC clients still use the ordinary confirmation protocol; they cannot render custom TUI.
	if (ctx.mode === "rpc") {
		return ctx.ui.confirm(title, summary, { signal });
	}
	return ctx.ui.custom<boolean>((tui, theme, keys, done) => {
		// Enter approves by default, but only while the change is on screen (`reviewable`).
		const labels = [" Deny ", " Approve ", ...(auto ? [" Approve and switch to /vm auto "] : [])];
		let selected = 1;
		let reviewable = false;
		let cachedWidth = 0;
		let rows: string[] = [];
		const content = {
			render(width: number) {
				if (width !== cachedWidth) {
					rows = diff === undefined ? commandRows(preview, width, theme) : diffRows(diff.split("\n"), width, theme, wrap);
					cachedWidth = width;
				}
				return rows;
			},
			invalidate() { cachedWidth = 0; reviewable = false; },
		};
		const view = new ScrollView(content);
		const id = crypto.randomUUID();
		let active = true;
		const finish = (allow: boolean) => {
			if (!active) return;
			active = false;
			pi.events.emit('slop:review-end', id);
			done(allow === true && !signal?.aborted);
		};
		pi.events.emit('slop:review', { id, text: `${title}\n${summary}`, decide: finish });
		const cancel = () => finish(false);
		signal?.addEventListener("abort", cancel, { once: true });
		return {
			render(outerWidth: number): string[] {
				const width = Math.max(1, outerWidth - 4);
				const header = [theme.fg("warning", title), ...(intent ? [theme.bold(intent)] : []), ...(concern ? [theme.fg("warning", concern)] : []), target]
					.flatMap((line) => wrapTextWithAnsi(line, width));
				const height = Math.min(34, tui.terminal.rows - 4) - header.length - 6;
				reviewable = width >= 24 && height >= 1;
				if (!reviewable) return [truncateToWidth("Resize to review; Esc denies", outerWidth)];
				const all = view.render(width);
				view.updateLayout(all.length, Math.min(height, all.length), () => tui.requestRender());
				const start = view.scrollTop;
				const end = start + view.viewportHeight;
				const status = truncateToWidth(`${rowLabel} ${start + 1}–${end} of ${all.length}`, width);
				const choices = labels.map((label, index) => index === selected ? theme.inverse(label) : theme.fg("muted", label)).join("  ");
				const edge = (text: string) => theme.fg("warning", text);
				const rule = "─".repeat(width + 2);
				const panel = (text: string) => theme.bg("toolPendingBg", text);
				const frame = (left: string, right: string) => panel(edge(left + rule + right));
				const divider = panel(`${edge("├")}${theme.fg("borderMuted", rule)}${edge("┤")}`);
				const row = (text: string) => panel(`${edge("│")} ${truncateToWidth(text, width, "…", true)} ${edge("│")}`);
				return [frame("╭", "╮"), ...header.map((line) => row(line)), row(theme.fg("dim", status)),
					divider, ...all.slice(start, end).map((line) => row(line)), divider,
					row(choices), frame("╰", "╯")];
			},
			handleInput(data: string) {
				if (keys.matches(data, "tui.select.cancel")) cancel();
				else if (keys.matches(data, "tui.select.confirm")) {
					if (reviewable && selected === 2) auto?.();
					finish(reviewable && selected > 0);
				}
				else if (reviewable && (matchesKey(data, "h") || matchesKey(data, "left"))) {
					selected = Math.max(0, selected - 1);
					tui.requestRender();
				} else if (reviewable && (matchesKey(data, "l") || matchesKey(data, "right"))) {
					selected = Math.min(labels.length - 1, selected + 1);
					tui.requestRender();
				} else if (matchesKey(data, "k") || matchesKey(data, "up")) view.scrollBy(-1);
				else if (matchesKey(data, "j") || matchesKey(data, "down")) view.scrollBy(1);
				else if (matchesKey(data, "u") || matchesKey(data, "ctrl+u")) view.scrollBy(-Math.max(1, Math.floor(view.viewportHeight / 2)));
				else if (matchesKey(data, "d") || matchesKey(data, "ctrl+d")) view.scrollBy(Math.max(1, Math.floor(view.viewportHeight / 2)));
				else if (matchesKey(data, "pageUp")) view.scrollBy(-Math.max(1, view.viewportHeight - 1));
				else if (matchesKey(data, "pageDown")) view.scrollBy(Math.max(1, view.viewportHeight - 1));
				else if (matchesKey(data, "home")) view.scrollToStart();
				else if (matchesKey(data, "end")) view.scrollToEnd();
			},
			invalidate: content.invalidate,
			dispose() { active = false; pi.events.emit('slop:review-end', id); signal?.removeEventListener("abort", cancel); },
		};
	}, { overlay: true, overlayOptions: { width: 144, margin: 2 }, blocked: { kind: "permission", message: title } });
}

export default function (pi: ExtensionAPI) {
	for (const tool of hostTools(pi)) pi.registerTool(tool);
}

/** The tools that run on the host after approval. Claude and Antigravity get the same ones through gondolin/host-mcp.ts. */
export const hostTools = (pi: ExtensionAPI, gate = askUser) => [createHostBash(pi, gate), createHostEdit(pi, gate)] as ToolDefinition[];

function createHostBash(pi: ExtensionAPI, gate: Gate) {
	const hostCwd = process.cwd();
	const hostBash = createBashTool(hostCwd);
	return defineTool({
		...hostBash,
		name: "host_bash",
		label: "Host Bash (approval required)",
		description:
			"Run a shell command directly on the host, outside any sandbox or VM. Each call requires explicit user approval. Use only when the task needs host resources unavailable in the sandbox.",
		parameters: Type.Object({ ...hostBash.parameters.properties, description: purposeField }),
		promptSnippet: "Run an explicitly approved shell command outside the sandbox on the host",
		promptGuidelines: [
			"Use host_bash only when the task requires a host resource unavailable inside the sandbox; prefer sandboxed tools otherwise.",
			"Before calling host_bash, use the narrowest command needed and expect the user to approve or deny that exact command.",
			"Provide a short description of what the command will do for the approval dialog.",
		],
		async execute(id, params, signal, onUpdate, ctx) {
			const approved = await gate({ tool: "bash", input: params.command }, (options) => reviewHostChange(pi, ctx, {
				title: "Allow command on host?",
				target: `Working directory: ${escapeControls(hostCwd).replaceAll("\n", "\\u{a}")}`,
				preview: escapeControls(params.command.replaceAll("\\", "\\\\")),
				rowLabel: "Command rows",
				description: params.description,
				...options,
			}, signal), ctx, signal);
			if (!approved || signal?.aborted) throw new Error("Host command denied by user");

			try {
				return withNote(await hostBash.execute(id, { command: params.command, timeout: params.timeout }, signal, onUpdate), approved);
			} catch (error) {
				// A timeout or an interrupt. A nonzero exit is a result.
				const note = approvalNote(approved);
				if (note && error instanceof Error) error.message += `\n\n${note}`;
				throw error;
			}
		},
	});
}

/** `/pi-config` is where the guest has the Pi config directory. */
const hostPath = (input: string) => input.startsWith(`${GUEST_CONFIG}/`) ? path.join(piConfigDir(), input.slice(GUEST_CONFIG.length)) : input;

/** The real path that a write to `target` creates or changes. */
function realTarget(target: string): string {
	if (existsSync(target)) return realpathSync(target);
	if (lstatSync(target, { throwIfNoEntry: false })) throw new Error(`${target} is a broken link`);
	return path.join(realTarget(path.dirname(target)), path.basename(target));
}

/** Passes the change of `target` from `original` to `content` through the gate, then writes it. */
async function changeFile(pi: ExtensionAPI, gate: Gate, ctx: ExtensionContext, change: {
	action: Extract<HostAction, { file: string }>; target: string; original: Buffer | undefined; content: string; description?: string;
}, signal?: AbortSignal): Promise<Approval> {
	const { action, target, original, content, description } = change;
	const { tool, file } = action;
	const before = original?.toString() ?? "";
	const shown = escapeControls(file.replaceAll("\\", "\\\\")).replaceAll("\n", "\\u{a}");
	const approved = await gate(action, (options) => reviewHostChange(pi, ctx, {
		title: `Allow ${tool} on host?`,
		target: `File: ${shown}`,
		preview: displayPatch(generateUnifiedPatch(shown, before, content)),
		diff: displayPatch(generateDiffString(before, content).diff),
		rowLabel: "Diff rows",
		description,
		...options,
	}, signal), ctx, signal);
	if (!approved || signal?.aborted) throw new Error("Host edit denied by user");
	const current = existsSync(file) ? await readFile(file) : undefined;
	if (realTarget(target) !== file || !(original && current ? original.equals(current) : original === current)) {
		throw new Error("Host file changed after preview; review the edit again");
	}
	await mkdir(path.dirname(file), { recursive: true });
	signal?.throwIfAborted();
	await writeFile(file, content, { flag: constants.O_WRONLY | constants.O_CREAT | constants.O_TRUNC | constants.O_NOFOLLOW });
	return approved;
}

/** `tool`, one of Pi's read tools, behind the gate. Only /vm auto uses it. */
export function createHostRead<T extends TSchema, D>(pi: ExtensionAPI, gate: Gate, tool: AgentTool<T, D>): ToolDefinition {
	const name = tool.name as ReadTool;
	return {
		...tool,
		async execute(id, params, signal, onUpdate, ctx) {
			const { path: input = "." } = params as { path?: string };
			// The same spellings that Pi's tools accept.
			const target = input === "~" || input.startsWith("~/") ? path.join(homedir(), input.slice(1))
				: input.startsWith("file://") ? fileURLToPath(input) : path.resolve(input);
			const file = realTarget(target);
			const request = { ...(params as object), path: file };
			const approved = await gate({ tool: name, input: JSON.stringify(request), file }, (options) => reviewHostChange(pi, ctx, {
				title: `Allow ${name} on host?`,
				target: `Path: ${escapeControls(file.replaceAll("\\", "\\\\")).replaceAll("\n", "\\u{a}")}`,
				preview: escapeControls(JSON.stringify(params, null, 2)),
				rowLabel: "Request rows",
				...options,
			}, signal), ctx, signal);
			if (!approved || signal?.aborted) throw new Error(`Host ${name} denied by user`);
			return withNote(await tool.execute(id, request as Parameters<typeof tool.execute>[1], signal, onUpdate), approved);
		},
	} as ToolDefinition;
}

/** Pi's write tool on the host, behind the gate. Only /vm auto uses it. */
export function createHostWrite(pi: ExtensionAPI, gate: Gate) {
	const cwd = process.cwd();
	const write = createWriteToolDefinition(cwd);
	return defineTool({
		...write,
		async execute(id, params, signal, onUpdate, ctx) {
			let approval: Approval = false;
			const operations = {
				// changeFile creates the directory after approval.
				mkdir: async () => {},
				async writeFile(target: string, content: string) {
					const file = realTarget(target);
					const original = existsSync(file) ? await readFile(file) : undefined;
					approval = await changeFile(pi, gate, ctx, {
						action: { tool: "write", input: JSON.stringify({ file, content, replacesExistingFile: original !== undefined }), file },
						target, original, content,
					}, signal);
				},
			};
			return withNote(await createWriteToolDefinition(cwd, { operations }).execute(id, params, signal, onUpdate, ctx), approval);
		},
	});
}

/** Pi's edit tool on the host. Its write step first shows the diff and waits for approval. */
function createHostEdit(pi: ExtensionAPI, gate: Gate) {
	const cwd = process.cwd();
	const edit = createEditToolDefinition(cwd);
	return defineTool({
		...edit,
		name: "host_edit",
		label: "Host Edit (approval required)",
		description: "Edit one existing file on the host, outside any sandbox or VM, using exact text replacements. Shows a diff and requires explicit approval before writing. Accepts host paths and /pi-config paths.",
		promptSnippet: "Preview and explicitly approve an exact edit to an existing host file",
		promptGuidelines: [
			"Prefer host_edit over host_bash for edits to existing host files, including files under /pi-config when sandboxed. Use ordinary edit for writable workspace files.",
			"Provide a short description of what the edit will do for the approval dialog.",
		],
		parameters: Type.Object({ ...edit.parameters.properties, description: purposeField }),
		exposure: "model-only",
		executionMode: "sequential",
		async execute(id, params, signal, onUpdate, ctx) {
			// Pi follows links. The dialog must show the file that changes.
			let file = "";
			let original = Buffer.alloc(0);
			let approval: Approval = false;
			const operations: EditOperations = {
				access: (target) => access(target, constants.R_OK | constants.W_OK),
				async readFile(target) {
					file = realpathSync(target);
					return (original = await readFile(file));
				},
				async writeFile(target, content) {
					if (!Buffer.from(original.toString()).equals(original)) throw new Error("host_edit requires UTF-8 text");
					approval = await changeFile(pi, gate, ctx, {
						action: { tool: "edit", input: JSON.stringify({ file, edits: params.edits }), file },
						target, original, content, description: params.description,
					}, signal);
				},
			};
			return withNote(await createEditToolDefinition(cwd, { operations }).execute(id, { path: hostPath(params.path), edits: params.edits }, signal, onUpdate, ctx), approval);
		},
	});
}
