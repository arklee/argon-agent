import type { SandboxSupport } from "@argon/shared";
import { sandboxSupport } from "./sandbox-policy.ts";

// Proxy environment variables alone cannot confine long-lived commands.
export function supportsCodexTools(support?: SandboxSupport, platform: string = process.platform): boolean {
	return Boolean(
		support?.supported &&
			((platform === "darwin" && support.mechanism === "seatbelt") ||
				(platform === "linux" && support.mechanism === "bwrap")) &&
			support.networkIsolation === true,
	);
}

export const CODEX_TOOLS_SUPPORTED = supportsCodexTools(sandboxSupport());
