import type { InlineExtension } from "@earendil-works/pi-coding-agent";
import { activeVmEntryTools } from "./active.ts";

// pi exports this only from its internal MCP module, not its public package entry point.
const MCP_SERVERS_SECTION = "mcp_servers";

export function createVmPromptGuardExtension(): InlineExtension {
	return {
		name: "argon-vm-prompt-guard",
		builtin: true,
		hidden: true,
		factory(pi) {
			pi.on("before_agent_start", (event) => {
				if (activeVmEntryTools(pi).length === 0) return;
				delete event.systemPromptOptions.sections.codemode;
				delete event.systemPromptOptions.sections[MCP_SERVERS_SECTION];
			});
		},
	};
}
