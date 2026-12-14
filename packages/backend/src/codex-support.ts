import type { SandboxSupport } from "@argon/shared";
import { sandboxSupport } from "./sandbox-policy.ts";

// Windows matches Codex restricted-token confinement: writes are restricted, network is not isolated.
export function supportsCodexTools(support?: SandboxSupport, platform: string = process.platform): boolean {
	if (platform === "win32") return support?.supported === true && support.mechanism === "windows-acl";
	return Boolean(
		support?.supported &&
			((platform === "darwin" && support.mechanism === "seatbelt") ||
				(platform === "linux" && support.mechanism === "bwrap")) &&
			support.networkIsolation === true,
	);
}

export const CODEX_TOOLS_SUPPORTED = supportsCodexTools(sandboxSupport());
