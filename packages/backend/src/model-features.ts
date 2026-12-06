import type { ModelFeatureInfo } from "@argon/shared";

export const MODEL_FEATURES: readonly ModelFeatureInfo[] = [
	{
		category: "model",
		id: "codex-compact",
		label: "Remote compaction",
		description: "Compact context using Codex.",
		kind: "replacement",
		tools: [],
	},
	{
		category: "model",
		id: "codex-web-run",
		label: "Codex web search",
		description: "Research the web using Codex.",
		kind: "capability",
		tools: ["web_run"],
	},
	{
		category: "model",
		id: "codex-imagegen",
		label: "Codex image generation",
		description: "Generate images using Codex.",
		kind: "capability",
		tools: ["codex_imagegen"],
	},
	{
		category: "model",
		id: "web-search",
		label: "Web search",
		description: "Search the web with a model's built-in search or a search service.",
		kind: "capability",
		tools: ["web_search", "url_context"],
	},
	...(
		[
			["subagents", "Subagents", "subagent"],
			["todo", "Task tracking", "update_plan"],
			["plan-mode", "Plan mode", "propose_plan"],
			["ask", "Ask the user", "ask"],
			["browser", "Browser", "browser"],
		] as const
	).map(([id, label, tool]): ModelFeatureInfo => ({ id, label, category: "core", kind: "capability", tools: [tool] })),
];
export const EDIT_TOOLS = ["edit", "write", "apply_patch"] as const;
export function toolFeature(name: string): string | undefined {
	return EDIT_TOOLS.some((tool) => tool === name)
		? "edit"
		: MODEL_FEATURES.find((feature) => feature.tools.includes(name))?.id;
}

/** Ordered so native search can deduplicate against the applied Codex search decision. */
export function reconcileFeatures(options: {
	openai: boolean;
	search: boolean;
	dedicatedSearch: boolean;
	enabled: boolean;
	owned: boolean;
	overrides?: Record<string, boolean>;
	registered: readonly string[];
	compactRegistered: boolean;
}): { state: Record<string, boolean>; scope: Record<string, boolean> } {
	const state: Record<string, boolean> = {};
	const scope: Record<string, boolean> = {};
	for (const feature of MODEL_FEATURES) {
		const auto =
			feature.category === "core"
				? feature.tools.some((name) => options.registered.includes(name))
				: feature.id === "web-search"
					? options.search && !(state["codex-web-run"] && !options.dedicatedSearch)
					: options.openai;
		scope[feature.id] = auto;
		const registered = feature.tools.length
			? feature.tools.some((name) => options.registered.includes(name))
			: options.compactRegistered;
		state[feature.id] =
			registered &&
			!((options.owned || !options.enabled) && feature.kind === "replacement") &&
			(options.enabled && options.overrides?.[feature.id] !== undefined ? options.overrides[feature.id]! : auto);
	}
	return { state, scope };
}
