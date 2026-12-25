// Limit how many idle agent processes stay in a guest, because it has little memory and no swap.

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
