import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

type UsageWindow = {
  used_percent: number;
  limit_window_seconds: number;
  reset_at: number;
};

export default function (pi: ExtensionAPI) {
  pi.registerCommand("usage", {
    description: "Show Codex subscription usage and reset times",
    handler: async (_args, ctx) => {
      const resolved = await ctx.modelRegistry.getProviderAuth("openai-codex");
      const token = resolved?.auth.apiKey;
      const payload = token?.split(".")[1];
      if (!token || !payload) throw new Error("Log in to OpenAI Codex with /login first.");
      const accountId = JSON.parse(Buffer.from(payload, "base64url").toString("utf8"))
        ["https://api.openai.com/auth"]?.chatgpt_account_id;
      if (typeof accountId !== "string" || !accountId) {
        throw new Error("Pi's OpenAI Codex login does not contain a ChatGPT account ID.");
      }

      // Same read-only endpoint the Codex CLI uses for account rate limits.
      const response = await fetch("https://chatgpt.com/backend-api/wham/usage", {
        headers: { Authorization: `Bearer ${token}`, "ChatGPT-Account-Id": accountId },
        redirect: "error",
        signal: AbortSignal.timeout(10_000),
      });
      if (!response.ok) throw new Error(`Codex usage request failed (HTTP ${response.status}).`);
      const usage = await response.json() as {
        rate_limit?: { primary_window?: UsageWindow; secondary_window?: UsageWindow } | null;
      };
      if (!("rate_limit" in usage)) throw new Error("Unexpected Codex usage response.");
      const windows = [usage.rate_limit?.primary_window, usage.rate_limit?.secondary_window];
      const lines = ["Codex subscription"];
      for (const window of windows) {
        if (!window) continue;
        const { used_percent, limit_window_seconds, reset_at } = window;
        if (![used_percent, limit_window_seconds, reset_at].every(Number.isFinite)) {
          throw new Error("Unexpected Codex usage window.");
        }
        const label = limit_window_seconds === 604800 ? "Weekly" : `${limit_window_seconds / 3600}-hour`;
        const reset = new Date(reset_at * 1000).toLocaleString(undefined, {
          weekday: "short", hour: "numeric", minute: "2-digit", timeZoneName: "short",
        });
        lines.push(`${label}: ${used_percent}% used · resets ${reset}`);
      }
      if (lines.length === 1) lines.push("No usage windows reported for this account.");
      ctx.ui.notify(lines.join("\n"), "info");
    },
  });
}
