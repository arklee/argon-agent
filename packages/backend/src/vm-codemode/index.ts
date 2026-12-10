import type { InlineExtension } from "@earendil-works/pi-coding-agent";
import { registerCodexVmDialect } from "./dialects/codex-vm.ts";
import { registerPtcDialect } from "./dialects/ptc.ts";
import { VmEngine } from "./engine.ts";

export const VM_CODEMODE_TOOLS = ["exec", "wait", "run_code"] as const;

export interface VmCodemodeControls {
	setTimersPaused(paused: boolean): void;
	abortActive(reason?: string): void;
}

export interface VmCodemodeHooks {
	onEngineReady?: (controls: VmCodemodeControls) => (() => void) | undefined;
}

/**
 * Built-in inline extension providing the unified Node VM codemode dialects (`codex_vm` and `ptc`).
 * One `VmEngine` is owned per session and reset when the dialect or state retention setting changes.
 */
export function createVmCodemodeExtension(
	getMode: () => string,
	hooks?: VmCodemodeHooks,
	getStateMode: () => "persistent" | "per-call" | undefined = () => undefined,
): InlineExtension {
	return {
		name: "vm-codemode",
		builtin: true,
		replaceable: true,
		factory(pi) {
			const engine = new VmEngine();
			const cleanupHooks = hooks?.onEngineReady?.({
				setTimersPaused: (paused) => engine.setTimersPaused(paused),
				abortActive: (reason) => engine.abortActive(reason),
			});
			// Read the mode lazily: the factory runs while the session is still being built, before the
			// caller's config getter is usable (calling it here threw a TDZ ReferenceError and the
			// extension failed to load).
			let lastMode: string | undefined;

			pi.on("before_agent_start", async () => {
				const currentMode = `${getMode()}:${getStateMode() ?? "persistent"}`;
				if (lastMode !== undefined && currentMode !== lastMode) await engine.reset();
				lastMode = currentMode;
			});

			pi.on("session_shutdown", async () => {
				cleanupHooks?.();
				await engine.dispose();
			});

			const stateMode = () => (getStateMode() === "per-call" ? "stateless" : "scoped-repl");
			registerCodexVmDialect(pi, engine, stateMode);
			registerPtcDialect(pi, engine, stateMode);
		},
	};
}
