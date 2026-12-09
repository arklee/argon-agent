import type { ModelFeatureInfo } from "@argon/shared";

export const MODEL_FEATURES: readonly ModelFeatureInfo[] = [
	{
		category: "model",
		id: "codex-compact",
		label: "Remote compaction",
		description: "Compact long conversations on the provider's servers (OpenAI Responses APIs).",
		kind: "replacement",
		tools: [],
	},
	{
		category: "model",
		id: "codex-imagegen",
		label: "Image generation",
		description: "Generate images with a Codex sign-in or an OpenAI API key.",
		kind: "capability",
		tools: ["codex_imagegen"],
	},
	{
		category: "model",
		id: "web-search",
		label: "Web search",
		description: "Search the web with a model's built-in search or a search service.",
		kind: "capability",
		tools: ["web_search", "url_context", "web_run"],
	},
	...(
		[
			["subagents", "Subagents", "Agent"],
			["todo", "Task tracking", "update_plan"],
			["plan-mode", "Plan mode", "propose_plan"],
			["ask", "Ask the user", "ask"],
			["browser", "Browser", "browser"],
		] as const
	).map(
		([id, label, tool]): ModelFeatureInfo => ({
			id,
			label,
			category: "core",
			kind: "capability",
			tools: id === "subagents" ? [tool, "get_subagent_result", "steer_subagent", "stop_subagent"] : [tool],
		}),
	),
];
export const EDIT_TOOLS = ["edit", "write", "apply_patch"] as const;
export function toolFeature(name: string): string | undefined {
	return EDIT_TOOLS.some((tool) => tool === name)
		? "edit"
		: MODEL_FEATURES.find((feature) => feature.tools.includes(name))?.id;
}

export function reconcileFeatures(options: {
	imagegen: boolean;
	compact: boolean;
	search: boolean;
	codexSearch?: boolean;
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
					? options.search
					: feature.id === "codex-imagegen"
						? options.imagegen
						: options.compact;
		scope[feature.id] = auto;
		const tools =
			feature.id === "web-search" ? (options.codexSearch ? ["web_run"] : ["web_search", "url_context"]) : feature.tools;
		const registered = tools.length
			? tools.some((name) => options.registered.includes(name))
			: options.compactRegistered;
		state[feature.id] =
			registered &&
			!((options.owned || !options.enabled) && feature.kind === "replacement") &&
			(options.enabled && options.overrides?.[feature.id] !== undefined ? options.overrides[feature.id]! : auto);
	}
	return { state, scope };
}
