// Show several live Pi sessions in one terminal. Every tab keeps its own InteractiveMode, editor and scroll position.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
	type AgentSessionRuntime,
	type ExtensionAPI,
	type ExtensionContext,
	getAgentDir,
	InteractiveMode,
} from "@earendil-works/pi-coding-agent";
import { type Component, type KeyId, ProcessTerminal, type TuiAltScreen, truncateToWidth, VStack } from "@earendil-works/pi-tui";

// Pi has no public API for these. Keep every private access in this file.
type ModeInternals = { ui: TuiAltScreen; shutdown(): Promise<void>; unregisterSignalHandlers(): void };
type TuiInternals = { layoutRoot?: Component };

type Tab = {
	label: () => string;
	busy: () => boolean;
	unread: boolean;
	tui: TuiAltScreen;
	/** The layout below the strip, while the strip is mounted. */
	root?: Component;
	/** Set for every tab except main. */
	child?: { id: string; mode: InteractiveMode; terminal: TabTerminal; runtime: AgentSessionRuntime; closed: boolean };
};

/** A hidden tab must not touch the terminal of the visible one. */
class TabTerminal extends ProcessTerminal {
	visible = false;
	override write(data: string) {
		if (this.visible) super.write(data);
	}
	override showCursor() {
		if (this.visible) super.showCursor();
	}
	override setProgress(active: boolean) {
		if (this.visible) super.setProgress(active);
	}
	override stop() {
		if (this.visible) super.stop();
	}
	/** The window title stays the main session's. */
	override setTitle() {}
}

export function createTabs() {
	let mainContext: ExtensionContext | undefined;
	let main: Tab | undefined;
	let active: Tab | undefined;
	const children = new Map<string, Tab>();
	const all = () => (main ? [main, ...children.values()] : []);

	const strip = (ctx: ExtensionContext): Component => ({
		invalidate() {},
		render(width) {
			const { theme } = ctx.ui;
			const labels = all().map((tab) => {
				const text = tab.label() + (tab.busy() ? " …" : tab.unread ? " •" : "");
				return tab === active ? theme.fg("accent", `[${text}]`) : theme.fg(tab.unread ? "text" : "dim", ` ${text} `);
			});
			return [truncateToWidth(` ${labels.join(" ")}`, width), ""];
		},
	});

	function mount(tab: Tab) {
		const { layoutRoot } = tab.tui as unknown as TuiInternals;
		if (!mainContext || !layoutRoot) throw new Error("Tabs require fullscreen mode. Change it in /settings.");
		// Pi installs a new root when the user changes the TUI mode.
		if (tab.root && layoutRoot instanceof Mounted) return;
		tab.root = layoutRoot;
		tab.tui.setLayoutRoot(
			new Mounted([
				{ component: strip(mainContext), basis: 2 },
				{ component: layoutRoot, basis: 0, grow: 1, minSize: 1 },
			]),
		);
	}

	function hide(tab: Tab) {
		tab.tui.stop({ preserveScreen: true });
		if (tab.child) tab.child.terminal.visible = false;
	}

	function show(tab: Tab) {
		active = tab;
		tab.unread = false;
		if (tab.child) tab.child.terminal.visible = true;
		mount(tab);
		tab.tui.start();
		tab.tui.invalidate();
		// Updates that arrived while stopped only reach the screen with a forced render.
		tab.tui.requestRender(true);
	}

	function select(tab: Tab) {
		if (tab === active) return;
		if (active) hide(active);
		show(tab);
	}

	function unmountMain() {
		if (main?.root && (main.tui as unknown as TuiInternals).layoutRoot instanceof Mounted) {
			main.tui.setLayoutRoot(main.root);
		}
		main = undefined;
		active = undefined;
	}

	async function close(id: string) {
		const tab = children.get(id);
		if (!tab?.child) return;
		children.delete(id);
		tab.child.closed = true;
		// stop() releases the view's listeners and timers. shutdown() would exit the process.
		tab.child.mode.stop("resume-hint");
		tab.child.terminal.visible = false;
		if (active === tab && main) show(main);
		if (!children.size) unmountMain();
		await tab.child.runtime.dispose();
	}

	function quit() {
		if (main) select(main);
		// Main's own shutdown disposes the tabs and the VM.
		mainContext?.abort();
		mainContext?.shutdown();
	}

	/** Mark a hidden tab that needs the user, or repaint the strip after a state change. */
	function update(id?: string, unread = false) {
		const tab = id === undefined ? main : children.get(id);
		if (tab && tab !== active && unread) tab.unread = true;
		active?.tui.requestRender();
	}

	return {
		has: (id: string) => children.has(id),
		update,
		close,
		/** Switch to main without stopping any work. */
		detach() {
			if (main) select(main);
		},
		select(id: string) {
			const tab = children.get(id);
			if (tab) select(tab);
		},
		async open(ctx: ExtensionContext, id: string, runtime: AgentSessionRuntime, label: () => string) {
			mainContext = ctx;
			if (!main) {
				let tui: TuiAltScreen | undefined;
				ctx.ui.setWidget("tabs", (ui) => {
					tui = ui as TuiAltScreen;
					return { render: () => [], invalidate() {} };
				});
				ctx.ui.setWidget("tabs", undefined);
				if (tui?.mode !== "fullscreen") throw new Error("Tabs require fullscreen mode. Change it in /settings.");
				main = { label: () => "Pi · main", busy: () => !ctx.isIdle(), unread: false, tui };
				active = main;
			}
			const terminal = new TabTerminal();
			const mode = new InteractiveMode(runtime, { tuiMode: "fullscreen", terminal });
			const internals = mode as unknown as ModeInternals;
			const child = { id, mode, terminal, runtime, closed: false };
			const tab: Tab = { label, busy: () => !runtime.session.isIdle, unread: false, tui: internals.ui, child };
			// Ctrl+C, Ctrl+D and /quit end the whole program through main.
			internals.shutdown = async () => quit();
			if (active) hide(active);
			children.set(id, tab);
			active = tab;
			terminal.visible = true;
			try {
				const ready = mode.init();
				// Main keeps the process signals. Two handlers would race to exit.
				internals.unregisterSignalHandlers();
				mount(tab);
				await ready;
			} catch (error) {
				await close(id);
				throw error;
			}
			// InteractiveMode.run() never returns. This loop ends with the tab.
			void (async () => {
				while (!child.closed) {
					const text = await mode.getUserInput();
					await runtime.session.prompt(text).catch((error: Error) => mode.showError(error.message));
				}
			})();
		},
		async closeAll() {
			await Promise.all([...children.keys()].map(close));
		},
		/** Add the tab shortcuts to one tab's session. */
		bindKeys(pi: ExtensionAPI) {
			const move = (step: number) => {
				const tabs = all();
				const next = tabs[(tabs.indexOf(active!) + step + tabs.length) % tabs.length];
				if (next) select(next);
			};
			// H and L in the Vim editor's Normal mode.
			pi.events.on("tab:move", (step) => move(step as number));
			for (const [action, fallback, step] of [
				["gondolin.tab.next", "alt+j", 1],
				["gondolin.tab.previous", "alt+k", -1],
			] as const) {
				for (const key of configuredKeys(action, fallback)) {
					pi.registerShortcut(key, {
						description: `${step > 0 ? "Next" : "Previous"} tab`,
						handler: () => move(step),
					});
				}
			}
		},
	};
}
export type Tabs = ReturnType<typeof createTabs>;

/** Marks the layout that already has the tab strip. */
class Mounted extends VStack {}

/** Pi ignores unknown names in keybindings.json, so extensions can keep theirs there. */
function configuredKeys(action: string, fallback: KeyId): KeyId[] {
	let config: Record<string, KeyId | KeyId[] | undefined> = {};
	try {
		config = JSON.parse(readFileSync(join(getAgentDir(), "keybindings.json"), "utf8"));
	} catch {
		// Pi itself reports an invalid file.
	}
	return [config[action] ?? fallback].flat();
}
