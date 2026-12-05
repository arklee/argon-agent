import { Bot, FileText, GitBranch, GitFork, Loader2, Plug, SquareTerminal } from "lucide-react";
import { FilesTab } from "@/components/FilePanel";
import { GitTab } from "@/components/GitTab";
import { PlanApprovalCard } from "@/components/PlanApprovalCard";
import { PlanModeToggle } from "@/components/PlanModeToggle";
import { SessionTreeTab } from "@/components/SessionTreeView";
import { SubagentsTab, useSessionSubagentsSummary } from "@/components/SubagentsPanel";
import { McpSection } from "@/components/settings/McpSection";
import { SubagentsSection } from "@/components/settings/SubagentsSection";
import { TerminalTab } from "@/components/TerminalTab";
import { TodoBar } from "@/components/TodoBar";
import { registerSlot } from "./registry";

/**
 * Built-in features registered into the GUI slots (decisions D28). They use the same slots an extension would,
 * owned by the built-in extension or backend capability they depend on.
 */

function SubagentsBadge() {
	const { activeCount, totalCount } = useSessionSubagentsSummary();
	if (totalCount === 0) return null;
	return (
		<span className="ml-0.5 inline-flex items-center gap-1 rounded-full bg-background/80 px-1.5 py-0.25 text-[11px] tabular-nums text-muted-foreground">
			{activeCount > 0 && <Loader2 className="size-2.5 animate-spin text-primary" />}
			{activeCount > 0 ? `${activeCount}/${totalCount}` : totalCount}
		</span>
	);
}

let registered = false;

/** Registers the built-in entries once. */
export function registerBuiltinSlots(): void {
	if (registered) return;
	registered = true;

	registerSlot("sidePanel.tab", {
		id: "files",
		order: 10,
		icon: FileText,
		title: (t) => t("sidePanel.files"),
		component: FilesTab,
	});
	registerSlot("sidePanel.tab", {
		id: "git",
		order: 20,
		owner: { capability: "git" },
		icon: GitBranch,
		title: (t) => t("sidePanel.git"),
		component: GitTab,
	});
	registerSlot("sidePanel.tab", {
		id: "terminal",
		order: 30,
		owner: { capability: "terminal" },
		icon: SquareTerminal,
		title: (t) => t("sidePanel.terminal"),
		component: TerminalTab,
	});
	registerSlot("sidePanel.tab", {
		id: "subagents",
		order: 40,
		owner: { capability: "subagents", extension: "builtin:subagent" },
		icon: Bot,
		title: (t) => t("sidePanel.subagents"),
		component: SubagentsTab,
		badge: SubagentsBadge,
	});
	registerSlot("sidePanel.tab", {
		id: "tree",
		order: 50,
		owner: { capability: "sessions.tree" },
		icon: GitFork,
		title: (t) => t("sidePanel.tree"),
		component: SessionTreeTab,
	});

	// Settings: orders interleave with the dialog's fixed sections and pick the sidebar group (see SettingsDialog).
	registerSlot("settings.section", {
		id: "mcp",
		order: 75,
		owner: { extension: "builtin:mcp" },
		icon: Plug,
		title: (t) => t("settings.mcp.title"),
		description: (t) => t("settings.mcp.description"),
		component: McpSection,
	});
	registerSlot("settings.section", {
		id: "subagents",
		order: 65,
		owner: { capability: "subagents", extension: "builtin:subagent" },
		icon: Bot,
		title: (t) => t("settings.subagents.title"),
		description: (t) => t("settings.subagents.description"),
		component: SubagentsSection,
	});
	registerSlot("composer.status", {
		id: "plan-approval",
		order: 5,
		owner: { extension: "builtin:plan-mode" },
		component: PlanApprovalCard,
	});
	registerSlot("composer.status", {
		id: "todo",
		order: 10,
		owner: { extension: "builtin:todo" },
		component: TodoBar,
	});
	registerSlot("composer.action", {
		id: "plan-mode",
		order: 10,
		owner: { extension: "builtin:plan-mode" },
		component: PlanModeToggle,
	});
}
