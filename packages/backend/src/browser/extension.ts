/**
 * Built-in `browser` pi inline extension.
 *
 * Exposes a single compact `browser` tool with an `action` discriminator to keep the tool
 * schema minimal while supporting ARIA snapshot-based interaction, foreground tab tracking,
 * screenshots, layered network inspection, dialog handling, emulation, and WebMCP.
 */

import { join } from "node:path";
import type { BrowserSettings } from "@argon/shared";
import type { AgentToolResult, InlineExtension } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { type ChromeOptions, chromeStatus, resolveBrowserSettings } from "./chrome.ts";
import { BrowserController } from "./controller.ts";
import { createBrowserProvider, defaultProfileDir } from "./provider.ts";

/** Read-only browser actions that do not mutate page state and can be auto-allowed. */
export const READ_ONLY_BROWSER_ACTIONS = new Set([
	"snapshot",
	"find",
	"screenshot",
	"tabs",
	"console",
	"network",
	"network_detail",
	"webmcp_list",
]);

export function isReadOnlyBrowserCall(toolName: string, input: unknown): boolean {
	if (toolName !== "browser") return false;
	const action = (input as { action?: unknown } | undefined)?.action;
	return typeof action === "string" && READ_ONLY_BROWSER_ACTIONS.has(action);
}

const BrowserAction = Type.Union([
	Type.Literal("navigate"),
	Type.Literal("go_back"),
	Type.Literal("go_forward"),
	Type.Literal("reload"),
	Type.Literal("snapshot"),
	Type.Literal("find"),
	Type.Literal("click"),
	Type.Literal("dblclick"),
	Type.Literal("hover"),
	Type.Literal("check"),
	Type.Literal("uncheck"),
	Type.Literal("fill"),
	Type.Literal("type"),
	Type.Literal("select_option"),
	Type.Literal("upload"),
	Type.Literal("drag"),
	Type.Literal("press"),
	Type.Literal("scroll"),
	Type.Literal("resize"),
	Type.Literal("highlight"),
	Type.Literal("wait"),
	Type.Literal("screenshot"),
	Type.Literal("evaluate"),
	Type.Literal("dialog_accept"),
	Type.Literal("dialog_dismiss"),
	Type.Literal("tabs"),
	Type.Literal("select_tab"),
	Type.Literal("new_tab"),
	Type.Literal("close_tab"),
	Type.Literal("console"),
	Type.Literal("network"),
	Type.Literal("network_detail"),
	Type.Literal("route"),
	Type.Literal("unroute"),
	Type.Literal("set_offline"),
	Type.Literal("set_color_scheme"),
	Type.Literal("state_save"),
	Type.Literal("state_load"),
	Type.Literal("webmcp_list"),
	Type.Literal("webmcp_call"),
	Type.Literal("close"),
]);

interface BrowserUI {
	hasUI: boolean;
	ui: { select(title: string, options: string[], opts?: { signal?: AbortSignal }): Promise<string | undefined> };
}

export async function ensureChrome(
	options: ChromeOptions,
	ctx: BrowserUI,
	signal?: AbortSignal,
	status = chromeStatus,
) {
	let state = await status(options);
	let launch = state.autoLaunch && state.canLaunch;
	let failure = "";
	while (!state.connected) {
		signal?.throwIfAborted();
		if (launch) {
			try {
				await status(options, true);
				return;
			} catch (error) {
				failure = String(error);
			}
		}
		const message = [state.error, failure, state.launchCommand].filter(Boolean).join("\n");
		if (!ctx?.hasUI) throw new Error(message);
		const choices = ["I started it, retry", "Cancel"];
		if (state.canLaunch) choices.unshift("Launch it for me");
		const answer = await ctx.ui.select(message, choices, { signal });
		launch = answer === "Launch it for me" && state.canLaunch;
		if (!launch && answer !== "I started it, retry")
			throw new Error("The user declined to start the browser. Do not retry until asked.");
		if (!launch) state = await status(options);
	}
}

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
			// The controller is reused, but each queued execution has its own UI and abort signal.
			let prepareChrome: () => Promise<void>;
			const getController = async (ctx: BrowserUI, signal?: AbortSignal) => {
				const cfg = resolveBrowserSettings(getBrowserSettings?.(), process.env);
				const provider = cfg.mode === "chrome" ? "cdp" : cfg.mode === "headless" ? "profile" : "extension";
				const connectOptions = { ...cfg, profileDir: defaultProfileDir(agentDir), headless: cfg.mode === "headless" };
				prepareChrome = () => ensureChrome(connectOptions, ctx, signal);
				const key = JSON.stringify(cfg);
				if (controller && connectionKey !== key) await closeController();
				if (!controller) {
					controller = new BrowserController({
						provider: createBrowserProvider(provider),
						connectOptions: { ...connectOptions, prepareChrome: () => prepareChrome() },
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
					"Control a real Chromium browser via ARIA snapshots and element refs (e3, f1e2 for iframes). " +
					"Actions: navigate(url), go_back(), go_forward(), reload(), snapshot(ref?, maxChars?, depth?), " +
					"find(query, contextLines?), click(ref), dblclick(ref), hover(ref), check(ref), uncheck(ref), " +
					"fill(ref, value), type(ref, value), select_option(ref, values), upload(ref, files), " +
					"drag(ref, targetRef), press(key, ref?), scroll(direction, amount?), resize(width, height), " +
					"highlight(ref?), wait(ms), screenshot(ref?, fullPage?), evaluate(expression, ref?), " +
					"dialog_accept(prompt?), dialog_dismiss(), tabs(), select_tab(index), new_tab(url?), close_tab(index?), " +
					"console(limit?), network(limit?, failedOnly?), network_detail(index), " +
					"route(pattern, status?, body?, contentType?), unroute(pattern?), set_offline(offline), " +
					"set_color_scheme(scheme), state_save(path), state_load(path), " +
					"webmcp_list(), webmcp_call(toolName, toolArgs?), close(). " +
					"Any snapshot node works with click, screenshot, evaluate and snapshot; [cursor=pointer] marks clickable non-semantic elements. " +
					"Handle native alert/confirm/prompt dialogs with dialog_accept or dialog_dismiss. " +
					"In Chrome mode the active tab follows the browser's foreground tab until select_tab(index) pins one; select_tab(-1) unpins. " +
					"Downloads are saved automatically and reported in events.",
				promptSnippet: "Control a browser using ARIA snapshots and element refs",
				promptGuidelines: [
					"Inspect pages with snapshot or find(query) and act on element refs rather than guessed selectors; take a new snapshot when a ref's node disappears.",
					"At a login wall, 2FA or CAPTCHA, stop and ask the user to complete it in the browser window before continuing.",
				],
				executionMode: "sequential",
				parameters: Type.Object(
					{
						action: BrowserAction,
						url: Type.Optional(Type.String({ description: "Target URL for navigate or new_tab." })),
						ref: Type.Optional(Type.String({ description: "Element ref from snapshot, e.g. e3 or f1e2." })),
						targetRef: Type.Optional(Type.String({ description: "Destination element ref for drag." })),
						value: Type.Optional(Type.String({ description: "Text value for fill or type." })),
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
						expression: Type.Optional(
							Type.String({
								description:
									"JavaScript expression for evaluate; with ref, use a function receiving the element, e.g. el => el.getAttribute('data-testid').",
							}),
						),
						index: Type.Optional(
							Type.Number({ minimum: -1, description: "Tab index (or -1 to unpin) or network entry id." }),
						),
						depth: Type.Optional(Type.Number({ minimum: 1, maximum: 50 })),
						maxChars: Type.Optional(Type.Number({ minimum: 500, maximum: 50_000 })),
						limit: Type.Optional(Type.Number({ minimum: 1, maximum: 50 })),
						query: Type.Optional(Type.String({ description: "Substring or /regex/flags for find." })),
						contextLines: Type.Optional(Type.Number({ minimum: 0, maximum: 10 })),
						prompt: Type.Optional(Type.String({ description: "Optional prompt text for dialog_accept." })),
						width: Type.Optional(Type.Number({ minimum: 100, maximum: 7680 })),
						height: Type.Optional(Type.Number({ minimum: 100, maximum: 4320 })),
						pattern: Type.Optional(Type.String({ description: "URL glob pattern for route/unroute." })),
						status: Type.Optional(Type.Number({ minimum: 100, maximum: 599 })),
						body: Type.Optional(Type.String({ description: "Mock response body for route." })),
						contentType: Type.Optional(Type.String({ description: "Mock Content-Type for route." })),
						offline: Type.Optional(Type.Boolean({ description: "Offline state for set_offline." })),
						scheme: Type.Optional(
							Type.Union([Type.Literal("light"), Type.Literal("dark"), Type.Literal("no-preference")]),
						),
						path: Type.Optional(Type.String({ description: "File path for state_save/state_load." })),
						toolName: Type.Optional(Type.String({ description: "WebMCP tool name for webmcp_call." })),
						toolArgs: Type.Optional(
							Type.Record(Type.String(), Type.Unknown(), { description: "Arguments for webmcp_call." }),
						),
					},
					{ additionalProperties: false },
				),
				async execute(_toolCallId, params, signal, _onUpdate, ctx): Promise<AgentToolResult<Record<string, unknown>>> {
					return exclusive(async () => {
						if (stopped) throw new Error("Browser session has shut down");
						const ctrl = await getController(ctx, signal);
						const result: AgentToolResult<Record<string, unknown>> = await (async () => {
							switch (params.action) {
								case "navigate": {
									if (!params.url) throw new Error("navigate requires url");
									const res = await ctrl.navigate(params.url);
									return {
										content: [
											{ type: "text", text: `Navigated to ${res.url}\nTitle: ${res.title}\n\n${res.snapshot}` },
										],
										details: { action: "navigate", url: res.url, title: res.title },
									};
								}
								case "go_back": {
									const res = await ctrl.goBack();
									return {
										content: [{ type: "text", text: `Went back to ${res.title} (${res.url})` }],
										details: { action: "go_back", url: res.url },
									};
								}
								case "go_forward": {
									const res = await ctrl.goForward();
									return {
										content: [{ type: "text", text: `Went forward to ${res.title} (${res.url})` }],
										details: { action: "go_forward", url: res.url },
									};
								}
								case "reload": {
									const res = await ctrl.reload();
									return {
										content: [{ type: "text", text: `Reloaded ${res.title} (${res.url})` }],
										details: { action: "reload", url: res.url },
									};
								}
								case "snapshot": {
									const res = await ctrl.snapshot(params.ref, params.maxChars, params.depth);
									return {
										content: [{ type: "text", text: `URL: ${res.url}\nTitle: ${res.title}\n\n${res.snapshot}` }],
										details: { action: "snapshot", url: res.url, title: res.title, ref: params.ref },
									};
								}
								case "find": {
									if (!params.query) throw new Error("find requires query");
									const res = await ctrl.find(params.query, params.contextLines);
									return {
										content: [
											{
												type: "text",
												text: `URL: ${res.url}\nTitle: ${res.title}\nMatches: ${res.matches}\n\n${res.text}`,
											},
										],
										details: { action: "find", query: params.query, matches: res.matches },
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
								case "dblclick": {
									if (!params.ref) throw new Error("dblclick requires ref");
									const res = await ctrl.dblclick(params.ref);
									return {
										content: [
											{ type: "text", text: `Double-clicked ${params.ref}. Current page: ${res.title} (${res.url})` },
										],
										details: { action: "dblclick", ref: params.ref, url: res.url },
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
								case "check": {
									if (!params.ref) throw new Error("check requires ref");
									await ctrl.check(params.ref);
									return {
										content: [{ type: "text", text: `Checked ${params.ref}.` }],
										details: { action: "check", ref: params.ref },
									};
								}
								case "uncheck": {
									if (!params.ref) throw new Error("uncheck requires ref");
									await ctrl.uncheck(params.ref);
									return {
										content: [{ type: "text", text: `Unchecked ${params.ref}.` }],
										details: { action: "uncheck", ref: params.ref },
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
								case "type": {
									if (!params.ref || params.value === undefined) throw new Error("type requires ref and value");
									const res = await ctrl.type(params.ref, params.value);
									return {
										content: [
											{ type: "text", text: `Typed into ${params.ref}. Current page: ${res.title} (${res.url})` },
										],
										details: { action: "type", ref: params.ref, url: res.url },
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
								case "drag": {
									if (!params.ref || !params.targetRef) throw new Error("drag requires ref and targetRef");
									await ctrl.drag(params.ref, params.targetRef);
									return {
										content: [{ type: "text", text: `Dragged ${params.ref} to ${params.targetRef}.` }],
										details: { action: "drag", ref: params.ref, targetRef: params.targetRef },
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
								case "resize": {
									if (params.width === undefined || params.height === undefined) {
										throw new Error("resize requires width and height");
									}
									await ctrl.resize(params.width, params.height);
									return {
										content: [{ type: "text", text: `Resized viewport to ${params.width}x${params.height}.` }],
										details: { action: "resize", width: params.width, height: params.height },
									};
								}
								case "highlight": {
									await ctrl.highlight(params.ref);
									return {
										content: [
											{
												type: "text",
												text: params.ref ? `Highlighted ${params.ref}.` : "Cleared all page highlights.",
											},
										],
										details: { action: "highlight", ref: params.ref },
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
									const shot = await ctrl.screenshot(params.fullPage ?? false, params.ref);
									return {
										content: [
											{
												type: "text",
												text: `Captured screenshot of ${params.ref ? `${params.ref} on ` : ""}${shot.url}`,
											},
											{ type: "image", data: shot.base64, mimeType: shot.mimeType },
										],
										details: { action: "screenshot", url: shot.url, ref: params.ref },
									};
								}
								case "evaluate": {
									if (!params.expression) throw new Error("evaluate requires expression");
									const output = await ctrl.evaluate(params.expression, params.ref);
									return {
										content: [{ type: "text", text: output }],
										details: { action: "evaluate", ref: params.ref },
									};
								}
								case "dialog_accept": {
									const msg = await ctrl.acceptDialog(params.prompt);
									return {
										content: [{ type: "text", text: msg }],
										details: { action: "dialog_accept" },
									};
								}
								case "dialog_dismiss": {
									const msg = await ctrl.dismissDialog();
									return {
										content: [{ type: "text", text: msg }],
										details: { action: "dialog_dismiss" },
									};
								}
								case "tabs": {
									const list = await ctrl.tabs();
									const text = list
										.map((t) => {
											const flags = [
												t.active ? "active" : "",
												t.focused ? "focused" : "",
												t.pinned ? "pinned" : "",
											].filter(Boolean);
											const badge = flags.length ? ` (${flags.join(", ")})` : "";
											return `[${t.index}]${badge} ${t.title || "(untitled)"} — ${t.url}`;
										})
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
										content: [
											{
												type: "text",
												text:
													params.index === -1
														? `Unpinned tab; following foreground [${tab.index}]: ${tab.title} (${tab.url})`
														: `Switched to tab [${tab.index}]: ${tab.title} (${tab.url})`,
											},
										],
										details: { action: "select_tab", tab },
									};
								}
								case "new_tab": {
									const tab = await ctrl.newTab(params.url);
									return {
										content: [{ type: "text", text: `Opened tab [${tab.index}]: ${tab.title} (${tab.url})` }],
										details: { action: "new_tab", tab },
									};
								}
								case "close_tab": {
									await ctrl.closeTab(params.index);
									return {
										content: [
											{
												type: "text",
												text: params.index !== undefined ? `Closed tab [${params.index}].` : "Closed current tab.",
											},
										],
										details: { action: "close_tab", index: params.index },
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
										? logs.map((l) => `#${l.id} ${l.method} ${l.status ?? l.failed ?? "?"} ${l.url}`).join("\n")
										: "No matching network requests recorded.";
									return {
										content: [{ type: "text", text }],
										details: { action: "network", count: logs.length },
									};
								}
								case "network_detail": {
									if (params.index === undefined || params.index < 1) {
										throw new Error("network_detail requires index (request #id from network)");
									}
									const detail = ctrl.getNetworkDetail(params.index);
									return {
										content: [{ type: "text", text: detail.text }],
										details: { action: "network_detail", id: params.index },
									};
								}
								case "route": {
									if (!params.pattern) throw new Error("route requires pattern");
									await ctrl.route(params.pattern, {
										status: params.status,
										body: params.body,
										contentType: params.contentType,
									});
									return {
										content: [{ type: "text", text: `Mocked route: ${params.pattern}` }],
										details: { action: "route", pattern: params.pattern },
									};
								}
								case "unroute": {
									await ctrl.unroute(params.pattern);
									return {
										content: [
											{
												type: "text",
												text: params.pattern ? `Removed route: ${params.pattern}` : "Removed all routes.",
											},
										],
										details: { action: "unroute", pattern: params.pattern },
									};
								}
								case "set_offline": {
									if (params.offline === undefined) throw new Error("set_offline requires offline boolean");
									await ctrl.setOffline(params.offline);
									return {
										content: [{ type: "text", text: `Network set to ${params.offline ? "offline" : "online"}.` }],
										details: { action: "set_offline", offline: params.offline },
									};
								}
								case "set_color_scheme": {
									if (!params.scheme) throw new Error("set_color_scheme requires scheme");
									await ctrl.setColorScheme(params.scheme);
									return {
										content: [{ type: "text", text: `Emulated color scheme: ${params.scheme}.` }],
										details: { action: "set_color_scheme", scheme: params.scheme },
									};
								}
								case "state_save": {
									if (!params.path) throw new Error("state_save requires path");
									await ctrl.saveState(params.path);
									return {
										content: [{ type: "text", text: `Saved browser storage state to ${params.path}.` }],
										details: { action: "state_save", path: params.path },
									};
								}
								case "state_load": {
									if (!params.path) throw new Error("state_load requires path");
									const res = await ctrl.loadState(params.path);
									return {
										content: [
											{
												type: "text",
												text: `Loaded state from ${params.path} (${res.cookiesAdded} cookies, ${res.originsApplied} origin(s)).`,
											},
										],
										details: { action: "state_load", ...res },
									};
								}
								case "webmcp_list": {
									const tools = await ctrl.listWebMcpTools();
									const text = tools.length
										? JSON.stringify(tools, null, 2)
										: "No WebMCP tools registered on this page.";
									return {
										content: [{ type: "text", text }],
										details: { action: "webmcp_list", count: tools.length },
									};
								}
								case "webmcp_call": {
									if (!params.toolName) throw new Error("webmcp_call requires toolName");
									const output = await ctrl.callWebMcpTool(params.toolName, params.toolArgs);
									return {
										content: [{ type: "text", text: output }],
										details: { action: "webmcp_call", toolName: params.toolName },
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
						})();
						const events = await ctrl.drainEvents();
						result.details = { ...result.details, events };
						if (events.length) {
							const eventText = `\n\n### Events\n${events.map((line) => `- ${line}`).join("\n")}`;
							const first = result.content.find((item) => item.type === "text");
							if (first?.type === "text" && params.action !== "screenshot") first.text += eventText;
							else result.content.push({ type: "text", text: eventText.trimStart() });
						}
						return result;
					});
				},
			});
		},
	};
}
