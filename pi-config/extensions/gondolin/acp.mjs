// One ACP v1 agent process in the guest, kept for many turns. The client offers no host filesystem or terminal capabilities.
import { createInterface } from "node:readline";

const GRACE_MS = 1500;
const MAX_TURN_BYTES = 64 * 1024 * 1024;

/**
 * Start an agent for one session. `resume` is the ID of an earlier session, if any.
 * `permission` decides on one tool request. A failed turn ends the process. A cancelled one keeps it if the agent
 * confirms the cancellation in time. `host` answers the agent's requests to an MCP server named "host".
 */
export function startAcp(vm, argv, { resume, metadata, permission, host }) {
	const process = vm.exec(argv, { cwd: "/workspace", stdin: true, stdout: "pipe", stderr: "ignore" });
	const lines = createInterface({ input: process.stdout, crlfDelay: Infinity });
	const replies = new Map();
	const dead = Promise.withResolvers();
	const ended = new AbortController();
	let sequence = 0;
	let bytes = 0;
	let sessionId = resume;
	let capabilities;
	let ready = false;
	let opening;
	/** The options that this process has, by ID. */
	const configured = new Map();
	/** The running prompt: its `signal` and `onUpdate`. */
	let turn;
	let failure;

	function fail(error) {
		if (failure) return;
		failure = error;
		for (const { reject } of replies.values()) reject(error);
		replies.clear();
		lines.close();
		process.kill("SIGKILL");
		ended.abort(error);
		dead.resolve();
	}
	process.result.catch(fail);
	// Always read, also between turns: a full pipe would block the agent.
	lines.on("close", () => fail(new Error("ACP closed")));
	lines.on("line", (line) => {
		if (failure) return;
		try {
			receive(line);
		} catch (error) {
			fail(error);
		}
	});

	async function send(message) {
		if (!process.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`)) await process.drain();
	}
	async function request(method, params) {
		if (failure) throw failure;
		const id = ++sequence;
		const reply = Promise.withResolvers();
		replies.set(id, { method, ...reply });
		send({ id, method, params }).catch(fail);
		return reply.promise;
	}
	function receive(line) {
		bytes += Buffer.byteLength(line);
		if (bytes > MAX_TURN_BYTES) throw new Error("ACP output exceeded 64 MiB");
		const message = JSON.parse(line);
		const { id, method, params, error, result } = message;
		if (!method) {
			const reply = replies.get(id);
			if (!reply) throw new Error("Unexpected ACP reply");
			replies.delete(id);
			if (error) reply.reject(new Error(`${reply.method}: ${error.message}`));
			else reply.resolve(result);
		} else if (host && method === "mcp/message" && id !== undefined) {
			// The result of this request is a whole MCP reply, also if that is an error.
			host(params, turn && AbortSignal.any([turn.signal, ended.signal])).then((result) => send({ id, result })).catch(fail);
		} else if (id !== undefined) {
			send({ id, ...answer(method, params) }).catch(fail);
		} else if (turn && params?.sessionId === sessionId) {
			if (method === "session/update") turn.onUpdate(params.update);
			if (method === "_claude/sdkMessage") turn.onUpdate({ sessionUpdate: params.message.subtype, sdk: params.message });
		}
	}
	function answer(method, params) {
		if (method !== "session/request_permission") return { error: { code: -32601, message: "Unsupported client method" } };
		const { toolCall, options } = params;
		const allowed = turn && !turn.signal.aborted && params.sessionId === sessionId && permission?.(toolCall);
		const option = options.find(({ kind }) => kind === (allowed ? "allow_once" : "reject_once"));
		if (allowed && option) turn.onUpdate({ ...toolCall, sessionUpdate: "tool_call_update", status: "in_progress" });
		return { result: { outcome: option ? { outcome: "selected", optionId: option.optionId } : { outcome: "cancelled" } } };
	}

	const open = () => (opening ??= openSession());
	async function openSession() {
		const init = await request("initialize", { protocolVersion: 1, clientCapabilities: {} });
		if (init?.protocolVersion !== 1) throw new Error("Expected ACP v1");
		capabilities = init.agentCapabilities;
		const options = { cwd: "/workspace", mcpServers: host ? [{ type: "acp", name: "host", serverId: "host" }] : [], _meta: metadata };
		if (resume) {
			const method = capabilities?.sessionCapabilities?.resume ? "session/resume" : "session/load";
			await request(method, { ...options, sessionId });
		} else {
			({ sessionId } = await request("session/new", options));
		}
		// The adapter otherwise starts in auto mode even with the SDK permissionMode option.
		if (permission) await request("session/set_mode", { sessionId, modeId: "default" });
		ready = true;
	}

	/** Set the session's options that differ. A new model can reset the options after it, so set those again. */
	async function configure(config) {
		let changed = false;
		for (const [configId, value] of Object.entries(config)) {
			if (value === undefined || (!changed && configured.get(configId) === value)) continue;
			changed = true;
			await request("session/set_config_option", { sessionId, configId, value });
			configured.set(configId, value);
		}
	}

	return {
		get alive() {
			return !failure;
		},
		/** The session that a later process can resume, once this one opened it. */
		get sessionId() {
			return ready ? sessionId : resume;
		},
		/** Open the session before the first prompt needs it. */
		warm() {
			open().catch(fail);
		},
		/** Run one turn. `onUpdate` receives its raw updates and the messages that Claude was asked to add. `config` has values for the agent's own options, such as its model. */
		async prompt(prompt, signal, onUpdate, config = {}) {
			signal.throwIfAborted();
			const cancelled = Promise.withResolvers();
			let timer;
			let confirmed = false;
			function cancel() {
				if (!turn) return cancelled.reject(signal.reason);
				timer = setTimeout(() => cancelled.reject(signal.reason), GRACE_MS);
				send({ method: "session/cancel", params: { sessionId } }).catch(cancelled.reject);
			}
			async function run() {
				bytes = 0;
				await open();
				await configure(config);
				signal.throwIfAborted();
				turn = { signal, onUpdate };
				return request("session/prompt", { sessionId, prompt });
			}
			signal.addEventListener("abort", cancel, { once: true });
			try {
				const result = await Promise.race([run(), cancelled.promise]);
				if (signal.aborted && result?.stopReason === "cancelled") {
					confirmed = true;
					onUpdate({ sessionUpdate: "cancelled" });
				}
				signal.throwIfAborted();
				if (result?.stopReason !== "end_turn") throw new Error(`ACP turn stopped: ${result?.stopReason}`);
			} catch (error) {
				if (!confirmed) fail(error);
				throw signal.aborted ? signal.reason : error;
			} finally {
				turn = undefined;
				clearTimeout(timer);
				signal.removeEventListener("abort", cancel);
			}
		},
		/** End the process after it stored the session. Never rejects. */
		async stop() {
			const timer = setTimeout(() => fail(new Error("ACP shutdown timed out")), GRACE_MS);
			try {
				if (ready && capabilities?.sessionCapabilities?.close) await request("session/close", { sessionId });
				process.end();
				await Promise.race([process.result, dead.promise]);
			} catch {
				// It already ended.
			} finally {
				clearTimeout(timer);
				fail(new Error("ACP agent stopped"));
			}
		},
	};
}
