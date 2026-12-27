import type { ExtensionFactory } from "./types.ts";

// The local AOT build replaces this module in dist after the upstream build.
export const embeddedFactories: ReadonlyMap<string, ExtensionFactory> = new Map();
/** `fingerprintExtensions` of the directory that the factories were built from. */
export const embeddedFingerprint: string = "";
