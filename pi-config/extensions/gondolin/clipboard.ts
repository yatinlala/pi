import { constants } from "node:fs";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

/** Move Pi's own clipboard files into the guest. Never exposes the rest of the host's temporary directory. */
export async function importClipboardFiles(
	text: string,
	write: (guestPath: string, bytes: Buffer) => Promise<void>,
): Promise<string> {
	const temp = os.tmpdir().replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
	const pattern = new RegExp(`${temp}/pi-clipboard-[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}\\.(?:png|jpg|jpeg|gif|webp)(?![\\w./-])`, "g");
	for (const source of new Set(text.match(pattern))) {
		let bytes: Buffer;
		try {
			bytes = await fs.readFile(source, { flag: constants.O_RDONLY | constants.O_NOFOLLOW });
		} catch (error) {
			// Already imported, or a guest-only path in a later message.
			if ((error as NodeJS.ErrnoException).code === "ENOENT") continue;
			throw error;
		}
		const guest = `/tmp/${path.basename(source)}`;
		await write(guest, bytes);
		text = text.replaceAll(source, guest);
		await fs.unlink(source);
	}
	return text;
}
