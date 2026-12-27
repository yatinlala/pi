// Where host paths are in the guest.
import { realpathSync } from "node:fs";
import path from "node:path";
import { getAgentDir } from "@earendil-works/pi-coding-agent";

export const GUEST_WORKSPACE = "/workspace";
// Outside the host-backed workspace, so that no project gets these directories.
export const GUEST_CONFIG = "/pi-config";
export const GUEST_PI = "/opt/pi";

/** The host directory at GUEST_CONFIG. A linked extensions directory can be in a dotfiles checkout, with relative links. */
export const piConfigDir = () => path.dirname(realpathSync(path.join(getAgentDir(), "extensions")));

export function isInsideHostPath(root: string, value: string): boolean {
	const relativePath = path.relative(root, value);
	return relativePath === "" || (!relativePath.startsWith("..") && !path.isAbsolute(relativePath));
}

export function toGuestPath(localCwd: string, inputPath: string): string {
	const target = inputPath.trim().replace(/^@/, "");
	const isHostPath = path.isAbsolute(target) && isInsideHostPath(localCwd, target);
	return path.resolve(GUEST_WORKSPACE, isHostPath ? path.relative(localCwd, target) : target);
}
