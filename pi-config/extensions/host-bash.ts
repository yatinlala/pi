/**
 * Approval-gated host shell access for sandboxed Pi sessions.
 *
 * The tool is available to the agent, but every command runs only after the
 * user approves that exact invocation. Non-interactive sessions fail closed.
 */

import { closeSync, constants, fstatSync, ftruncateSync, openSync, readSync, realpathSync, writeSync, type BigIntStats } from "node:fs";
import path from "node:path";
import { createBashTool, createEditToolDefinition, generateUnifiedPatch, type EditToolInput, type ExtensionAPI, type ExtensionContext, type Theme } from "@earendil-works/pi-coding-agent";
import { matchesKey, ScrollView, Text, truncateToWidth, visibleWidth, wrapTextWithAnsi } from "@earendil-works/pi-tui";
import { Type } from "typebox";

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
		let row = "  ";
		let columns = 2;
		for (const { segment } of segmenter.segment(line)) {
			const size = visibleWidth(segment);
			if (columns + size > width && columns > 2) {
				rows.push(style(row));
				row = "↪ ";
				columns = 2;
			}
			row += segment;
			columns += size;
		}
		rows.push(style(row));
	}
	return rows;
}

async function reviewHostChange(pi: ExtensionAPI, ctx: ExtensionContext, review: {
	title: string; warning: string; target: string; preview: string; rowLabel: string; description?: string;
}, signal?: AbortSignal) {
	const { title, warning, target, preview, rowLabel, description } = review;
	const summary = escapeControls(description?.replace(/\s+/gu, " ").trim() ?? "");
	const intent = summary ? `Intent: ${summary}` : undefined;
	if (signal?.aborted) return false;
	// RPC clients still use the ordinary confirmation protocol; they cannot render custom TUI.
	if (ctx.mode === "rpc") {
		return ctx.ui.confirm(title, [warning, ...(intent ? [intent] : []), target, "", preview].join("\n"), { signal });
	}
	return ctx.ui.custom<boolean>((tui, theme, keys, done) => {
		let approve = false;
		let reviewable = false;
		let cachedWidth = 0;
		let rows: string[] = [];
		const content = {
			render(width: number) {
				if (width !== cachedWidth) {
					rows = commandRows(preview, width, theme);
					cachedWidth = width;
				}
				return rows;
			},
			invalidate() { cachedWidth = 0; reviewable = false; approve = false; },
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
				if (!reviewable) {
					approve = false;
					return [truncateToWidth("Resize to review; Esc denies", outerWidth)];
				}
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
	const hostCwd = process.cwd();
	const hostBash = createBashTool(hostCwd);

	pi.registerTool({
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
			if (!ctx.hasUI) {
				throw new Error("Host command denied: no interactive UI is available for approval");
			}

			const approved = await reviewHostChange(pi, ctx, {
				title: "Allow command on host?",
				warning: "Runs outside the sandbox with your host user permissions.",
				target: `Working directory: ${escapeControls(hostCwd).replaceAll("\n", "\\u{a}")}`,
				preview: escapeControls(ctx.mode === "rpc" ? params.command : params.command.replaceAll("\t", "    ")),
				rowLabel: "Command rows",
				description: params.description,
			}, signal);
			if (!approved || signal?.aborted) throw new Error("Host command denied by user");

			return hostBash.execute(id, { command: params.command, timeout: params.timeout }, signal, onUpdate);
		},
	});
	registerHostEdit(pi);
}

const guestConfig = "/pi-config";
const maxEditBytes = 256 * 1024;

function configRoot(): string {
	const dir = process.env.PI_CODING_AGENT_DIR;
	if (!dir) throw new Error("host_edit requires a configured Pi config mount");
	// Match Gondolin's mount: a stowed extensions directory can live in the dotfiles checkout.
	try {
		return path.dirname(realpathSync(path.join(dir, "extensions")));
	} catch {
		return realpathSync(dir);
	}
}

function resolveConfigFile(root: string, input: string): string {
	const file = input.startsWith(`${guestConfig}/`)
		? path.resolve(root, input.slice(guestConfig.length + 1))
		: path.resolve(root, input);
	const relative = path.relative(root, file);
	if (!relative || relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative) ||
		relative.split(path.sep).some((part) => part === ".git" || part === "node_modules" || part === "sessions") ||
		realpathSync(file) !== file) {
		throw new Error("host_edit requires a regular, non-symlink file inside the Pi config directory");
	}
	return file;
}

function sameVersion(a: BigIntStats, b: BigIntStats): boolean {
	return a.dev === b.dev && a.ino === b.ino && a.size === b.size && a.mtimeNs === b.mtimeNs && a.ctimeNs === b.ctimeNs;
}

function snapshot(fd: number) {
	const stat = fstatSync(fd, { bigint: true });
	if (!stat.isFile() || stat.nlink !== 1n || stat.size > BigInt(maxEditBytes)) {
		throw new Error("host_edit requires a regular, single-link text file no larger than 256 KiB");
	}
	const bytes = Buffer.alloc(Number(stat.size));
	let offset = 0;
	while (offset < bytes.length) {
		const count = readSync(fd, bytes, offset, bytes.length - offset, offset);
		if (count === 0) break;
		offset += count;
	}
	if (offset !== bytes.length || !sameVersion(stat, fstatSync(fd, { bigint: true }))) {
		throw new Error("Host file changed while being read; retry to review the current file");
	}
	return { stat, bytes };
}

function replaceExactly(original: string, edits: EditToolInput["edits"]): string {
	if (!edits.length) throw new Error("host_edit requires at least one replacement");
	const ranges = edits.map(({ oldText, newText }, i) => {
		const start = original.indexOf(oldText);
		if (!oldText || start < 0 || original.indexOf(oldText, start + 1) >= 0) {
			throw new Error(`Replacement ${i + 1}: oldText must match the original file exactly once`);
		}
		return { start, end: start + oldText.length, newText };
	}).sort((a, b) => a.start - b.start);
	let end = 0;
	let result = "";
	for (const range of ranges) {
		if (range.start < end) throw new Error("host_edit replacements must not overlap");
		result += original.slice(end, range.start) + range.newText;
		end = range.end;
	}
	return result + original.slice(end);
}

function registerHostEdit(pi: ExtensionAPI) {
	const flags = constants.O_NOFOLLOW | constants.O_NONBLOCK;
	pi.registerTool({
		name: "host_edit",
		label: "Host Edit (approval required)",
		description: "Edit one existing Pi config file on the host using exact text replacements. Shows a diff and requires explicit approval before writing. Accepts /pi-config paths, config-relative paths, or absolute paths inside the host config root.",
		promptSnippet: "Preview and explicitly approve an exact edit to an existing host Pi config file",
		promptGuidelines: [
			"Prefer host_edit for straightforward edits to existing files under /pi-config when sandboxed. Use ordinary edit for writable workspace files, and host_bash when shell operations are a better fit.",
			"Each oldText must match exactly once in the original file; replacements must not overlap.",
			"Provide a short description of what the edit will do for the approval dialog.",
		],
		parameters: Type.Object({ ...createEditToolDefinition(process.cwd()).parameters.properties, description: purposeField }),
		exposure: "model-only",
		executionMode: "sequential",
		async execute(_id, params, signal, _onUpdate, ctx) {
			if (!ctx.hasUI || signal?.aborted) throw new Error("Host edit denied: no active approval UI");
			const root = configRoot();
			const file = resolveConfigFile(root, params.path);
			const input = openSync(file, constants.O_RDONLY | flags);
			let before;
			try { before = snapshot(input); } finally { closeSync(input); }
			const original = before.bytes.toString("utf8");
			if (original.includes("\0") || !Buffer.from(original).equals(before.bytes)) throw new Error("host_edit requires UTF-8 text");
			const updated = replaceExactly(original, params.edits);
			const next = Buffer.from(updated);
			if (updated.includes("\0") || next.toString("utf8") !== updated || next.length > maxEditBytes) {
				throw new Error("host_edit output must be UTF-8 text no larger than 256 KiB");
			}
			if (updated === original) throw new Error("host_edit would not change the file");
			const target = escapeControls(file.replaceAll("\\", "\\\\")).replaceAll("\n", "\\u{a}");
			const patch = generateUnifiedPatch(target, original, updated);
			const approved = await reviewHostChange(pi, ctx, {
				title: "Allow edit on host?",
				warning: "Writes to the host Pi config outside the sandbox.",
				target: `File: ${target}`,
				preview: displayPatch(patch),
				rowLabel: "Diff rows",
				description: params.description,
			}, signal);
			if (approved !== true || signal?.aborted) throw new Error("Host edit denied by user");
			if (configRoot() !== root || resolveConfigFile(root, params.path) !== file) throw new Error("Host edit target changed; review again");
			const output = openSync(file, constants.O_RDWR | flags);
			try {
				const current = snapshot(output);
				if (!sameVersion(before.stat, current.stat) || !before.bytes.equals(current.bytes)) {
					throw new Error("Host file changed after preview; review the edit again");
				}
				let offset = 0;
				while (offset < next.length) {
					const count = writeSync(output, next, offset, next.length - offset, offset);
					if (!count) throw new Error("Incomplete host file write");
					offset += count;
				}
				ftruncateSync(output, next.length);
			} finally { closeSync(output); }
			return { content: [{ type: "text", text: `Edited ${target}` }], details: { patch } };
		},
		renderCall(args, theme) {
			return new Text(`${theme.fg("toolTitle", theme.bold("host_edit"))} ${escapeControls(typeof args?.path === "string" ? args.path : "").replaceAll("\n", "\\u{a}")}`, 0, 0);
		},
		renderResult(result, _options, theme, context) {
			const patch = (result.details as { patch?: string } | undefined)?.patch;
			if (context.isError || !patch) return new Text(result.content.map((part) => part.type === "text" ? escapeControls(part.text) : "").join("\n"), 0, 0);
			const preview = displayPatch(patch).replace(/\n$/, "");
			return {
				invalidate() {},
				render(width: number) { return commandRows(preview, Math.max(4, width), theme).map((line) => truncateToWidth(line, width)); },
			};
		},
	});
}
