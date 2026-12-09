import type { InlineExtension } from "@earendil-works/pi-coding-agent";
import { registerCodexVmDialect } from "./dialects/codex-vm.ts";
import { registerPtcDialect } from "./dialects/ptc.ts";
import { VmEngine } from "./engine.ts";

export const VM_CODEMODE_TOOLS = ["exec", "wait", "run_code"] as const;

/**
 * Built-in inline extension providing the unified Node VM codemode dialects (`codex_vm` and `ptc`).
 * One `VmEngine` is owned per session and reset if the user switches between `codex_vm` and `ptc`.
 */
export function createVmCodemodeExtension(getMode: () => string): InlineExtension {
	return {
		name: "vm-codemode",
		builtin: true,
		replaceable: true,
		factory(pi) {
			const engine = new VmEngine();
			// Read the mode lazily: the factory runs while the session is still being built, before the
			// caller's config getter is usable (calling it here threw a TDZ ReferenceError and the
			// extension failed to load).
			let lastMode: string | undefined;

			pi.on("before_agent_start", async () => {
				const currentMode = getMode();
				if (lastMode !== undefined && currentMode !== lastMode) await engine.reset();
				lastMode = currentMode;
			});

			pi.on("session_shutdown", async () => {
				await engine.dispose();
			});

			registerCodexVmDialect(pi, engine);
			registerPtcDialect(pi, engine);
		},
	};
}
