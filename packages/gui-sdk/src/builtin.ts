/** Workspace only. Never exposed to a downloaded module, regardless of its namespace. */
import type { Dispose, GuiHost, SessionScope } from "./index.ts";

export type GoalAction = "resume" | "pause" | "edit" | "clear" | "complete";
export interface BuiltinHost extends GuiHost {
	/**
	 * Goal bar only: /goal actions send prompts as the user, so the host owns routing and deduplication.
	 * Keep private unless a public command API can require user consent and limit commands per session.
	 */
	readonly goal?: { run(scope: SessionScope, action: GoalAction): Promise<void> };
	/**
	 * Plan Mode toggle only: reads and changes the owner's backend-enforced tool policy (D50).
	 * Keep private until policy changes have explicit user authorization and a scoped public capability.
	 */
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
