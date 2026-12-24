// Dense shell and file tool rows, with a continuous highlight when expanded.
import { stripVTControlCharacters } from "node:util";
import type { ExtensionAPI, Theme } from "@earendil-works/pi-coding-agent";
import { truncateToWidth, visibleWidth, wrapTextWithAnsi } from "@earendil-works/pi-tui";

const removedBg = { kind: "rgb", r: 74, g: 32, b: 35 } as const;
const addedBg = { kind: "rgb", r: 30, g: 58, b: 66 } as const;

function clean(text: string): string {
	return stripVTControlCharacters(text).replaceAll("\t", "    ").replace(/(?!\n)[\p{Cc}\p{Bidi_Control}]/gu, "");
}

function rows(theme: Theme, expanded: boolean, layout: (width: number) => string[]) {
	let cached: { width: number; lines: string[] } | undefined;
	return {
		invalidate() { cached = undefined; },
		render(width: number) {
			if (cached?.width === width) return cached.lines;
			const lines = width < 1 ? [] : layout(width).map((line) => {
				const fitted = truncateToWidth(line, width, "…", expanded);
				return expanded ? theme.bg("selectedBg", fitted) : fitted;
			});
			cached = { width, lines };
			return lines;
		},
	};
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

export default function compactToolCalls(pi: ExtensionAPI) {
	pi.registerToolRenderer((name, next) => {
		const shell = name === "bash" || name === "host_bash";
		const edit = name === "edit" || name === "host_edit";
		if (!shell && !edit && name !== "write") return next();
		const title = shell ? name === "bash" ? "Bash" : "Host Bash" : edit ? "Edit" : "Write";

		return {
			renderShell: "self",
			renderCall(args, theme, context) {
				const fields = args as { command?: unknown; path?: unknown; file_path?: unknown } | undefined;
				const target = shell ? fields?.command : fields?.path ?? fields?.file_path;
				const detail = typeof target === "string" ? clean(target) : "…";
				if (edit && !context.expanded && !context.isPartial && !context.isError) return rows(theme, false, () => []);
				const dot = theme.fg(context.isError ? "error" : "accent", "●");
				return rows(theme, context.expanded, (width) => {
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
				});
			},
			renderResult(result, options, theme, context) {
				const args = context.args as { path?: unknown; file_path?: unknown } | undefined;
				const rawPath = args?.path ?? args?.file_path;
				const path = typeof rawPath === "string" ? clean(rawPath).replaceAll("\n", " ") : "file";
				const text = clean(result.content.flatMap((part) => part.type === "text" ? [part.text] : []).join("\n")).replace(/\n+$/, "");
				const details: { diff?: unknown; patch?: unknown } | undefined = result.details;
				const indent = " ".repeat(shell ? title.length + 3 : 5);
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
				});
			},
		};
	});
}
