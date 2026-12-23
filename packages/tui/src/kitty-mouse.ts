/**
 * Kitty's detailed mouse reports (private mode 5523): one format for all mouse events, with scroll deltas in pixels.
 *
 * Spec: https://github.com/kovidgoyal/kitty/blob/master/docs/misc-protocol.rst#detailed-reporting-of-mouse-events
 */

export const ENABLE_KITTY_MOUSE = "\x1b[?5523h";
export const DISABLE_KITTY_MOUSE = "\x1b[?5523l";
/** DECRQM query for the mode. The reply is read by {@link parseKittyMouseModeReport}. */
export const KITTY_MOUSE_QUERY = "\x1b[?5523$p";

export interface KittyPointerEvent {
	kind: "press" | "release" | "motion";
	/** Cell under the pointer, zero-based. */
	x: number;
	y: number;
	/** Pixels from the top of the screen's first row; negative above it. */
	pixelY: number;
	/** Button code as in SGR mouse reports (mode 1006): button, modifier bits, and 32 for motion. */
	sgrButton: number;
}

export interface KittyScrollEvent {
	kind: "scroll";
	/** Cell under the pointer, zero-based. */
	x: number;
	y: number;
	/** Modifier bits as in SGR mouse reports (mode 1006). */
	sgrModifiers: number;
	/** Vertical distance in `unit`, positive towards the end of the content. */
	delta: number;
	/** `click` is one wheel notch (may be fractional), `pixel` a terminal pixel. */
	unit: "click" | "pixel";
	/** The terminal's configured scroll multiplier, when it reports one. Not applied to `delta`. */
	multiplier: number | undefined;
	/** Whether this event starts a scroll gesture. */
	gestureStart: boolean;
}

/** `leave` is the pointer leaving the window. `ignored` is a valid report pi has no use for. */
export type KittyMouseEvent = KittyPointerEvent | KittyScrollEvent | { kind: "leave" } | { kind: "ignored" };

/** Whether the terminal supports the mode, or undefined when `data` is not the reply to {@link KITTY_MOUSE_QUERY}. */
export function parseKittyMouseModeReport(data: string): boolean | undefined {
	const match = /^\x1b\[\?5523;(\d+)\$y$/.exec(data);
	// 1 is set and 2 is reset; 0 is unknown, 3 and 4 cannot be changed.
	return match ? match[1] === "1" || match[1] === "2" : undefined;
}

/** Parse one report, or return undefined when `data` is not a detailed mouse report. */
export function parseKittyMouseEvent(data: string): KittyMouseEvent | undefined {
	const match = /^\x1b\[>([\d;:]+)M$/.exec(data);
	if (!match) return undefined;
	const params = match[1]!.split(";");
	// type:serial ; x ; y ; px ; py ; buttons ; mods ; t, then the parameters of the type. The serial is a sub-parameter.
	if (params.length < 8) return { kind: "ignored" };
	const x = magnitude(params[1]) - 1;
	const y = magnitude(params[2]) - 1;
	const pixelY = signed(params[4]);
	const sgrModifiers = toSgrModifiers(magnitude(params[6]));

	switch (magnitude(params[0])) {
		case 1:
		case 2: {
			const button = magnitude(params[8]);
			if (button < 1 || button > 3) return { kind: "ignored" };
			return {
				kind: magnitude(params[0]) === 1 ? "press" : "release",
				x,
				y,
				pixelY,
				sgrButton: (button - 1) | sgrModifiers,
			};
		}
		case 3: {
			const held = magnitude(params[5]);
			const button = (held & 1) !== 0 ? 0 : (held & 2) !== 0 ? 1 : (held & 4) !== 0 ? 2 : 3;
			return { kind: "motion", x, y, pixelY, sgrButton: button | 32 | sgrModifiers };
		}
		case 4: {
			const unit = magnitude(params[10]);
			if (unit !== 1 && unit !== 2) return { kind: "ignored" };
			const delta = signed(params[9]);
			const thousandths = Number.parseInt(params[10]?.split(":")[1] ?? "", 10);
			return {
				kind: "scroll",
				x,
				y,
				sgrModifiers,
				delta: unit === 1 ? delta / 120 : delta,
				unit: unit === 1 ? "click" : "pixel",
				multiplier: thousandths > 0 ? thousandths / 1000 : undefined,
				gestureStart: magnitude(params[12]) === 1,
			};
		}
		case 6:
			return { kind: "leave" };
		default:
			return { kind: "ignored" };
	}
}

function magnitude(param: string | undefined): number {
	const value = Number.parseInt(param ?? "", 10);
	return Number.isNaN(value) ? 0 : value;
}

/** Negative values are sent as their absolute value with the sub-parameter 1, since `-` is not valid in a CSI. */
function signed(param: string | undefined): number {
	const value = magnitude(param);
	return param?.split(":")[1] === "1" ? -value : value;
}

function toSgrModifiers(mods: number): number {
	const bits = Math.max(0, mods - 1);
	return ((bits & 1) !== 0 ? 4 : 0) | ((bits & 2) !== 0 ? 8 : 0) | ((bits & 4) !== 0 ? 16 : 0);
}
