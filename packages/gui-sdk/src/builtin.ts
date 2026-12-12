/** Workspace only. Never exposed to a downloaded module, regardless of its namespace. */
import type { Dispose, GuiHost } from "./index.ts";

export type BuiltinHost = GuiHost;
export interface BuiltinDefinition {
	readonly id: string;
	readonly extensionId?: string;
	readonly namespace?: string;
	readonly capabilities: readonly string[];
	load(): Promise<{ default: (host: BuiltinHost) => undefined | Dispose }>;
}
