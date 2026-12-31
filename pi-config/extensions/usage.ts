// Show in the footer how much of the current model's subscription is used, for example "Used: 5h 12% week 40%".
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { agyLimits } from "./gondolin/agy.ts";

const WEEK = 604_800;
/** `used` is a percentage and `seconds` the length of the window. */
type Limit = { used: number; seconds: number };

export default function (pi: ExtensionAPI) {
	const limits = new Map<string, Limit[]>();
	let context: ExtensionContext | undefined;

	function show() {
		if (!context) return;
		const { theme } = context.ui;
		const parts = (limits.get(context.model?.provider ?? "") ?? []).map(({ used, seconds }) => {
			const text = `${seconds === WEEK ? "week" : `${seconds / 3600}h`} ${Math.round(used)}%`;
			return theme.fg(used > 80 ? "muted" : "dim", text);
		});
		context.ui.setStatus("usage", parts.length ? [theme.fg("dim", "Used:"), ...parts].join(" ") : undefined);
	}

	async function refresh(ctx: ExtensionContext) {
		context = ctx;
		show();
		const provider = ctx.model?.provider;
		const found = provider === "openai-codex" ? await codexLimits(ctx) : provider === "antigravity" ? await agyLimits() : undefined;
		// The session may have ended or changed its model meanwhile.
		if (!found || context !== ctx) return;
		limits.set(provider!, found);
		show();
	}
	// Nothing waits for the request. The footer keeps the last known usage when it fails.
	const update = (_event: unknown, ctx: ExtensionContext) => void refresh(ctx).catch(() => {});

	pi.on("session_start", update);
	pi.on("model_select", update);
	// A run can take hours, so waiting for it to settle would leave the footer out of date.
	pi.on("turn_end", update);
	pi.on("session_shutdown", () => {
		context = undefined;
	});
	// Claude's token cannot ask for its usage, but every reply reports it. The Gondolin extension sees the replies.
	pi.events.on("claude:reply", (headers) => {
		const found = [["5h", 5 * 3600], ["7d", WEEK]].flatMap(([name, seconds]) => {
			const used = (headers as Headers).get(`anthropic-ratelimit-unified-${name}-utilization`);
			return used ? [{ used: Number(used) * 100, seconds: Number(seconds) }] : [];
		});
		if (!found.length) return;
		limits.set("claude-code", found);
		show();
	});
}

type CodexWindow = { used_percent: number; limit_window_seconds: number } | null;

/** Asks the read-only endpoint that the Codex CLI uses. */
async function codexLimits(ctx: ExtensionContext): Promise<Limit[] | undefined> {
	const token = (await ctx.modelRegistry.getProviderAuth("openai-codex"))?.auth.apiKey;
	if (!token) return;
	const claims = JSON.parse(Buffer.from(token.split(".")[1] ?? "", "base64url").toString());
	const response = await fetch("https://chatgpt.com/backend-api/wham/usage", {
		headers: {
			Authorization: `Bearer ${token}`,
			"ChatGPT-Account-Id": claims["https://api.openai.com/auth"].chatgpt_account_id,
		},
		redirect: "error",
		signal: AbortSignal.timeout(10_000),
	});
	if (!response.ok) return;
	const { rate_limit } = (await response.json()) as {
		rate_limit?: { primary_window?: CodexWindow; secondary_window?: CodexWindow } | null;
	};
	return [rate_limit?.primary_window, rate_limit?.secondary_window]
		.flatMap((window) => (window ? [{ used: window.used_percent, seconds: window.limit_window_seconds }] : []))
		.sort((a, b) => a.seconds - b.seconds);
}
