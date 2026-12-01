/**
 * Built-in `browser` pi inline extension.
 *
 * Exposes a single compact `browser` tool with an `action` discriminator to keep the tool
 * schema minimal while supporting ARIA snapshot-based interaction, screenshots, console
 * inspection, and multi-tab management.
 */

import { join } from "node:path";
import type { BrowserSettings } from "@argon/shared";
import type { AgentToolResult, InlineExtension } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { BrowserController } from "./controller.ts";
import { createBrowserProvider, defaultProfileDir } from "./provider.ts";

/** Read-only browser actions that do not mutate page state and can be auto-allowed. */
export const READ_ONLY_BROWSER_ACTIONS = new Set(["snapshot", "screenshot", "tabs", "console", "network"]);

export function isReadOnlyBrowserCall(toolName: string, input: unknown): boolean {
	if (toolName !== "browser") return false;
	const action = (input as { action?: unknown } | undefined)?.action;
	return typeof action === "string" && READ_ONLY_BROWSER_ACTIONS.has(action);
}

const BrowserAction = Type.Union([
	Type.Literal("navigate"),
	Type.Literal("snapshot"),
	Type.Literal("click"),
	Type.Literal("hover"),
	Type.Literal("fill"),
	Type.Literal("select_option"),
	Type.Literal("upload"),
	Type.Literal("press"),
	Type.Literal("scroll"),
	Type.Literal("wait"),
	Type.Literal("screenshot"),
	Type.Literal("evaluate"),
	Type.Literal("tabs"),
	Type.Literal("select_tab"),
	Type.Literal("console"),
	Type.Literal("network"),
	Type.Literal("close"),
]);

export function createBrowserExtension(
	agentDir: string,
	getBrowserSettings?: () => BrowserSettings | undefined,
): InlineExtension {
	return {
		name: "browser",
		builtin: true,
		replaceable: true,
		factory(pi) {
			let controller: BrowserController | null = null;
			let connectionKey: string | null = null;
			let stopped = false;
			// Include tool execution in the queue: shutdown/config replacement must not
			// close a controller while an action is still using it.
			let pending: Promise<unknown> = Promise.resolve();
			const exclusive = <T>(run: () => Promise<T>): Promise<T> => {
				const result = pending.then(run);
				pending = result.catch(() => {});
				return result;
			};
			const closeController = async () => {
				const old = controller;
				controller = null;
				connectionKey = null;
				await old?.close();
			};
			const getController = async () => {
				const cfg = getBrowserSettings?.();
				const provider = cfg?.provider ?? "profile";
				const connectOptions = {
					profileDir: defaultProfileDir(agentDir),
					headless: cfg?.headless ?? process.env.ARGON_BROWSER_HEADLESS === "1",
					cdpEndpoint: cfg?.cdpEndpoint,
					executablePath: cfg?.executablePath,
				};
				const key = JSON.stringify([provider, connectOptions]);
				if (controller && connectionKey !== key) await closeController();
				if (!controller) {
					controller = new BrowserController({
						provider: createBrowserProvider(provider),
						connectOptions,
						snapshotDir: join(agentDir, "tmp"),
					});
					connectionKey = key;
				}
				return controller;
			};

			pi.on("session_shutdown", async () => {
				stopped = true;
				await exclusive(closeController);
			});

			pi.registerTool({
				name: "browser",
				label: "Browser",
				description:
					"Control a real Chromium browser via ARIA snapshots and element refs (@e1, @e2, ...). " +
					"Actions: navigate(url), snapshot(maxChars?), click(ref), hover(ref), fill(ref, value), " +
					"select_option(ref, values), upload(ref, files), press(key, ref?), scroll(direction, amount?), " +
					"wait(ms), screenshot(fullPage?), evaluate(expression), tabs(), select_tab(index), " +
					"console(limit?), network(limit?, failedOnly?), close().",
				promptSnippet: "Control a browser using ARIA snapshots and element refs",
				promptGuidelines: [
					"Prefer snapshot to inspect the page and target interactive elements by their @eN ref rather than guessing selectors.",
					"Re-run snapshot after navigation or major DOM changes because refs are tied to the latest snapshot.",
					"Use screenshot when visual layout or non-text content matters.",
					"When encountering a login wall, 2FA, or CAPTCHA, use the ask tool to let the user complete it in the browser window before continuing.",
				],
				executionMode: "sequential",
				parameters: Type.Object(
					{
						action: BrowserAction,
						url: Type.Optional(Type.String({ description: "Target URL for navigate." })),
						ref: Type.Optional(Type.String({ description: "Element ref from snapshot, e.g. @e3." })),
						value: Type.Optional(Type.String({ description: "Text value for fill." })),
						values: Type.Optional(
							Type.Array(Type.String(), { description: "Option values/labels for select_option." }),
						),
						files: Type.Optional(Type.Array(Type.String(), { description: "File paths for upload." })),
						key: Type.Optional(Type.String({ description: "Key name for press, e.g. Enter, Escape." })),
						direction: Type.Optional(Type.Union([Type.Literal("up"), Type.Literal("down")])),
						amount: Type.Optional(Type.Number({ minimum: 50, maximum: 5000 })),
						ms: Type.Optional(Type.Number({ minimum: 0, maximum: 30_000 })),
						fullPage: Type.Optional(Type.Boolean()),
						failedOnly: Type.Optional(
							Type.Boolean({ description: "For network: only return 4xx/5xx or failed requests." }),
						),
						expression: Type.Optional(Type.String({ description: "JavaScript expression for evaluate." })),
						index: Type.Optional(Type.Number({ minimum: 0 })),
						maxChars: Type.Optional(Type.Number({ minimum: 500, maximum: 50_000 })),
						limit: Type.Optional(Type.Number({ minimum: 1, maximum: 50 })),
					},
					{ additionalProperties: false },
				),
				async execute(_toolCallId, params): Promise<AgentToolResult<Record<string, unknown>>> {
					return exclusive(async () => {
						if (stopped) throw new Error("Browser session has shut down");
						const ctrl = await getController();
						switch (params.action) {
							case "navigate": {
								if (!params.url) throw new Error("navigate requires url");
								const res = await ctrl.navigate(params.url);
								return {
									content: [{ type: "text", text: `Navigated to ${res.url}\nTitle: ${res.title}\n\n${res.snapshot}` }],
									details: { action: "navigate", url: res.url, title: res.title },
								};
							}
							case "snapshot": {
								const res = await ctrl.snapshot(params.maxChars);
								return {
									content: [{ type: "text", text: `URL: ${res.url}\nTitle: ${res.title}\n\n${res.snapshot}` }],
									details: { action: "snapshot", url: res.url, title: res.title },
								};
							}
							case "click": {
								if (!params.ref) throw new Error("click requires ref");
								const res = await ctrl.click(params.ref);
								return {
									content: [{ type: "text", text: `Clicked ${params.ref}. Current page: ${res.title} (${res.url})` }],
									details: { action: "click", ref: params.ref, url: res.url },
								};
							}
							case "hover": {
								if (!params.ref) throw new Error("hover requires ref");
								await ctrl.hover(params.ref);
								return {
									content: [{ type: "text", text: `Hovered ${params.ref}.` }],
									details: { action: "hover", ref: params.ref },
								};
							}
							case "fill": {
								if (!params.ref || params.value === undefined) throw new Error("fill requires ref and value");
								const res = await ctrl.fill(params.ref, params.value);
								return {
									content: [{ type: "text", text: `Filled ${params.ref}. Current page: ${res.title} (${res.url})` }],
									details: { action: "fill", ref: params.ref, url: res.url },
								};
							}
							case "select_option": {
								if (!params.ref || !params.values?.length) throw new Error("select_option requires ref and values");
								const selected = await ctrl.selectOption(params.ref, params.values);
								return {
									content: [{ type: "text", text: `Selected [${selected.join(", ")}] on ${params.ref}.` }],
									details: { action: "select_option", ref: params.ref, selected },
								};
							}
							case "upload": {
								if (!params.ref || !params.files?.length) throw new Error("upload requires ref and files");
								await ctrl.upload(params.ref, params.files);
								return {
									content: [{ type: "text", text: `Uploaded ${params.files.length} file(s) to ${params.ref}.` }],
									details: { action: "upload", ref: params.ref, count: params.files.length },
								};
							}
							case "press": {
								if (!params.key) throw new Error("press requires key");
								await ctrl.press(params.key, params.ref);
								return {
									content: [{ type: "text", text: `Pressed ${params.key}${params.ref ? ` on ${params.ref}` : ""}.` }],
									details: { action: "press", key: params.key, ref: params.ref },
								};
							}
							case "scroll": {
								const dir = params.direction ?? "down";
								await ctrl.scroll(dir, params.amount);
								return {
									content: [{ type: "text", text: `Scrolled ${dir}.` }],
									details: { action: "scroll", direction: dir },
								};
							}
							case "wait": {
								const ms = params.ms ?? 1000;
								await ctrl.wait(ms);
								return {
									content: [{ type: "text", text: `Waited ${ms}ms.` }],
									details: { action: "wait", ms },
								};
							}
							case "screenshot": {
								const shot = await ctrl.screenshot(params.fullPage ?? false);
								return {
									content: [
										{ type: "text", text: `Captured screenshot of ${shot.url}` },
										{ type: "image", data: shot.base64, mimeType: shot.mimeType },
									],
									details: { action: "screenshot", url: shot.url },
								};
							}
							case "evaluate": {
								if (!params.expression) throw new Error("evaluate requires expression");
								const output = await ctrl.evaluate(params.expression);
								return {
									content: [{ type: "text", text: output }],
									details: { action: "evaluate" },
								};
							}
							case "tabs": {
								const list = await ctrl.tabs();
								const text = list
									.map((t) => `[${t.index}]${t.active ? " (active)" : ""} ${t.title || "(untitled)"} — ${t.url}`)
									.join("\n");
								return {
									content: [{ type: "text", text: text || "No open tabs." }],
									details: { action: "tabs", tabs: list },
								};
							}
							case "select_tab": {
								if (params.index === undefined) throw new Error("select_tab requires index");
								const tab = await ctrl.selectTab(params.index);
								return {
									content: [{ type: "text", text: `Switched to tab [${tab.index}]: ${tab.title} (${tab.url})` }],
									details: { action: "select_tab", tab },
								};
							}
							case "console": {
								const logs = ctrl.getConsoleLogs(params.limit);
								const text = logs.length
									? logs.map((l) => `[${l.type}] ${l.text}`).join("\n")
									: "No console messages recorded.";
								return {
									content: [{ type: "text", text }],
									details: { action: "console", count: logs.length },
								};
							}
							case "network": {
								const logs = ctrl.getNetworkLogs(params.limit, params.failedOnly ?? false);
								const text = logs.length
									? logs.map((l) => `${l.method} ${l.status ?? l.failed ?? "?"} ${l.url}`).join("\n")
									: "No matching network requests recorded.";
								return {
									content: [{ type: "text", text }],
									details: { action: "network", count: logs.length },
								};
							}
							case "close": {
								await closeController();
								return {
									content: [{ type: "text", text: "Browser session closed." }],
									details: { action: "close" },
								};
							}
						}
					});
				},
			});
		},
	};
}
