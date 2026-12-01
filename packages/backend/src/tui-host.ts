/** Backend-owned pi custom UI, captured at render time without mutating pi's list state. */
import type { Interaction, SessionEvent, TuiAction, TuiActionResult, TuiView } from "@argon/shared";
import { type ExtensionUIContext, initTheme } from "@earendil-works/pi-coding-agent";
import {
	type Component,
	getKeybindings,
	type Keybinding,
	SelectList,
	type SettingItem,
	SettingsList,
	Text,
	TruncatedText,
} from "@earendil-works/pi-tui";
import type { InteractionBroker } from "./interactions.ts";
import { createLogger } from "./log.ts";

const log = createLogger("tui-host");

import { createHeadlessTui, stripAnsi, toTerminalLine } from "./ui-bridge.ts";

// ESM initialization runs once, before any session can bind its extensions. No watcher.
initTheme("dark", false);
export const { theme }: { theme: ExtensionUIContext["theme"] } = await import(
	new URL("./modes/interactive/theme/theme.js", import.meta.resolve("@earendil-works/pi-coding-agent")).href
);
type List = SettingsList | SelectList;
type Root = Component & { dispose?(): void };
interface Capture {
	component: Component;
	lines: readonly string[];
	parent?: Capture;
}
let captures: Capture[] | undefined;
let parent: Capture | undefined;
for (const proto of [SettingsList.prototype, SelectList.prototype, Text.prototype, TruncatedText.prototype]) {
	const original = proto.render;
	proto.render = function (width: number) {
		if (!captures) return original.call(this as never, width);
		const entry: Capture = { component: this, lines: [], parent };
		captures.push(entry);
		const previous = parent;
		parent = entry;
		try {
			entry.lines = original.call(this as never, width);
			return entry.lines;
		} finally {
			parent = previous;
		}
	};
}

/** The ONLY access to pi's private fields. Validate before exposing a semantic view. */
function readList(list: List) {
	try {
		const raw = list as unknown as Record<string, unknown>;
		if (!Array.isArray(raw.items) || !Array.isArray(raw.filteredItems) || !Number.isInteger(raw.selectedIndex)) return;
		const settings = list instanceof SettingsList;
		if (settings && typeof raw.searchEnabled !== "boolean") return;
		// A submenu can be an arbitrary component, with no captured list at all.
		if (
			settings &&
			raw.submenuComponent !== null &&
			(!raw.submenuComponent ||
				typeof raw.submenuComponent !== "object" ||
				typeof (raw.submenuComponent as { render?: unknown }).render !== "function")
		)
			return;
		const valid = (item: unknown) => {
			if (!item || typeof item !== "object") return false;
			const i = item as Record<string, unknown>;
			return (
				typeof i.label === "string" &&
				(i.description === undefined || typeof i.description === "string") &&
				(settings
					? typeof i.id === "string" &&
						typeof i.currentValue === "string" &&
						(i.values === undefined || (Array.isArray(i.values) && i.values.every((v) => typeof v === "string"))) &&
						(i.submenu === undefined || typeof i.submenu === "function")
					: typeof i.value === "string")
			);
		};
		if (!raw.items.every(valid) || !raw.filteredItems.every(valid)) return;
		let query: string | undefined;
		if (settings && raw.searchEnabled) {
			const input = raw.searchInput as { getValue?(): unknown } | undefined;
			const value = input?.getValue?.();
			if (typeof value !== "string") return;
			query = value;
		}
		return {
			items: (settings && !raw.searchEnabled ? raw.items : raw.filteredItems) as (SettingItem & { value: string })[],
			selected: raw.selectedIndex as number,
			submenuOpen: settings && raw.submenuComponent !== null,
			query,
		};
	} catch {
		return;
	}
}

/**
 * Keyboard help lines such as "↑↓ navigate • enter select • esc cancel": the GUI has its own
 * controls, so these are noise in a semantic view (the terminal view keeps them).
 */
function isKeyHint(line: string): boolean {
	return /\b(?:esc|enter|tab|ctrl\+\w)\b|↑|↓/i.test(line) && /[•·|]/.test(line);
}

/** Strips box-drawing rules around a line ("──── Title ────" → "Title"); a bare rule becomes "". */
function trimRules(line: string): string {
	return line.replace(/^[\s─━═┄┈╌—_]+|[\s─━═┄┈╌—_]+$/g, "").trim();
}

function keyData(id: Keybinding, fallback: string): string {
	const key = getKeybindings().getKeys(id)[0];
	if (!key) return fallback;
	const named: Record<string, string> = {
		enter: "\r",
		escape: "\x1b",
		backspace: "\x7f",
		tab: "\t",
		space: " ",
		up: "\x1b[A",
		down: "\x1b[B",
		right: "\x1b[C",
		left: "\x1b[D",
		home: "\x1b[H",
		end: "\x1b[F",
		delete: "\x1b[3~",
	};
	if (named[key]) return named[key];
	if (key.length === 1) return key;
	if (/^ctrl\+[a-z]$/.test(key)) return String.fromCharCode(key.charCodeAt(5) - 96);
	// CSI-u encodes modified keys and is understood by pi's key matcher.
	const parts = key.split("+");
	const base = parts.pop()!;
	const code =
		{ enter: 13, escape: 27, backspace: 127, tab: 9, space: 32 }[base] ??
		(base.length === 1 ? base.charCodeAt(0) : undefined);
	if (code !== undefined)
		return `\x1b[${code};${1 + (parts.includes("shift") ? 1 : 0) + (parts.includes("alt") ? 2 : 0) + (parts.includes("ctrl") ? 4 : 0)}u`;
	return fallback;
}

interface Live {
	action(revision: number, action: TuiAction): TuiActionResult;
}
export class TuiHost {
	private readonly live = new Map<string, Live>();
	constructor(
		private readonly broker: InteractionBroker,
		private readonly emit: (event: SessionEvent) => void,
	) {}

	action(id: string, revision: number, action: TuiAction): TuiActionResult {
		return this.live.get(id)?.action(revision, action) ?? { ok: false, reason: "gone" };
	}

	custom: ExtensionUIContext["custom"] = <T>(
		factory: Parameters<ExtensionUIContext["custom"]>[0],
		options?: Parameters<ExtensionUIContext["custom"]>[1],
	): Promise<T> =>
		new Promise<T>((resolve) => {
			let root: Root | undefined;
			let closed = false;
			let unsubscribeCancel = () => {};
			let interaction: Extract<Interaction, { kind: "tui" }> | undefined;
			let columns = 100;
			let forced = false;
			let list: List | undefined;
			let timer: ReturnType<typeof setTimeout> | undefined;
			let lastEmission = 0;
			let nextView: TuiView | undefined;
			const crumbs: { list: SettingsList; label: string }[] = [];
			/** Title of the root view; submenus usually repeat their own label as a heading. */
			let rootTitle: string | undefined;
			const finish = (result?: unknown) => {
				if (closed) return;
				closed = true;
				unsubscribeCancel();
				clearTimeout(timer);
				if (interaction) {
					this.live.delete(interaction.id);
					this.broker.resolveLive(interaction.id);
				}
				try {
					root?.dispose?.();
				} catch (error) {
					log.warn("custom UI dispose failed", error);
				}
				resolve(result as T);
			};
			unsubscribeCancel = this.broker.onCancel(() => finish());
			const fail = (error: unknown) => {
				log.warn("custom UI failed", error);
				this.emit({ type: "notification", level: "error", message: "Extension custom UI failed" });
				finish();
			};
			const snapshot = (): TuiView => {
				const previous = captures;
				const previousParent = parent;
				const frame: Capture[] = [];
				captures = frame;
				parent = undefined;
				let lines: readonly string[];
				try {
					lines = root!.render(columns);
				} finally {
					captures = previous;
					parent = previousParent;
				}
				const lists = frame.filter((e) => e.component instanceof SettingsList || e.component instanceof SelectList);
				const leaves = lists.filter(
					(e) =>
						!lists.some((child) => {
							let p = child.parent;
							while (p) {
								if (p === e) return true;
								p = p.parent;
							}
							return false;
						}),
				);
				const visible = leaves.filter((e) => !readList(e.component as List)?.submenuOpen);
				const entry = visible.length === 1 ? visible[0] : undefined;
				list = entry?.component as List | undefined;
				const data = list && readList(list);
				while (
					crumbs.length &&
					(!lists.some((e) => e.component === crumbs.at(-1)!.list) || !readList(crumbs.at(-1)!.list)?.submenuOpen)
				)
					crumbs.pop();
				if (!forced && entry && data) {
					const start = lines.indexOf(entry.lines[0] ?? "");
					const clean = (ls: readonly string[]) =>
						ls.map((s) => trimRules(stripAnsi(s))).filter((s) => s && !isKeyHint(s));
					let text = clean(
						frame
							.filter((e) => e.component instanceof Text || e.component instanceof TruncatedText)
							.flatMap((e) => [...e.lines]),
					);
					if (!text.length) {
						text = clean(lines.slice(0, Math.max(0, start)));
					}
					const breadcrumb = crumbs.map((c) => stripAnsi(c.label).trim());
					if (!crumbs.length) rootTitle = text[0];
					const title = crumbs.length ? rootTitle : text[0];
					const common = {
						title,
						text: (crumbs.length ? text : text.slice(1)).filter((l) => l !== title && !breadcrumb.includes(l)),
						selected: data.selected,
						query: data.query,
						breadcrumb,
					};
					if (list instanceof SettingsList)
						return {
							mode: "settings",
							...common,
							items: data.items.map((i) => ({
								id: i.id,
								label: stripAnsi(i.label),
								description: i.description === undefined ? undefined : stripAnsi(i.description),
								value: i.currentValue,
								values: i.values ? [...i.values] : undefined,
								hasSubmenu: !!i.submenu,
							})),
						};
					return {
						mode: "select",
						...common,
						options: data.items.map((i) => ({
							label: stripAnsi(i.label),
							description: i.description === undefined ? undefined : stripAnsi(i.description),
						})),
					};
				}
				return {
					mode: "terminal",
					columns,
					lines: lines.slice(-200).map(toTerminalLine),
					...(forced ? { forced: true } : {}),
				};
			};
			const publish = () => {
				timer = undefined;
				if (closed || !interaction || !nextView) return;
				if (JSON.stringify(nextView) === JSON.stringify(interaction.view)) return;
				interaction = { ...interaction, revision: interaction.revision + 1, view: nextView };
				lastEmission = Date.now();
				this.broker.updateLive(interaction);
			};
			const refresh = () => {
				if (closed || !root) return;
				try {
					nextView = snapshot();
				} catch (error) {
					fail(error);
					return;
				}
				if (!timer) {
					const delay = Math.max(0, 50 - (Date.now() - lastEmission));
					if (delay) timer = setTimeout(publish, delay);
					else publish();
				}
			};
			const requestRender = () => {
				if (!closed && !timer)
					timer = setTimeout(() => {
						timer = undefined;
						refresh();
					}, 50);
			};
			const input = (data: string) => root?.handleInput?.(data);
			const confirm = () => input(keyData("tui.select.confirm", "\r"));
			const action = (revision: number, a: TuiAction): TuiActionResult => {
				if (!interaction || closed) return { ok: false, reason: "gone" };
				if (a.type !== "keys" && a.type !== "resize" && revision !== interaction.revision)
					return { ok: false, reason: "stale" };
				const invalid: TuiActionResult = { ok: false, reason: "invalid" };
				try {
					const data = list && readList(list);
					switch (a.type) {
						case "dismiss":
							finish();
							break;
						case "keys":
							input(a.data);
							break;
						case "resize":
							if (!Number.isFinite(a.columns)) return invalid;
							columns = Math.max(40, Math.min(200, Math.round(a.columns)));
							root?.invalidate();
							break;
						case "mode":
							forced = a.mode === "terminal";
							break;
						case "back":
							input(keyData("tui.select.cancel", "\x1b"));
							break;
						case "filter":
							if (data?.query === undefined) return invalid;
							input(keyData("tui.editor.cursorLineEnd", "\x05"));
							for (const _ of data.query) input(keyData("tui.editor.deleteCharBackward", "\x7f"));
							for (const char of a.query) input(char);
							break;
						case "pick":
							if (
								!(list instanceof SelectList) ||
								!data ||
								!Number.isInteger(a.index) ||
								a.index < 0 ||
								a.index >= data.items.length
							)
								return invalid;
							list.setSelectedIndex(a.index);
							confirm();
							break;
						case "open":
						case "activate":
						case "set": {
							if (!(list instanceof SettingsList) || !data) return invalid;
							const item = data.items.find((i) => i.id === a.id);
							if (!item) return invalid;
							if (a.type === "open") {
								if (!item.submenu) return invalid;
								crumbs.push({ list, label: item.label });
								list.selectItem(a.id);
								confirm();
							} else if (a.type === "activate") {
								if (item.submenu) return invalid;
								list.selectItem(a.id);
								confirm();
							} else {
								if (item.submenu || !item.values?.includes(a.value)) return invalid;
								list.selectItem(a.id);
								const maxPresses = item.values.length;
								for (
									let n = 0;
									n < maxPresses &&
									!closed &&
									readList(list)?.items.find((i) => i.id === a.id)?.currentValue !== a.value;
									n++
								)
									confirm();
								if (!closed && readList(list)?.items.find((i) => i.id === a.id)?.currentValue !== a.value) {
									refresh();
									return invalid;
								}
							}
							break;
						}
					}
					refresh();
					return { ok: true };
				} catch (error) {
					fail(error);
					return invalid;
				}
			};
			void (async () => {
				try {
					options?.onHandle?.({
						hide() {},
						setHidden() {},
						isHidden: () => false,
						focus() {},
						unfocus() {},
						isFocused: () => false,
						getBounds: () => undefined,
					});
					root = await factory(
						createHeadlessTui(requestRender, () => columns) as Parameters<typeof factory>[0],
						theme,
						getKeybindings() as Parameters<typeof factory>[2],
						finish,
					);
					if (closed) {
						root.dispose?.();
						return;
					}
					const view = snapshot();
					if (closed) return;
					const id = this.broker.requestLive({ kind: "tui", revision: 1, view }, () => finish());
					interaction = this.broker.list().find((i) => i.id === id) as Extract<Interaction, { kind: "tui" }>;
					lastEmission = Date.now();
					this.live.set(id, { action });
				} catch (error) {
					fail(error);
				}
			})();
		});
}
