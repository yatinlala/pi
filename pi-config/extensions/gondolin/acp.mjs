// One ACP v1 turn per guest process. The client offers no host filesystem or terminal capabilities.
import { createInterface } from "node:readline";

// `onUpdate` receives the current session's raw updates. `permission` decides on one tool request.
export async function promptAcp(vm, argv, session, metadata, prompt, signal, onUpdate, permission, revoke) {
	signal.throwIfAborted();
	const process = vm.exec(argv, { cwd: "/workspace", stdin: true, stdout: "pipe", stderr: "ignore" });
	const lines = createInterface({ input: process.stdout, crlfDelay: Infinity });
	const input = lines[Symbol.asyncIterator]();
	let sequence = 0;
	let sessionId = session.id;
	let bytes = 0;
	async function send(message) {
		if (!process.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`)) await process.drain();
	}
	async function request(method, params) {
		signal.throwIfAborted();
		const id = ++sequence;
		await send({ id, method, params });
		for (;;) {
			const line = await input.next();
			if (line.done) throw new Error(`ACP closed during ${method}`);
			bytes += Buffer.byteLength(line.value);
			if (bytes > 64 * 1024 * 1024) throw new Error("ACP output exceeded 64 MiB");
			const message = JSON.parse(line.value);
			if (message.jsonrpc !== "2.0") throw new Error("Invalid ACP response");
			if (message.method) {
				if (message.id !== undefined) {
					if (message.method === "session/request_permission") {
						const { toolCall, options } = message.params;
						const allowed =
							permission?.(toolCall) && prompting && message.params.sessionId === sessionId && !signal.aborted;
						const option = options.find(({ kind }) => kind === (allowed ? "allow_once" : "reject_once"));
						const outcome = option ? { outcome: "selected", optionId: option.optionId } : { outcome: "cancelled" };
						if (allowed && option) onUpdate({ ...toolCall, sessionUpdate: "tool_call_update", status: "in_progress" });
						await send({ id: message.id, result: { outcome } });
					} else {
						await send({ id: message.id, error: { code: -32601, message: "Unsupported client method" } });
					}
				} else if (
					method === "session/prompt" &&
					message.method === "session/update" &&
					message.params?.sessionId === sessionId
				) {
					onUpdate(message.params.update);
				}
				continue;
			}
			if (message.id !== id) throw new Error(`Unexpected ACP reply during ${method}`);
			if (message.error) throw new Error(`${method}: ${message.error.message}`);
			return message.result;
		}
	}
	async function turn() {
		const init = await request("initialize", { protocolVersion: 1, clientCapabilities: {} });
		if (init?.protocolVersion !== 1) throw new Error("Expected ACP v1");
		const options = { cwd: "/workspace", mcpServers: [], _meta: metadata };
		if (sessionId) {
			const capabilities = init.agentCapabilities;
			const method = capabilities?.sessionCapabilities?.resume ? "session/resume" : "session/load";
			if (method === "session/load" && !capabilities?.loadSession)
				throw new Error("This ACP agent cannot resume conversations");
			await request(method, { ...options, sessionId });
		} else {
			const created = await request("session/new", options);
			if (typeof created?.sessionId !== "string" || !created.sessionId) throw new Error("Missing ACP session ID");
			sessionId = created.sessionId;
		}
		// The adapter otherwise starts in auto mode even with the SDK permissionMode option.
		if (permission) await request("session/set_mode", { sessionId, modeId: "default" });
		// An earlier failure leaves nothing to resume.
		session.id = sessionId;
		prompting = true;
		const result = await request("session/prompt", { sessionId, prompt });
		prompting = false;
		revoke();
		armDeadline();
		if (result?.stopReason !== "end_turn") throw new Error(`ACP turn stopped: ${result?.stopReason}`);
		if (init.agentCapabilities?.sessionCapabilities?.close) await request("session/close", { sessionId });
		process.end();
	}
	let prompting = false;
	let timer;
	const deadline = Promise.withResolvers();
	function armDeadline() {
		timer ??= setTimeout(() => deadline.reject(new Error("ACP shutdown timed out")), 1500);
	}
	function cancel() {
		armDeadline();
		if (prompting) {
			void send({ method: "session/cancel", params: { sessionId } }).catch(deadline.reject);
		} else deadline.reject(signal.reason);
	}
	signal.addEventListener("abort", cancel, { once: true });
	try {
		const [, exit] = await Promise.race([Promise.all([turn(), process.result]), deadline.promise]);
		if (!exit.ok) throw new Error(`ACP agent exited ${exit.exitCode}`);
	} finally {
		clearTimeout(timer);
		signal.removeEventListener("abort", cancel);
		lines.close();
		process.kill("SIGKILL");
		signal.throwIfAborted();
	}
}
