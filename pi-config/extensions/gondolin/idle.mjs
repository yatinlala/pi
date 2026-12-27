// Agent processes between turns. Few idle ones stay in a guest, because it has little memory and no swap.

/**
 * Idle processes stay ready for their conversation's next turn. Beyond `limit`, the one that is idle the longest is
 * stopped. Its conversation resumes in a new process.
 */
export function createIdlePool(limit = 6) {
	/** The stop functions of idle processes, the longest idle first. */
	const idle = new Set();
	return {
		/** `stop` must no longer be called: its conversation is used or closed. */
		remove(stop) {
			idle.delete(stop);
		},
		/** The process has nothing to do. `stop` ends it and never rejects. */
		add(stop) {
			idle.delete(stop);
			idle.add(stop);
			if (idle.size <= limit) return;
			const [oldest] = idle;
			idle.delete(oldest);
			void oldest();
		},
	};
}

/**
 * The process of one conversation, kept for its next turn. A process keeps its `fixed` values, so other values need a
 * new one. `launch(session, ...fixed)` starts it and resumes `session`, if there is one.
 */
export function createAgentProcess(pool, launch) {
	let live;
	/** The session to resume, once it has a turn. */
	let session;
	let running = false;
	/** Starts and stops, one at a time: a prompt can arrive while `warm` still starts the process. */
	let queue = Promise.resolve();
	const enqueue = (step) => (queue = queue.then(step, step));
	const halt = () => live?.agent.stop();
	const stop = () => enqueue(halt);
	const start = (fixed) =>
		enqueue(async () => {
			if (live?.agent.alive && live.fixed.every((value, index) => value === fixed[index])) return live.agent;
			// Two processes must not write the same transcript.
			await halt();
			live = { fixed, agent: await launch(session, ...fixed) };
			return live.agent;
		});
	return {
		/** Run `turn` with the process. */
		async run(fixed, turn) {
			if (running) throw new Error("The agent is already running in this conversation.");
			running = true;
			pool.remove(stop);
			try {
				await turn(await start(fixed));
			} finally {
				running = false;
				session = live?.agent.sessionId;
				if (live?.agent.alive) pool.add(stop);
			}
		},
		/** Start the process before the next turn. */
		async warm(fixed) {
			if (running) return;
			(await start(fixed)).warm();
			if (!running) pool.add(stop);
		},
		/** End the process. */
		async close() {
			pool.remove(stop);
			await stop();
		},
	};
}
