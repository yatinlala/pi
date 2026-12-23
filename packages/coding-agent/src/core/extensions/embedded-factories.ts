import type { ExtensionFactory } from "./types.ts";

export interface EmbeddedExtension {
	factory: ExtensionFactory;
	/** `fingerprintExtension` of the source the factory was built from. */
	fingerprint: string;
}

// The local AOT build replaces this module in dist after the upstream build.
export const embeddedFactories: ReadonlyMap<string, EmbeddedExtension> = new Map();
