/** Workspace only. Never exposed to a downloaded module, regardless of its namespace. */
import type { Dispose, GuiHost, SessionScope } from "./index.ts";

export type GoalAction = "resume" | "pause" | "edit" | "clear" | "complete";
export interface BuiltinHost extends GuiHost {
	readonly goal?: { run(scope: SessionScope, action: GoalAction): Promise<void> };
	readonly planMode?: {
		useActive(scope: SessionScope): boolean | undefined;
		setActive(scope: SessionScope, active: boolean): Promise<void>;
	};
}
export interface BuiltinDefinition {
	readonly id: string;
	readonly extensionId?: string;
	readonly namespace?: string;
	readonly capabilities: readonly string[];
	load(): Promise<{ default: (host: BuiltinHost) => undefined | Dispose }>;
}
