/**
 * Approval-gated host shell access for sandboxed Pi sessions.
 *
 * The tool is available to the agent, but every command runs only after the
 * user approves that exact invocation. Non-interactive sessions fail closed.
 */

import { constants, realpathSync } from "node:fs";
import { access, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { createBashTool, createEditToolDefinition, defineTool, type EditOperations, type ExtensionAPI, type ExtensionContext, generateDiffString, generateUnifiedPatch, type Theme, type ToolDefinition } from "@earendil-works/pi-coding-agent";
import { matchesKey, ScrollView, truncateToWidth, visibleWidth, wrapTextWithAnsi } from "@earendil-works/pi-tui";
import { Type } from "typebox";
import { diffRows } from "./compact-tool-calls.ts";
import { GUEST_CONFIG, piConfigDir } from "./gondolin/paths.ts";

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

async function reviewHostChange(pi: ExtensionAPI, ctx: ExtensionContext, review: {
	title: string; warning: string; target: string; preview: string; rowLabel: string; description?: string;
	/** Shown in the TUI in place of `preview`, which goes to remote clients. */
	diff?: string;
}, signal?: AbortSignal) {
	const { title, warning, target, preview, rowLabel, description, diff } = review;
	const summary = escapeControls(description?.replace(/\s+/gu, " ").trim() ?? "");
	const intent = summary ? `Intent: ${summary}` : undefined;
	if (signal?.aborted) return false;
	// RPC clients still use the ordinary confirmation protocol; they cannot render custom TUI.
	if (ctx.mode === "rpc") {
		return ctx.ui.confirm(title, [warning, ...(intent ? [intent] : []), target, "", preview].join("\n"), { signal });
	}
	return ctx.ui.custom<boolean>((tui, theme, keys, done) => {
		// Enter approves by default, but only while the change is on screen (`reviewable`).
		let approve = true;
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
		pi.events.emit('slop:review', { id, text: [title, warning, intent, target, '', preview].filter(x => x !== undefined).join('\n'), decide: finish });
		const cancel = () => finish(false);
		signal?.addEventListener("abort", cancel, { once: true });
		return {
			render(outerWidth: number): string[] {
				const width = Math.max(1, outerWidth - 4);
				const header = [theme.fg("warning", title), warning, ...(intent ? [intent] : []), target]
					.flatMap((line) => wrapTextWithAnsi(line, width));
				const height = Math.min(34, tui.terminal.rows - 4) - header.length - 6;
				reviewable = width >= 24 && height >= 1;
				if (!reviewable) return [truncateToWidth("Resize to review; Esc denies", outerWidth)];
				const all = view.render(width);
				view.updateLayout(all.length, Math.min(height, all.length), () => tui.requestRender());
				const start = view.scrollTop;
				const end = start + view.viewportHeight;
				const status = truncateToWidth(`${rowLabel} ${start + 1}–${end} of ${all.length}`, width);
				const action = (label: string, selected: boolean) => selected ? theme.inverse(label) : theme.fg("muted", label);
				const choices = `${action(" Deny ", !approve)}  ${action(" Approve ", approve)}`;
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
				else if (keys.matches(data, "tui.select.confirm")) finish(reviewable && approve);
				else if (reviewable && (matchesKey(data, "h") || matchesKey(data, "left"))) {
					approve = false;
					tui.requestRender();
				} else if (reviewable && (matchesKey(data, "l") || matchesKey(data, "right"))) {
					approve = true;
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

/** The tools that run on the host after approval. Claude gets the same ones through gondolin/host-mcp.ts, without approval after /vm off. */
export const hostTools = (pi: ExtensionAPI, needsApproval = () => true) => [createHostBash(pi, needsApproval), createHostEdit(pi, needsApproval)] as ToolDefinition[];

function createHostBash(pi: ExtensionAPI, needsApproval: () => boolean) {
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
			if (needsApproval() && !ctx.hasUI) {
				throw new Error("Host command denied: no interactive UI is available for approval");
			}

			const approved = !needsApproval() || await reviewHostChange(pi, ctx, {
				title: "Allow command on host?",
				warning: "Runs outside the sandbox with your host user permissions.",
				target: `Working directory: ${escapeControls(hostCwd).replaceAll("\n", "\\u{a}")}`,
				preview: escapeControls(params.command.replaceAll("\\", "\\\\")),
				rowLabel: "Command rows",
				description: params.description,
			}, signal);
			if (!approved || signal?.aborted) throw new Error("Host command denied by user");

			return hostBash.execute(id, { command: params.command, timeout: params.timeout }, signal, onUpdate);
		},
	});
}

/** The real host path of `input`. `/pi-config` is where the guest has the Pi config directory. */
function hostFile(input: string): string {
	return realpathSync(input.startsWith(`${GUEST_CONFIG}/`) ? path.join(piConfigDir(), input.slice(GUEST_CONFIG.length)) : path.resolve(input));
}

/** Pi's edit tool on the host. Its write step first shows the diff and waits for approval. */
function createHostEdit(pi: ExtensionAPI, needsApproval: () => boolean) {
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
			if (needsApproval() && !ctx.hasUI) throw new Error("Host edit denied: no interactive UI is available for approval");
			// Pi follows links. The dialog must show the file that changes.
			const file = hostFile(params.path);
			let original = Buffer.alloc(0);
			const operations: EditOperations = {
				access: (target) => access(target, constants.R_OK | constants.W_OK),
				readFile: async (target) => (original = await readFile(target)),
				async writeFile(target, content) {
					const before = original.toString();
					if (!Buffer.from(before).equals(original)) throw new Error("host_edit requires UTF-8 text");
					const shown = escapeControls(target.replaceAll("\\", "\\\\")).replaceAll("\n", "\\u{a}");
					const approved = !needsApproval() || await reviewHostChange(pi, ctx, {
						title: "Allow edit on host?",
						warning: "Writes to the host outside the sandbox.",
						target: `File: ${shown}`,
						preview: displayPatch(generateUnifiedPatch(shown, before, content)),
						diff: displayPatch(generateDiffString(before, content).diff),
						rowLabel: "Diff rows",
						description: params.description,
					}, signal);
					if (!approved || signal?.aborted) throw new Error("Host edit denied by user");
					if (realpathSync(target) !== target || !original.equals(await readFile(target))) {
						throw new Error("Host file changed after preview; review the edit again");
					}
					await writeFile(target, content, { flag: constants.O_WRONLY | constants.O_TRUNC | constants.O_NOFOLLOW });
				},
			};
			return createEditToolDefinition(cwd, { operations }).execute(id, { path: file, edits: params.edits }, signal, onUpdate, ctx);
		},
	});
}
