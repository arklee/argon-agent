import type { BuiltinHost } from "@argon/gui-sdk/builtin";
import { useApp } from "@/stores/app";
import { GuiError } from "../runtime/lifecycle";
import { asGuiError, type Bindings } from "./bindings";

/** Only the local catalog is eligible for these two narrow services. */
export function builtinServices(id: string, bindings: Bindings): Pick<BuiltinHost, "goal" | "planMode"> {
	if (id === "goal")
		return {
			goal: {
				async run(scope, action) {
					if (!["resume", "pause", "edit", "clear", "complete"].includes(action)) throw new GuiError("invalid");
					const sessionId = bindings.requireWritable(scope);
					// sendPrompt already notifies before rethrowing. Only preflight failures should reach the Goal bar.
					await useApp
						.getState()
						.sendPrompt(`/goal ${action}`, undefined, undefined, sessionId)
						.catch(() => {});
				},
			},
		};
	if (id === "plan-mode")
		return {
			planMode: {
				useActive(scope) {
					const sessionId = bindings.ownerId(scope);
					return useApp((s) => s.sessionStates[sessionId]?.planMode?.active);
				},
				async setActive(scope, active) {
					if (typeof active !== "boolean") throw new GuiError("invalid");
					const sessionId = bindings.requireWritable(scope);
					if (!useApp.getState().sessionStates[sessionId]?.planMode) throw new GuiError("unavailable");
					try {
						await bindings.client.request("sessions.setPlanMode", { sessionId, active });
					} catch (error) {
						throw asGuiError(error);
					}
				},
			},
		};
	return {};
}
