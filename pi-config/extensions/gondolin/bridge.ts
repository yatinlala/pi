// Show Claude's ACP turns as native Pi messages. Claude runs every tool. Pi only displays the calls.
import type { AgentToolResult, StreamFn } from "@earendil-works/pi-agent-core";
import {
	type AssistantMessage,
	createAssistantMessageEventStream,
	type ImageContent,
	type Message,
	type TextContent,
	type ToolCall,
} from "@earendil-works/pi-ai";
import {
	createBashToolDefinition,
	createEditToolDefinition,
	createFindToolDefinition,
	createGrepToolDefinition,
	createReadToolDefinition,
	createWriteToolDefinition,
	serializeConversation,
	type ExtensionAPI,
	type ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import { Text } from "@earendil-works/pi-tui";
import { Type } from "typebox";

export type PromptBlock = TextContent | ImageContent;
type Hunk = { oldStart: number; newStart: number; lines: string[] };
/** Fields used from ACP `session/update`. Everything is wire input from the guest. */
export type AcpUpdate = {
	sessionUpdate: string;
	toolCallId?: string;
	title?: string;
	status?: string;
	rawInput?: Args;
	rawOutput?: unknown;
	/** The edit in the format of Pi's edit tool, if the agent does not send a patch. */
	diff?: string;
	content?: { type?: string; text?: string };
	used?: number;
	/** Claude Code's own message, whose subtype is `sessionUpdate`. */
	sdk?: {
		/** `api_retry`: Claude waits before it repeats a failed API request. */
		attempt?: number;
		max_retries?: number;
		retry_delay_ms?: number;
		error_status?: number | null;
		/** `status` */
		status?: string | null;
		/** `thinking_tokens`: hidden thinking since the last message. */
		estimated_tokens_delta?: number;
		/** `background_tasks_changed`: all that run now. */
		tasks?: unknown[];
	};
	_meta?: {
		claudeCode?: { toolName?: string; parentToolUseId?: string; toolResponse?: { structuredPatch?: Hunk[] } };
	};
};
/** What the status line shows of a running turn, which Pi's own events do not tell. */
export type Progress = {
	/** A new activity. */
	phase?: "thinking" | "waiting";
	/** Tokens that the model wrote since the last report, if the agent counts them. Negative if an estimate was too high. */
	tokens?: number;
	/** Commands and subagents in the background. */
	background: number;
};
/** One Claude conversation. */
export type Conversation = {
	/** Run one turn. Resolves when it ended and its credential is revoked. `thinking` is Pi's thinking level. */
	prompt(prompt: PromptBlock[], model: string, signal: AbortSignal, onUpdate: (update: AcpUpdate) => void, thinking?: string): Promise<void>;
	/** Start its process early, so that the next turn need not wait for it. */
	warm(model: string): Promise<void>;
	/** End its process, if it has one. */
	close(): Promise<void>;
};

type Args = ToolCall["arguments"];
type Result = AgentToolResult<{ diff: string } | undefined>;
type Call = {
	name: string;
	args: Args;
	diff?: string;
	result: Promise<Result>;
	resolve: (result: Result) => void;
	reject: (error: Error) => void;
	progress?: (partial: Result) => void;
};
type Turn = {
	signal: AbortSignal;
	queue: (AcpUpdate | { error?: unknown })[];
	wake?: () => void;
	calls: Map<string, Call>;
};

/** Claude tools that Pi can draw with its own cards. The names never match a tool that Pi could run. */
const nativeTools: Record<string, string> = {
	Bash: "claude_bash",
	Edit: "claude_edit",
	Glob: "claude_find",
	Grep: "claude_grep",
	Read: "claude_read",
	Write: "claude_write",
	mcp__host__host_bash: "claude_host_bash",
	mcp__host__host_edit: "claude_host_edit",
};

/**
 * Pi's stream function and display-only tools for one Pi session. `open` starts a Claude conversation.
 * Claude keeps its own history. It gets Pi's transcript when it has not seen this branch.
 * `agent` names another ACP agent in errors.
 */
export function createClaudeBridge(open: () => Conversation, agent = "Claude") {
	let turn: Turn | undefined;
	let previous = Promise.resolve();
	let conversation = open();
	/** Whether the conversation got a prompt. */
	let used = false;
	let events: ExtensionAPI["events"] | undefined;
	/** Exclude system messages: Pi may replace them between turns. Timestamps alone can collide. */
	let seen: { index: number; timestamp: number } | undefined;

	function renew() {
		const old = conversation;
		conversation = open();
		seen = undefined;
		used = false;
		return old.close();
	}

	/** What the user added since `seen`, or nothing. This never sends a message twice. */
	function unseen(messages: Message[], provider: string): PromptBlock[] {
		if (seen) {
			const last = messages[seen.index];
			if (last?.role !== "user" || last.timestamp !== seen.timestamp) seen = undefined;
		}
		const added = seen ? messages.slice(seen.index + 1) : messages;
		// Claude knows its own answers, but not another model's. A new conversation knows nothing.
		const known = added.findLastIndex((message) =>
			seen === undefined ? message.role !== "user" : message.role === "assistant" && message.provider !== provider,
		);
		// Skip Claude's own answer and tool results before the first missed turn.
		const first = seen ? added.findIndex((message) => message.role === "user" ||
			(message.role === "assistant" && message.provider !== provider)) : 0;
		const history = known < 0 ? "" : serializeConversation(added.slice(first, known + 1));
		const blocks = added.slice(known + 1).flatMap((message): PromptBlock[] => {
			if (message.role !== "user") return [];
			return typeof message.content === "string" ? [{ type: "text", text: message.content }] : message.content;
		});
		if (blocks.length && history)
			blocks.unshift({ type: "text", text: `<earlier_conversation>\n${history}\n</earlier_conversation>` });
		return blocks;
	}

	async function start(messages: Message[], model: { id: string; provider: string }, signal: AbortSignal, thinking?: string): Promise<Turn | undefined> {
		// A cancelled turn decides only at its end whether Claude received its message.
		await previous;
		signal.throwIfAborted();
		messages = messages.filter((message) => message.role !== "system");
		const prompt = unseen(messages, model.provider);
		if (!prompt.length) return;
		const resumed = seen !== undefined;
		if (!resumed && used) await renew();
		used = true;
		const index = messages.findLastIndex((message) => message.role === "user");
		seen = { index, timestamp: messages[index]!.timestamp };
		const current: Turn = { signal, queue: [], calls: new Map() };
		let delivered = false;
		const push = (item: Turn["queue"][number]) => {
			current.queue.push(item);
			current.wake?.();
		};
		const end = (error?: unknown) => {
			for (const call of current.calls.values()) call.reject(new Error(`${agent} stopped before a result.`));
			push({ error });
		};
		// Cancel the view at once. The guest process may take a moment to stop.
		const cancel = () => end(signal.reason);
		signal.addEventListener("abort", cancel, { once: true });
		const measure = createMeter();
		previous = conversation
			.prompt(prompt, model.id, signal, (update) => {
				events?.emit("working:progress", measure(update));
				if (update.sdk && update.sessionUpdate !== "api_retry") return;
				delivered = true;
				showRetry(update.sdk);
				if (track(current.calls, update)) push(update);
			}, thinking)
			.then(
				() => end(),
				(error) => {
					if (!delivered) seen = undefined;
					const lost = resumed && !delivered && !signal.aborted;
					const note = `The next message restarts ${agent} from this transcript.`;
					end(lost ? new Error(`${error instanceof Error ? error.message : error}\n${note}`) : error);
				},
			)
			.finally(() => {
				signal.removeEventListener("abort", cancel);
				showRetry();
			});
		return current;
	}

	let retrying = false;
	function showRetry(retry?: AcpUpdate["sdk"]) {
		if (!retry && !retrying) return;
		retrying = retry !== undefined;
		events?.emit(
			"working:notice",
			retry &&
				`Claude API error ${retry.error_status ?? "(no response)"}. Retry ${retry.attempt} of ${retry.max_retries} in ${Math.ceil((retry.retry_delay_ms ?? 0) / 1000)} s`,
		);
	}

	const stream: StreamFn = (model, context, options) => {
		const out = createAssistantMessageEventStream();
		const partial: AssistantMessage = {
			role: "assistant",
			content: [],
			api: model.api,
			provider: model.provider,
			model: model.id,
			usage: {
				input: 0,
				output: 0,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: 0,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			},
			stopReason: "stop",
			timestamp: Date.now(),
		};
		function closeText() {
			const contentIndex = partial.content.length - 1;
			const block = partial.content[contentIndex];
			if (block?.type === "text") out.push({ type: "text_end", contentIndex, content: block.text, partial });
			if (block?.type === "thinking") out.push({ type: "thinking_end", contentIndex, content: block.thinking, partial });
		}
		function append(type: "text" | "thinking", delta: string) {
			if (partial.content.at(-1)?.type !== type) {
				closeText();
				partial.content.push(type === "text" ? { type, text: "" } : { type, thinking: "" });
				out.push({ type: `${type}_start`, contentIndex: partial.content.length - 1, partial });
			}
			const block = partial.content.at(-1);
			if (block?.type === "text") block.text += delta;
			if (block?.type === "thinking") block.thinking += delta;
			out.push({ type: `${type}_delta`, contentIndex: partial.content.length - 1, delta, partial });
		}
		const tools = () => partial.content.filter((block): block is ToolCall => block.type === "toolCall");

		async function pump() {
			const signal = options?.signal ?? new AbortController().signal;
			signal.throwIfAborted();
			// Between tool results the turn is still running. A cancelled one is not.
			if (turn?.signal.aborted) turn = undefined;
			turn ??= await start(context.messages, model, signal, options?.reasoning);
			// Pi retries failed requests. Claude already has this prompt and may have acted on it.
			if (!turn) throw new Error(`${agent} did not finish. Send a message to continue.`);
			out.push({ type: "start", partial });
			for (;;) {
				if (!turn.queue.length) {
					const current = turn;
					await new Promise<void>((resolve) => {
						current.wake = resolve;
					});
				}
				const update = turn.queue[0]!;
				const shown = tools();
				if (!("sessionUpdate" in update)) {
					if (shown.length) break;
					turn = undefined;
					if (update.error) throw update.error;
					// Messages sent during the turn could not reach Claude until now.
					turn = await start(context.messages, model, signal, options?.reasoning);
					if (turn) continue;
					closeText();
					out.push({ type: "done", reason: "stop", message: partial });
					return;
				}
				const kind = update.sessionUpdate;
				const text = update.content?.type === "text" ? update.content.text : undefined;
				if ((kind === "agent_message_chunk" || kind === "agent_thought_chunk") && text) {
					// Text after a tool call belongs to Claude's next message.
					if (shown.length) break;
					append(kind === "agent_message_chunk" ? "text" : "thinking", text);
				}
				turn.queue.shift();
				if (kind === "usage_update") {
					partial.usage.totalTokens = update.used ?? 0;
				}
				const id = update.toolCallId;
				const call = id === undefined ? undefined : turn.calls.get(id);
				if (!id || !call) continue;
				let contentIndex = partial.content.findIndex((block) => block.type === "toolCall" && block.id === id);
				if (kind === "tool_call") {
					closeText();
					contentIndex = partial.content.length;
					partial.content.push({ type: "toolCall", id, name: call.name, arguments: call.args });
					out.push({ type: "toolcall_start", contentIndex, partial });
				}
				const block = partial.content[contentIndex];
				if (block?.type !== "toolCall") continue;
				block.arguments = call.args;
				out.push({ type: "toolcall_delta", contentIndex, delta: "", partial });
				// The arguments are final once Claude starts or finishes the call.
				if (update.status && update.status !== "pending") break;
			}
			for (const [contentIndex, toolCall] of partial.content.entries()) {
				if (toolCall.type === "toolCall") out.push({ type: "toolcall_end", contentIndex, toolCall, partial });
			}
			partial.stopReason = "toolUse";
			out.push({ type: "done", reason: "toolUse", message: partial });
		}
		void pump().catch((error) => {
			const reason = options?.signal?.aborted ? "aborted" : "error";
			partial.stopReason = reason;
			partial.errorMessage = error instanceof Error ? error.message : String(error);
			out.push({ type: "error", reason, error: partial });
		});
		return out;
	};

	const execute: ToolDefinition["execute"] = (id, _args, _signal, onUpdate) => {
		const call = turn?.calls.get(id);
		if (!call) throw new Error(`This ${agent} tool call has ended.`);
		call.progress = onUpdate;
		return call.result;
	};
	const parameters = Type.Object({}, { additionalProperties: true });
	const cwd = "/workspace";
	const tools: ToolDefinition[] = [
		createBashToolDefinition(cwd),
		createEditToolDefinition(cwd),
		createFindToolDefinition(cwd),
		createGrepToolDefinition(cwd),
		createReadToolDefinition(cwd),
		createWriteToolDefinition(cwd),
		{ ...createBashToolDefinition(cwd), name: "host_bash" },
		{ ...createEditToolDefinition(cwd), name: "host_edit" },
	].map(
		(tool) =>
			({
				...tool,
				name: `claude_${tool.name}`,
				parameters,
				prepareArguments: undefined,
				promptSnippet: undefined,
				promptGuidelines: undefined,
				execute,
			}) as ToolDefinition,
	);
	tools.push({
		name: "claude",
		label: "Claude",
		description: "Any other Claude Code tool",
		parameters,
		execute,
		renderCall(args, theme) {
			const { tool, title } = args as Args;
			return new Text(`${theme.fg("toolTitle", theme.bold(String(tool)))} ${String(title)}`, 0, 0);
		},
	});
	return {
		stream,
		tools,
		/** Start over from Pi's transcript, because the guest that kept Claude's history is gone. */
		reset: renew,
		async close() {
			await conversation.close();
		},
		/** Start Claude before the user sends the next message. A failure shows when that message is sent. */
		async warm(model: string) {
			if (seen === undefined && used) await renew();
			await conversation.warm(model).catch(() => {});
		},
		/** Show progress and API retries in the status line of this session, which working.ts draws. */
		watch(pi: ExtensionAPI) {
			pi.on("session_tree", renew);
			pi.on("session_compact", renew);
			events = pi.events;
		},
	};
}

/** Follow one turn's updates. Claude reports the tokens of each request at its end, so until then they are an estimate. */
function createMeter() {
	/** Tokens of the running request. */
	let current = 0;
	/** The used context at the start of the running request. */
	let start: number | undefined;
	/** Only Claude tells when a request starts. */
	let counts = false;
	let reported = 0;
	let background = 0;
	return ({ sessionUpdate, sdk, used, content, _meta }: AcpUpdate): Progress => {
		let phase: Progress["phase"];
		if (sessionUpdate === "status" && sdk?.status === "requesting") {
			phase = "waiting";
			counts = true;
			reported = current = 0;
			start = undefined;
		} else if (sessionUpdate === "thinking_tokens") {
			phase = "thinking";
			current += sdk?.estimated_tokens_delta ?? 0;
		} else if (sessionUpdate === "background_tasks_changed") {
			background = sdk?.tasks?.length ?? 0;
		} else if (sessionUpdate === "agent_message_chunk" && !_meta?.claudeCode?.parentToolUseId) {
			current += (content?.text?.length ?? 0) / 4;
		} else if (sessionUpdate === "usage_update" && used !== undefined) {
			if (start !== undefined && used > start) current = used - start;
			start ??= used;
		}
		const tokens = counts ? current - reported : undefined;
		reported = current;
		return { phase, tokens, background };
	};
}

/** Update the call that `update` describes. Returns whether the main transcript shows the update. */
function track(calls: Map<string, Call>, update: AcpUpdate): boolean {
	const claude = update._meta?.claudeCode;
	if (claude?.parentToolUseId) {
		// A Claude subagent's own work is progress of its parent card.
		if (update.title)
			calls.get(claude.parentToolUseId)?.progress?.({
				content: [{ type: "text", text: update.title }],
				details: undefined,
			});
		return false;
	}
	const id = update.toolCallId;
	if (!id) return true;
	let call = calls.get(id);
	const tool = claude?.toolName ?? "Tool";
	if (!call && update.sessionUpdate === "tool_call") {
		let resolve!: Call["resolve"];
		let reject!: Call["reject"];
		const result = new Promise<Result>((...settle) => {
			[resolve, reject] = settle;
		});
		// A cancelled turn may never execute this call in Pi.
		result.catch(() => {});
		call = { name: nativeTools[tool] ?? "claude", args: {}, result, resolve, reject };
		calls.set(id, call);
	}
	if (!call) return true;
	// Arguments can still arrive after Pi drew the card. The card keeps this object.
	Object.assign(call.args, update.rawInput);
	// Pi's bash tool has seconds.
	if (call.name === "claude_bash" && typeof update.rawInput?.timeout === "number") call.args.timeout = update.rawInput.timeout / 1000;
	if (call.name === "claude") Object.assign(call.args, { tool: call.args.tool ?? tool, title: update.title ?? call.args.title ?? "" });
	if (update.diff) call.diff = update.diff;
	const patch = claude?.toolResponse?.structuredPatch;
	if (patch?.length) call.diff = formatDiff(patch);
	if (update.status === "failed") {
		const text = resultContent(update.rawOutput).flatMap((block) => (block.type === "text" ? block.text : []));
		call.reject(new Error(text.join("\n") || "Tool failed"));
	} else if (update.status === "completed") {
		call.resolve({
			content: resultContent(update.rawOutput),
			details: call.diff ? { diff: call.diff } : undefined,
		});
	}
	return true;
}

function resultContent(output: unknown): PromptBlock[] {
	if (typeof output === "string") return [{ type: "text", text: output }];
	if (!Array.isArray(output)) return [];
	return output.flatMap((block): PromptBlock[] => {
		if (block?.type === "text") return [{ type: "text", text: String(block.text) }];
		if (block?.type !== "image" || typeof block.source?.data !== "string") return [];
		return [{ type: "image", data: block.source.data, mimeType: String(block.source.media_type) }];
	});
}

/** Claude's patch in the numbered format of Pi's edit tool. */
function formatDiff(hunks: Hunk[]): string {
	const width = String(Math.max(...hunks.map((hunk) => Math.max(hunk.oldStart, hunk.newStart) + hunk.lines.length)))
		.length;
	return hunks
		.map(({ oldStart, newStart, lines }) => {
			let before = oldStart;
			let after = newStart;
			return lines
				.map((line) => {
					const number = line[0] === "-" ? before : after;
					if (line[0] !== "+") before++;
					if (line[0] !== "-") after++;
					return `${line[0]}${String(number).padStart(width)} ${line.slice(1)}`;
				})
				.join("\n");
		})
		.join(`\n${" ".repeat(width + 1)} ...\n`);
}
