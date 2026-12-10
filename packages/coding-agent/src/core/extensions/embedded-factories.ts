import type { ExtensionFactory } from "./types.ts";

// The local AOT build replaces this module in dist after the upstream build.
export const embeddedFactories: ReadonlyMap<string, ExtensionFactory> = new Map();
