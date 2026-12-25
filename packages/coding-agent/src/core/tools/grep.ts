import { stat as fsStat } from "node:fs/promises";
import { createInterface } from "node:readline";
import { spawn } from "child_process";
import path from "path";
import { type Static, Type } from "typebox";
import { ensureTool } from "../../utils/tools-manager.ts";
import type { ToolDefinition } from "../extensions/types.ts";
import { findExisting, isAbsence, localEntry, lookupFailure, readCandidates } from "./path-utils.ts";
import { grepRenderers } from "./renderers/grep.ts";
import { type TypeBoxAgentTool, wrapToolDefinition } from "./tool-definition-wrapper.ts";
import {
	DEFAULT_MAX_BYTES,
	formatSize,
	GREP_MAX_LINE_LENGTH,
	type TruncationResult,
	truncateHead,
	truncateLine,
} from "./truncate.ts";

const grepSchema = Type.Object({
	pattern: Type.String({ description: "Search pattern (regex or literal string)" }),
	path: Type.Optional(Type.String({ description: "Directory or file to search (default: current directory)" })),
	glob: Type.Optional(
		Type.String({
			description:
				"Filter files by glob pattern relative to path, e.g. 'src/**/*.ts'. Without '/', e.g. '*.ts', it matches file names at any depth",
		}),
	),
	ignoreCase: Type.Optional(Type.Boolean({ description: "Case-insensitive search (default: false)" })),
	literal: Type.Optional(
		Type.Boolean({ description: "Treat pattern as literal string instead of regex (default: false)" }),
	),
	context: Type.Optional(
		Type.Number({ description: "Number of lines to show before and after each match (default: 0)" }),
	),
	limit: Type.Optional(Type.Number({ description: "Maximum number of matches to return (default: 100)" })),
});

export const grepToolSystemPromptContribution = {
	snippet: "Search file contents for patterns (respects .gitignore)",
	guidelines: [],
} as const;

export type GrepToolInput = Static<typeof grepSchema>;
const DEFAULT_LIMIT = 100;

export interface GrepToolDetails {
	truncation?: TruncationResult;
	matchLimitReached?: number;
	linesTruncated?: boolean;
}

/** Supply both operations to search a remote filesystem. */
export interface GrepOperations {
	/** Run ripgrep with the supplied flags. Search either cwd or a single file. */
	spawn?: (
		flags: string[],
		pattern: string,
		target: { kind: "directory"; cwd: string } | { kind: "file"; file: string },
	) => {
		stdout: NodeJS.ReadableStream;
		result: Promise<{ exitCode: number | null; stderr: string }>;
		kill(): void;
	};
	/**
	 * Check if path is a directory. Throws if path does not exist, with an error whose `code` is `ENOENT`: only then
	 * does the tool try the path's other spellings (Unicode spaces, macOS screenshot names).
	 */
	isDirectory: (absolutePath: string) => Promise<boolean> | boolean;
	/**
	 * @deprecated Ignored. Context lines come directly from ripgrep. Use spawn for remote search.
	 */
	readFile?: (absolutePath: string) => Promise<string> | string;
}

const defaultGrepOperations: GrepOperations = {
	isDirectory: async (p) => (await fsStat(p)).isDirectory(),
};

type RgText = { text?: string; bytes?: string };

/** Decode a ripgrep JSON text field (path or line). Non-UTF-8 data arrives base64-encoded in `bytes`. */
function decodeRgText(data: RgText | undefined): string {
	if (typeof data?.text === "string") return data.text;
	if (typeof data?.bytes === "string") return Buffer.from(data.bytes, "base64").toString("utf-8");
	return "";
}

export interface GrepToolOptions {
	/** Custom operations for grep. Default: local filesystem plus ripgrep */
	operations?: GrepOperations;
}

export function createGrepToolDefinition(
	cwd: string,
	options?: GrepToolOptions,
): ToolDefinition<typeof grepSchema, GrepToolDetails | undefined> {
	const customOps = options?.operations;
	return {
		name: "grep",
		label: "grep",
		description: `Search file contents for a pattern. Returns matching lines with file paths and line numbers. Respects .gitignore. Output is truncated to ${DEFAULT_LIMIT} matches or ${DEFAULT_MAX_BYTES / 1024}KB (whichever is hit first). Long lines are truncated to ${GREP_MAX_LINE_LENGTH} chars.`,
		promptSnippet: grepToolSystemPromptContribution.snippet,
		parameters: grepSchema,
		async execute(
			_toolCallId,
			{ pattern, path: searchDir, glob, ignoreCase, literal, context, limit },
			signal,
			_onUpdate,
			ctx,
		) {
			function checkAbort() {
				if (signal?.aborted) throw new Error("Operation aborted");
			}
			checkAbort();
			const ops = customOps ?? defaultGrepOperations;
			// Custom `isDirectory` rejects with ENOENT for a path that names nothing; the lookup keeps its
			// answer. Locally the entry is found by lstat and then asked.
			const lookup = await findExisting<boolean | "entry">(
				readCandidates(searchDir || ".", ctx?.cwd || cwd),
				customOps ? (candidate) => ops.isDirectory(candidate) : localEntry,
				signal,
			);
			checkAbort();
			const searchPath = lookup.candidate.absolutePath;
			if (lookup.kind === "missing") throw new Error(`Path not found: ${searchPath}`);
			if (lookup.kind === "failed") throw lookupFailure(lookup.candidate, lookup.error);
			let isDirectory: boolean;
			if (lookup.kind === "found" && lookup.answer !== "entry") isDirectory = lookup.answer;
			else {
				try {
					isDirectory = await ops.isDirectory(searchPath);
				} catch (error) {
					if (isAbsence(error)) throw new Error(`Path not found: ${searchPath}`);
					throw lookupFailure(lookup.candidate, error);
				}
				checkAbort();
			}
			// Clamp so String() never yields exponent notation, which rg rejects.
			const contextValue = context && context > 0 ? Math.min(Math.floor(context), Number.MAX_SAFE_INTEGER) : 0;
			const effectiveLimit = Math.max(1, Math.floor(limit ?? DEFAULT_LIMIT));
			const formatPath = (filePath: string): string => {
				if (isDirectory) {
					const relative = path.relative(searchPath, path.resolve(searchPath, filePath));
					if (relative && !relative.startsWith("..")) {
						return relative.replace(/\\/g, "/");
					}
				}
				return path.basename(filePath);
			};

			// --no-config: the tool contract (literal, glob, limit, ...) must not depend on
			// ambient user config like RIPGREP_CONFIG_PATH. Users can customize via bash or extensions.
			const args: string[] = ["--no-config", "--json", "--line-number", "--color=never", "--hidden"];
			if (ignoreCase) args.push("--ignore-case");
			if (literal) args.push("--fixed-strings");
			// rg never matches a leading "./" ("./src/*.ts" finds nothing), so drop it; "!" negates.
			if (glob) args.push("--glob", glob.replace(/^(!?)(?:\.\/)+/, "$1"));
			// rg emits the surrounding lines as `context` events, so no matched file is ever read here (#9276).
			if (contextValue > 0) args.push("--context", String(contextValue));
			const target = isDirectory
				? { kind: "directory" as const, cwd: searchPath }
				: { kind: "file" as const, file: searchPath };
			const run = ops.spawn ?? (await localRipgrep());
			checkAbort();
			const child = run(args, pattern, target);
			const rl = createInterface({ input: child.stdout, crlfDelay: Infinity });
			const onAbort = () => child.kill();
			signal?.addEventListener("abort", onAbort, { once: true });
			let matchCount = 0;
			let matchLimitReached = false;
			let linesTruncated = false;
			const outputLines: string[] = [];
			// Size of the full output, including lines past the byte cap that are counted but not stored.
			let outputBytes = 0;
			let outputLineCount = 0;
			let lastFile: string | undefined;
			// Set at the last allowed match. rg still sends that match's trailing context, kept up to
			// trailingContextEnd, and the limit notice waits for proof of one more match.
			let trailingContextEnd = 0;
			let stopped = false;
			const pushLine = (filePath: string, lineNumber: number, lineText: string, isMatch: boolean) => {
				lastFile = filePath;
				const relativePath = formatPath(filePath);
				// Strip only the line terminator: a lone CR inside a line is content, as in the read tool.
				const sanitized = lineText.replace(/\r?\n?$/, "");
				// Truncate long lines so grep output stays compact.
				const { text: truncatedText, wasTruncated } = truncateLine(sanitized);
				if (wasTruncated) linesTruncated = true;
				const line = isMatch
					? `${relativePath}:${lineNumber}: ${truncatedText}`
					: `${relativePath}-${lineNumber}- ${truncatedText}`;
				// Byte truncation below drops everything past the cap, so keep counting but stop storing (#9276).
				// outputBytes counts a newline after every line; the joined output has one fewer.
				if (outputBytes - 1 <= DEFAULT_MAX_BYTES) outputLines.push(line);
				outputBytes += Buffer.byteLength(line, "utf-8") + 1;
				outputLineCount++;
			};

			async function readLines() {
				for await (const line of rl) {
					if (stopped || signal?.aborted) continue;
					const event: { type: string; data: { path: RgText; lines: RgText; line_number: number } } =
						JSON.parse(line);
					const isMatch = event.type === "match";
					if (!isMatch && event.type !== "context") continue;
					const filePath = decodeRgText(event.data?.path);
					const lineNumber = event.data?.line_number;
					if (!filePath || typeof lineNumber !== "number") continue;
					const lineText = decodeRgText(event.data?.lines);
					if (matchCount < effectiveLimit) {
						pushLine(filePath, lineNumber, lineText, isMatch);
						if (!isMatch) continue;
						matchCount++;
						if (matchCount >= effectiveLimit) {
							trailingContextEnd = lineNumber + contextValue;
						}
						continue;
					}
					const inWindow = filePath === lastFile && lineNumber <= trailingContextEnd;
					// A match inside the last match's trailing context is shown as context.
					if (inWindow) pushLine(filePath, lineNumber, lineText, false);
					// Only another match proves that the limit cut results off.
					if (isMatch) matchLimitReached = true;
					if (matchLimitReached && !(inWindow && lineNumber < trailingContextEnd)) {
						stopped = true;
						child.kill();
					}
				}
			}
			try {
				const [{ exitCode, stderr }] = await Promise.all([child.result, readLines()]);
				checkAbort();
				if (exitCode === 2 || (!stopped && exitCode !== 0 && exitCode !== 1)) {
					throw new Error(stderr.trim() || `ripgrep exited with code ${exitCode}`);
				}
			} catch (error) {
				if (!stopped && !signal?.aborted) child.kill();
				throw error;
			} finally {
				rl.close();
				signal?.removeEventListener("abort", onAbort);
			}
			if (!matchCount) return { content: [{ type: "text", text: "No matches found" }], details: undefined };
			const rawOutput = outputLines.join("\n");
			// Apply byte truncation. There is no line limit here because the match limit already capped rows.
			const truncation = truncateHead(rawOutput, { maxLines: Number.MAX_SAFE_INTEGER });
			truncation.totalLines = outputLineCount;
			truncation.totalBytes = outputBytes - 1;
			let output = truncation.content;
			const details: GrepToolDetails = {};
			// Build actionable notices for truncation and match limits.
			const notices: string[] = [];
			if (matchLimitReached) {
				notices.push(
					`${effectiveLimit} matches limit reached. Use limit=${effectiveLimit * 2} for more, or refine pattern`,
				);
				details.matchLimitReached = effectiveLimit;
			}
			if (truncation.truncated) {
				notices.push(`${formatSize(DEFAULT_MAX_BYTES)} limit reached`);
				details.truncation = truncation;
			}
			if (linesTruncated) {
				notices.push(`Some lines truncated to ${GREP_MAX_LINE_LENGTH} chars. Use read tool to see full lines`);
				details.linesTruncated = true;
			}
			if (notices.length > 0) output += `\n\n[${notices.join(". ")}]`;
			return {
				content: [{ type: "text", text: output }],
				details: Object.keys(details).length ? details : undefined,
			};
		},
		...grepRenderers,
	};
}

async function localRipgrep(): Promise<NonNullable<GrepOperations["spawn"]>> {
	const rgPath = await ensureTool("rg");
	if (!rgPath) throw new Error("ripgrep (rg) is not available and could not be downloaded");
	return (args, pattern, target) => {
		// rg roots --glob at its own cwd, so a directory search runs inside searchPath (#11807).
		// It searches "." because rg canonicalizes its cwd: with an absolute path, a symlinked
		// searchPath (macOS /tmp) would no longer lie under the glob root.
		args.push("--", pattern, target.kind === "file" ? target.file : ".");

		const proc = spawn(rgPath, args, {
			cwd: target.kind === "directory" ? target.cwd : undefined,
			stdio: ["ignore", "pipe", "pipe"],
		});
		let stderr = "";
		proc.stderr.on("data", (chunk) => {
			stderr += chunk.toString();
		});
		return {
			stdout: proc.stdout,
			kill: () => proc.kill(),
			result: new Promise((resolve, reject) => {
				proc.on("error", (error) => reject(new Error(`Failed to run ripgrep: ${error.message}`)));
				proc.on("close", (exitCode) => resolve({ exitCode, stderr }));
			}),
		};
	};
}

export function createGrepTool(cwd: string, options?: GrepToolOptions): TypeBoxAgentTool<typeof grepSchema> {
	return wrapToolDefinition(createGrepToolDefinition(cwd, options));
}
