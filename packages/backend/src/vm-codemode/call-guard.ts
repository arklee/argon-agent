import type { InlineExtension } from "@earendil-works/pi-coding-agent";
import { activeVmEntryTools } from "./active.ts";
import { sanitizeJsIdentifier } from "./sdk-declarations.ts";

export function createVmCallGuardExtension(): InlineExtension {
	// Keep this inline: pi loads built-in resources after inline permission extensions.
	return {
		name: "argon-vm-call-guard",
		hidden: true,
		factory(pi) {
			pi.on("tool_call", (event) => {
				if (event.parentToolCallId !== undefined) return;
				const entries = activeVmEntryTools(pi);
				if (entries.length === 0 || entries.includes(event.toolName)) return;
				// Registry order puts the execution entry before its companion wait tool.
				const entry = entries[0]!;
				const name = event.toolName;
				return {
					block: true,
					reason:
						name === "codemode" || name === "tool_search"
							? `\`${name}\` is not available in this mode. Use \`${entry}\` and look tools up with \`ALL_TOOLS\`.`
							: `\`${name}\` is not a top-level tool in this mode. Call it from \`${entry}\` as \`tools.${sanitizeJsIdentifier(name)}(...)\`.`,
				};
			});
		},
	};
}
