/** The scrollbar thumb as a Kitty graphics image, so that it moves by pixels instead of by rows. */

import { deflateSync } from "node:zlib";
import { allocateImageId, deleteKittyImage } from "./terminal-image.ts";

export interface RgbTriple {
	r: number;
	g: number;
	b: number;
}

export interface ScrollThumbPlacement {
	/** Zero-based screen cell of the track's first row. */
	column: number;
	trackTop: number;
	/** Pixels from the top of the track. */
	top: number;
	height: number;
	cellWidth: number;
	cellHeight: number;
	color: RgbTriple;
	/** Drawn wider while hovered or dragged. */
	active: boolean;
}

const WIDTH_FRACTION = 0.4;
const ACTIVE_WIDTH_FRACTION = 0.8;

/** Uploads the thumb when its look changes and moves it otherwise. */
export class ScrollThumbImage {
	private readonly imageId = allocateImageId();
	private uploaded: ScrollThumbPlacement | undefined;
	private placed: ScrollThumbPlacement | undefined;

	/** The commands that show the thumb at `next`, empty when it is there already. Moves the cursor. */
	show(next: ScrollThumbPlacement): string {
		let output = "";
		if (!this.uploaded || !sameLook(this.uploaded, next)) {
			output += this.upload(next);
			this.uploaded = next;
			this.placed = undefined;
		}
		if (this.placed && samePosition(this.placed, next)) return output;
		this.placed = next;
		const row = next.trackTop + Math.floor(next.top / next.cellHeight);
		// The same placement id moves the thumb instead of adding a second one.
		return `${output}\x1b[${row + 1};${next.column + 1}H\x1b_Ga=p,i=${this.imageId},p=1,Y=${next.top % next.cellHeight},C=1,q=2\x1b\\`;
	}

	/** Take the thumb off the screen and free it. */
	remove(): string {
		if (!this.uploaded) return "";
		this.forgetImage();
		return deleteKittyImage(this.imageId);
	}

	/** Call after deleting all placements: the thumb must be placed again. */
	forgetPlacement(): void {
		this.placed = undefined;
	}

	/** Call after clearing the screen, which may free the image. */
	forgetImage(): void {
		this.uploaded = undefined;
		this.placed = undefined;
	}

	private upload(look: ScrollThumbPlacement): string {
		const pixels = renderThumb(look);
		// Equal rows compress to a few hundred bytes, below the 4096 bytes of one graphics command.
		const data = deflateSync(pixels).toString("base64");
		return `\x1b_Ga=t,i=${this.imageId},f=32,s=${look.cellWidth},v=${look.height},o=z,q=2;${data}\x1b\\`;
	}
}

/** The color a style function gives its text, when it is a 24-bit color. */
export function getStyleRgb(style: (text: string) => string): RgbTriple | undefined {
	const match = /\x1b\[(?:[\d;]*;)?38;2;(\d+);(\d+);(\d+)m/.exec(style("x"));
	return match ? { r: Number(match[1]), g: Number(match[2]), b: Number(match[3]) } : undefined;
}

/** RGBA pixels of a vertical bar with round ends, centered in the cell's width. */
function renderThumb({ cellWidth, height, color, active }: ScrollThumbPlacement): Buffer {
	const pixels = Buffer.alloc(cellWidth * height * 4);
	const wanted = Math.max(2, Math.round(cellWidth * (active ? ACTIVE_WIDTH_FRACTION : WIDTH_FRACTION)));
	// Centered with sharp sides only when the same number of pixels is left on each side.
	const barWidth = (cellWidth - wanted) % 2 === 0 ? wanted : wanted + 1;
	const radius = Math.min(barWidth, height) / 2;
	for (let row = 0; row < height; row++) {
		const y = row + 0.5;
		// Distance beyond the straight part of the bar, which is where the round ends begin.
		const beyond = Math.max(0, radius - y, y - (height - radius));
		for (let column = 0; column < cellWidth; column++) {
			const distance = Math.hypot(column + 0.5 - cellWidth / 2, beyond);
			// A pixel at the edge is as opaque as the share of it the bar covers.
			const alpha = Math.max(0, Math.min(1, radius + 0.5 - distance));
			pixels.set([color.r, color.g, color.b, Math.round(alpha * 255)], (row * cellWidth + column) * 4);
		}
	}
	return pixels;
}

function sameLook(a: ScrollThumbPlacement, b: ScrollThumbPlacement): boolean {
	return (
		a.height === b.height &&
		a.cellWidth === b.cellWidth &&
		a.active === b.active &&
		a.color.r === b.color.r &&
		a.color.g === b.color.g &&
		a.color.b === b.color.b
	);
}

function samePosition(a: ScrollThumbPlacement, b: ScrollThumbPlacement): boolean {
	return a.column === b.column && a.trackTop === b.trackTop && a.top === b.top && a.cellHeight === b.cellHeight;
}
