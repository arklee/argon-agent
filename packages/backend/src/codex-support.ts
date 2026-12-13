import type { SandboxSupport } from "@argon/shared";
import { sandboxSupport } from "./sandbox-policy.ts";

// Proxy environment variables alone cannot confine long-lived commands.
export function supportsCodexTools(support: SandboxSupport, platform: string = process.platform): boolean {
	return (
		platform === "darwin" && support.supported && support.mechanism === "seatbelt" && support.networkIsolation === true
	);
}

export const CODEX_TOOLS_SUPPORTED = process.platform === "darwin" && supportsCodexTools(sandboxSupport());
