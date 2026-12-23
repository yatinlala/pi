/**
 * Mouse pointer shapes (OSC 22), named as in the CSS `cursor` property. Terminals without support ignore them.
 *
 * Spec: https://sw.kovidgoyal.net/kitty/pointer-shapes/
 */

import { getGraphemeCellRange, sliceByColumn, stripTerminalSequences } from "./utils.ts";

export type TuiPointerShape = "default" | "text" | "pointer" | "grab" | "grabbing";

/** Gives the pointer back to the terminal. */
export const RESET_POINTER_SHAPE = "\x1b]22;\x1b\\";

export function formatPointerShape(shape: TuiPointerShape): string {
	return `\x1b]22;${shape}\x1b\\`;
}

/** Whether a column of a screen line is over text, counting the single spaces between words but not borders. */
export function isOverText(line: string, column: number): boolean {
	const plain = stripTerminalSequences(line);
	return isTextCell(plain, column) || (isTextCell(plain, column - 1) && isTextCell(plain, column + 1));
}

function isTextCell(plain: string, column: number): boolean {
	if (column < 0) return false;
	const range = getGraphemeCellRange(plain, column);
	if (!range) return false;
	const cell = sliceByColumn(plain, range.start, range.end - range.start, true);
	// Box drawing and block characters are borders, scrollbars and bars.
	return /[^\s\u2500-\u259f]/.test(cell);
}
