// Compact shell and file tool transcript rows; Ctrl+O keeps the original renderers.
import { stripVTControlCharacters } from "node:util";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Container, Text, truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";

class SummaryLine {
	suffix = "";
	readonly label: string;
	readonly padding: number;

	constructor(label: string, padding = 0) {
		this.label = label;
		this.padding = padding;
	}

	invalidate() {}

	render(width: number): string[] {
		const padding = Math.min(this.padding, Math.max(0, Math.floor((width - 1) / 2)));
		const available = width - 2 * padding;
		const suffixWidth = visibleWidth(this.suffix);
		// The truncator inserts full ANSI resets. They would cancel the tool box's background.
		const limit = Math.min(68, suffixWidth < available ? available - suffixWidth : available);
		const label = truncateToWidth(this.label, limit, "…").replaceAll("\x1b[0m", "");
		return [" ".repeat(padding) + label + (suffixWidth < available ? this.suffix : "")];
	}
}

function oneLine(text: string): string {
	return stripVTControlCharacters(text).replace(/\s+/gu, " ").replace(/\p{Cc}/gu, "").trim();
}

export default function compactToolCalls(pi: ExtensionAPI) {
	pi.registerToolRenderer((name, next) => {
		const isEdit = name === "edit" || name === "host_edit";
		const isFileTool = isEdit || name === "write";
		if (!isFileTool && name !== "bash" && name !== "host_bash") return next();
		const base = next();

		return {
			renderShell: base?.renderShell,
			renderCall(args, theme, context) {
				// Streamed tool arguments are not schema-validated yet.
				const fields = args as { command?: unknown; path?: unknown; file_path?: unknown; description?: unknown } | undefined;
				const target = isFileTool ? fields?.path ?? fields?.file_path : fields?.command;
				if (context.expanded) {
					if (!base?.renderCall) {
						return new Text(`${name} ${typeof target === "string" ? target : ""}`, 0, 0);
					}
					return base.renderCall(args, theme, {
						...context,
						// A settled edit's diff comes from its result, not a preview against the changed file.
						argsComplete: context.argsComplete && (name !== "edit" || context.isPartial),
						lastComponent: context.lastComponent instanceof SummaryLine ? undefined : context.lastComponent,
					});
				}

				const raw = name === "host_bash" && typeof fields?.description === "string" && fields.description.trim()
					? fields.description
					: target;
				const detail = typeof raw === "string" ? oneLine(raw) : "";
				const title = name === "bash" ? "$" : name;
				const padding = base?.renderShell === "self" ? context.outputPad : 0;
				const row = new SummaryLine(`${theme.fg("toolTitle", theme.bold(title))} ${detail || "…"}`, padding);
				context.state.compactSummary = row;
				return row;
			},
			renderResult(result, options, theme, context) {
				if (options.expanded) {
					if (!base?.renderResult) {
						return new Text(result.content.flatMap((part) => part.type === "text" ? [part.text] : []).join("\n"), 0, 0);
					}
					return base.renderResult(result, options, theme, {
						...context,
						lastComponent: context.state.compactResult === context.lastComponent ? undefined : context.lastComponent,
					});
				}

				const row: SummaryLine = context.state.compactSummary;
				const output = new Container();
				context.state.compactResult = output;
				if (options.isPartial) return output;

				const duration = context.durationMs === undefined ? "" : `${(context.durationMs / 1000).toFixed(1)}s`;
				let status = context.isError ? theme.fg("error", "failed") : theme.fg("muted", duration || "done");
				if (isEdit && !context.isError) {
					const details: { diff?: unknown; patch?: unknown } | undefined = result.details;
					let added = 0;
					let removed = 0;
					let hasDiff = false;
					if (name === "edit" && typeof details?.diff === "string") {
						hasDiff = true;
						added = details.diff.match(/^\+\s*\d+ /gm)?.length ?? 0;
						removed = details.diff.match(/^-\s*\d+ /gm)?.length ?? 0;
					} else if (name === "host_edit" && typeof details?.patch === "string") {
						const start = details.patch.search(/^@@ /m);
						if (start !== -1) {
							// File headers start with +++ and ---, so count only inside the hunks.
							hasDiff = true;
							const hunks = details.patch.slice(start);
							added = hunks.match(/^\+/gm)?.length ?? 0;
							removed = hunks.match(/^-/gm)?.length ?? 0;
						}
					}
					if (hasDiff) status = `${theme.fg("success", `+${added}`)} ${theme.fg("error", `−${removed}`)}`;
				}
				if (name === "write" && !context.isError) {
					const content: unknown = (context.args as { content?: unknown } | undefined)?.content;
					if (typeof content === "string") {
						let lines = content && !content.endsWith("\n") ? 1 : 0;
						for (let i = content.indexOf("\n"); i !== -1; i = content.indexOf("\n", i + 1)) lines++;
						status = theme.fg("muted", `${lines} ${lines === 1 ? "line" : "lines"}`);
					}
				}
				row.suffix = `${theme.fg("muted", " · ")}${status}`;

				if (context.isError) {
					const text = result.content.flatMap((part) => part.type === "text" ? [part.text] : []).join("\n");
					const lines = text.split("\n").map(oneLine).filter(Boolean);
					const message = lines.findLast((line) => /^Command (exited with code|timed out|aborted)/.test(line))
						?? lines[0];
					if (message) output.addChild(new SummaryLine(theme.fg("error", message), row.padding));
				}
				return output;
			},
		};
	});
}
