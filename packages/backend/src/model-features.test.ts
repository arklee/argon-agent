import { expect, it } from "vitest";
import { reconcileFeatures } from "./model-features.ts";

const unavailableCore = { subagents: false, todo: false, "plan-mode": false, ask: false, browser: false };
const defaults = {
	imagegen: true,
	compact: true,
	search: true,
	enabled: true,
	owned: false,
	registered: ["web_run", "codex_imagegen", "web_search", "url_context"],
	compactRegistered: true,
};
it("uses independent availability, overrides and registration", () => {
	const result = reconcileFeatures(defaults);
	expect(result.state).toMatchObject({ "web-search": true, "codex-imagegen": true, "codex-compact": true });
	expect(reconcileFeatures({ ...defaults, search: false, imagegen: false, compact: false }).scope).toMatchObject({
		"web-search": false,
		"codex-imagegen": false,
		"codex-compact": false,
	});
	expect(
		reconcileFeatures({ ...defaults, imagegen: false, overrides: { "codex-imagegen": true } }).state["codex-imagegen"],
	).toBe(true);
	expect(reconcileFeatures({ ...defaults, registered: [], compactRegistered: false }).state).toMatchObject({
		"web-search": false,
		"codex-imagegen": false,
		"codex-compact": false,
	});
	for (const options of [{ owned: true }, { enabled: false }])
		expect(reconcileFeatures({ ...defaults, ...options }).state["codex-compact"]).toBe(false);
});

it("checks web-search registration against the active search mode tools", () => {
	expect(reconcileFeatures({ ...defaults, codexSearch: true, registered: ["web_search"] }).state["web-search"]).toBe(
		false,
	);
	expect(reconcileFeatures({ ...defaults, codexSearch: true, registered: ["web_run"] }).state["web-search"]).toBe(true);
	expect(reconcileFeatures({ ...defaults, codexSearch: false, registered: ["web_run"] }).state["web-search"]).toBe(
		false,
	);
});

it("core auto follows tool registration independently of model scope and tool ownership", () => {
	for (const owned of [false, true]) {
		const options = {
			...defaults,
			owned,
			registered: ["subagent", "update_plan", "propose_plan", "ask", "browser"],
		};
		expect(reconcileFeatures(options).state).toMatchObject({
			subagents: true,
			todo: true,
			"plan-mode": true,
			ask: true,
			browser: true,
		});
		expect(
			reconcileFeatures({
				...options,
				overrides: { subagents: false, todo: false, "plan-mode": false, ask: false, browser: false },
			}).state,
		).toMatchObject(unavailableCore);
		expect(reconcileFeatures({ ...options, registered: [], overrides: { subagents: true } }).state.subagents).toBe(
			false,
		);
	}
});
