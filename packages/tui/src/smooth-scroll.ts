/**
 * Kitty's smooth scrolling protocol (OSC 2254): the terminal draws a rectangle of the screen shifted by a fraction of a
 * row and keeps the row that is partly scrolled out of it.
 *
 * Spec: https://github.com/kovidgoyal/kitty/blob/master/docs/smooth-scrolling-protocol.rst
 */

const REGION_ID = 1;

/** Asks for scrolling to absolute positions, which also restores a region the terminal reset by itself. */
export const SMOOTH_SCROLL_QUERY = "\x1b]2254;a=q:e=s:P=0\x1b\\";
export const REMOVE_SMOOTH_SCROLL_REGION = `\x1b]2254;a=r:i=${REGION_ID}\x1b\\`;

/** Whether absolute scrolling is supported, or undefined when `data` is not the reply to {@link SMOOTH_SCROLL_QUERY}. */
export function parseSmoothScrollReply(data: string): boolean | undefined {
	const match = /^\x1b\]2254;([^\x07\x1b]*)(?:\x07|\x1b\\)$/.exec(data);
	if (!match) return undefined;
	const keys = match[1]!.split(":");
	return keys.includes("a=q") && keys.includes("e=s") && keys.includes("P=0");
}

export interface SmoothScrollRect {
	x: number;
	y: number;
	width: number;
	height: number;
}

export interface SmoothScrollTarget {
	/** Zero-based screen cells of the region. */
	rect: SmoothScrollRect;
	cellHeight: number;
	/** Content row in the first row of the region. */
	row: number;
	/** Pixels the rows are drawn below (positive) or above (negative) their cells; less than a cell. */
	offset: number;
	/** The content row partly visible at the region's edge: above it for a positive offset, below for a negative one. */
	edgeLine: string;
}

export interface SmoothScrollUpdate {
	/** Commands to write before the frame's rows. */
	output: string;
	/** When present, write the edge row between output and this final scroll. */
	afterEdge?: string;
	/** Screen rows whose cells the commands changed, so the frame must write them: `[start, end)`. */
	dirtyStart: number;
	dirtyEnd: number;
}

/**
 * The terminal's state of one region, and the commands that bring it to a new position.
 *
 * The terminal picks the first row of a region from the direction of the last scroll: rounded up when scrolling
 * forward, down when scrolling backward. Several input events can end in one frame, so the direction between two frames
 * may differ from that of the last event. `update()` therefore moves to the row boundary next to the target first when
 * a plain scroll would end on the wrong row. At that boundary the edge row is inside the region and can be drawn.
 */
export class SmoothScrollRegion {
	private rect: SmoothScrollRect | undefined;
	private cellHeight = 0;
	private position = 0;
	private row = 0;
	private offset = 0;
	edgeLine = "";

	get active(): boolean {
		return this.rect !== undefined;
	}

	/** Remove the region; the rows are drawn unshifted again. */
	remove(): string {
		if (!this.rect) return "";
		this.rect = undefined;
		this.edgeLine = "";
		return REMOVE_SMOOTH_SCROLL_REGION;
	}

	/** Bring the region to `target`, defining it first when needed. */
	update(target: SmoothScrollTarget): SmoothScrollUpdate {
		const { rect, cellHeight, row, offset, edgeLine } = target;
		const position = row * cellHeight - offset;
		let output = "";
		let afterEdge: string | undefined;
		if (!this.rect || !sameRect(this.rect, rect) || this.cellHeight !== cellHeight) {
			// The cells stay as they are, so the frame's comparison with the previous screen still holds.
			this.rect = rect;
			this.cellHeight = cellHeight;
			this.position = row * cellHeight;
			this.row = row;
			this.offset = 0;
			output += `\x1b]2254;a=d:i=${REGION_ID}:x=${rect.x + 1}:y=${rect.y + 1}:w=${rect.width}:h=${rect.height}:P=${this.position}\x1b\\`;
		}

		const rowChanged = row !== this.row;
		const edgeKept =
			offset === 0 || (!rowChanged && Math.sign(offset) === Math.sign(this.offset) && edgeLine === this.edgeLine);
		let dirtyStart = rect.y;
		let dirtyEnd = rowChanged ? rect.y + rect.height : rect.y;
		if (!edgeKept || (offset !== 0 && this.rowAfterScrollTo(position) !== row)) {
			const above = offset > 0;
			const edgeRow = above ? rect.y : rect.y + rect.height - 1;
			output += scrollTo((above ? row - 1 : row + 1) * cellHeight);
			output += `\x1b[${edgeRow + 1};1H\x1b[2K`;
			afterEdge = scrollTo(position);
			// The edge line was written across the whole screen row, also outside the region.
			if (!rowChanged) {
				dirtyStart = edgeRow;
				dirtyEnd = edgeRow + 1;
			}
		} else if (position !== this.position) {
			output += scrollTo(position);
		}

		this.position = position;
		this.row = row;
		this.offset = offset;
		this.edgeLine = edgeLine;
		return { output, afterEdge, dirtyStart, dirtyEnd };
	}

	private rowAfterScrollTo(position: number): number {
		if (position === this.position) return this.row;
		const row = position / this.cellHeight;
		return position > this.position ? Math.ceil(row) : Math.floor(row);
	}
}

function scrollTo(position: number): string {
	return `\x1b]2254;a=s:i=${REGION_ID}:P=${position}\x1b\\`;
}

function sameRect(a: SmoothScrollRect, b: SmoothScrollRect): boolean {
	return a.x === b.x && a.y === b.y && a.width === b.width && a.height === b.height;
}
