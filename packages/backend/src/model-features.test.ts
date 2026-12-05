import { expect, it } from "vitest";
import { reconcileFeatures } from "./model-features.ts";

const defaults = {
	openai: true,
	search: true,
	dedicatedSearch: false,
	enabled: true,
	owned: false,
	registered: ["web_run", "codex_imagegen", "web_search", "url_context"],
	compactRegistered: true,
};
it("applies auto rules, registration and search deduplication", () => {
	expect(reconcileFeatures(defaults).state).toEqual({
		"codex-compact": true,
		"codex-web-run": true,
		"codex-imagegen": true,
		"web-search": false,
	});
	expect(reconcileFeatures({ ...defaults, dedicatedSearch: true }).state["web-search"]).toBe(true);
	expect(reconcileFeatures({ ...defaults, openai: false }).state).toEqual({
		"codex-compact": false,
		"codex-web-run": false,
		"codex-imagegen": false,
		"web-search": true,
	});
	expect(reconcileFeatures({ ...defaults, registered: [], compactRegistered: false }).state).toEqual({
		"codex-compact": false,
		"codex-web-run": false,
		"codex-imagegen": false,
		"web-search": false,
	});
});
it("lets explicit overrides enable both searches and disable scoped features", () => {
	expect(
		reconcileFeatures({ ...defaults, overrides: { "web-search": true, "codex-imagegen": false } }).state,
	).toMatchObject({ "web-search": true, "codex-imagegen": false });
	expect(reconcileFeatures({ ...defaults, overrides: { "codex-web-run": false } }).state["web-search"]).toBe(true);
	expect(
		reconcileFeatures({ ...defaults, openai: false, overrides: { "codex-web-run": true } }).state["codex-web-run"],
	).toBe(true);
});
it("yields replacement features while retaining capabilities for owners and disabled presets", () => {
	for (const options of [{ owned: true }, { enabled: false }]) {
		const state = reconcileFeatures({ ...defaults, ...options, overrides: { "codex-compact": true } }).state;
		expect(state["codex-compact"]).toBe(false);
		expect(state["codex-web-run"]).toBe(true);
	}
	expect(
		reconcileFeatures({ ...defaults, owned: true, overrides: { "codex-web-run": false } }).state["codex-web-run"],
	).toBe(false);
	expect(
		reconcileFeatures({ ...defaults, enabled: false, overrides: { "codex-web-run": false } }).state["codex-web-run"],
	).toBe(true);
});
