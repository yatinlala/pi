// Make the transcript look the same with every model, and show what the user typed as it was typed.
import { pathToFileURL } from "node:url";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

/** Text in which `*` and `_` are no emphasis: escapes, code, math, URLs, and the bullet of a list. */
const VERBATIM = /\\[\\*_]|```[^]*?(?:```|(?![^]))|`[^`\n]+`|\$[^$\n]+\$|\\\([^\n]*?\\\)|\S*:\/\/\S*|^(?: {4}|\t).*$|^ {0,3}\*(?=\s)/gm;
/** Every `*`, and each `_` at the edge of a word. Inside one, as in snake_case, it is already literal. */
const EMPHASIS = /\*|(?<![\p{L}\p{N}])_+|_+(?![\p{L}\p{N}])/gu;

/** Show `7*6*1001` and `__init__` as typed. Pi shows the backslash of an escape, but not the marks around math. */
export function literal(markdown: string): string {
	let end = 0;
	let result = "";
	const plain = (text: string) => text.replace(EMPHASIS, (marks) => [...marks].map((mark) => `\\(${mark === "_" ? "\\_" : mark}\\)`).join(""));
	for (const match of markdown.matchAll(VERBATIM)) {
		result += plain(markdown.slice(end, match.index)) + match[0];
		end = match.index + match[0].length;
	}
	return result + plain(markdown.slice(end));
}

export default function (pi: ExtensionAPI) {
	const project = pathToFileURL(process.cwd()).href;
	// Without a label, hidden thinking takes no space. Only some models send their thoughts.
	pi.on("session_start", (_event, ctx) => ctx.ui.setHiddenThinkingLabel(""));
	// Agents in the guest link to its /workspace, which is the current directory on the host.
	const local = (markdown: string) => markdown.replaceAll(/(?:file:\/\/|(?<=\]\())\/workspace(?=[/)#\s>]|$)/g, () => project);
	// Pi keeps one transformer for each extension.
	pi.registerMarkdownTransformer((markdown, { messageType }) => (messageType === "user" ? literal(markdown) : local(markdown)), {
		messageTypes: ["user", "assistant", "assistant-thinking", "custom"],
	});
}
