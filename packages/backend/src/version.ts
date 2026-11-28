/** Shared by configuration and the CLI without loading the agent SDK. */
declare const __ARGON_VERSION__: string;
export const ARGON_VERSION = typeof __ARGON_VERSION__ === "undefined" ? "dev" : __ARGON_VERSION__;
