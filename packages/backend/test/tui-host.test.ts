import type { Interaction, SessionEvent, TuiAction } from "@argon/shared";
import { getSelectListTheme, getSettingsListTheme } from "@earendil-works/pi-coding-agent";
import { Container, SelectList, SettingsList, Text } from "@earendil-works/pi-tui";
import { afterEach, expect, it, vi } from "vitest";
import { attributedBroker, InteractionBroker } from "../src/interactions.ts";
import { createUIBridge } from "../src/ui-bridge.ts";

const brokers: InteractionBroker[] = [];
afterEach(() => {
	for (const broker of brokers) broker.cancelAll();
	brokers.length = 0;
	vi.useRealTimers();
});
function setup() {
	const events: SessionEvent[] = [];
	const broker = new InteractionBroker({
		onRequested: (interaction) => events.push({ type: "interaction_requested", interaction }),
		onUpdated: (interaction) => events.push({ type: "interaction_updated", interaction }),
		onResolved: (interactionId) => events.push({ type: "interaction_resolved", interactionId }),
	});
	brokers.push(broker);
	const ui = createUIBridge(broker, (e) => events.push(e));
	const current = () => broker.list()[0] as Extract<Interaction, { kind: "tui" }>;
	const act = async (action: TuiAction) => {
		const i = current();
		const result = broker.tuiAction(i.id, i.revision, action);
		await new Promise((r) => setTimeout(r, 65));
		return result;
	};
	return { broker, ui, events, current, act };
}
it("routes a child's live TUI through its parent broker and forgets it when closed", async () => {
	const { broker, current } = setup();
	const other = setup().broker;
	const child = { id: "c", handle: "charlie" };
	const ui = createUIBridge(attributedBroker(broker, child), () => {});
	const result = ui.custom((_tui, _theme, _kb, done) => {
		const list = new SelectList([{ label: "Pick", value: "ok" }], 5, getSelectListTheme());
		list.onSelect = (item) => done(item.value);
		return list;
	});
	await vi.waitFor(() => expect(current()?.subagent).toEqual(child));
	const { id, revision } = current();
	const pick = { type: "pick", index: 0 } as const;
	expect(other.tuiAction(id, revision, pick)).toEqual({ ok: false, reason: "gone" });
	expect(broker.tuiAction(id, revision + 1, pick)).toEqual({ ok: false, reason: "stale" });
	broker.cancelParent();
	expect(broker.tuiAction(id, revision, pick)).toEqual({ ok: true });
	await expect(result).resolves.toBe("ok");
	expect(broker.tuiAction(id, revision, pick)).toEqual({ ok: false, reason: "gone" });
});
it("captures nested lists, titles, breadcrumbs and public submenu callbacks", async () => {
	const { ui, current, act } = setup();
	const changed = vi.fn();
	const finished = ui.custom((_tui, _theme, _kb, done) => {
		const settings = new SettingsList(
			[
				{
					id: "model",
					label: "Model",
					currentValue: "a",
					submenu: (_value, close) => {
						const select = new SelectList([{ label: "Beta", value: "b" }], 5, getSelectListTheme());
						select.onSelect = (item) => close(item.value);
						select.onCancel = () => close();
						return select;
					},
				},
			],
			5,
			getSettingsListTheme(),
			changed,
			() => done(undefined),
		);
		const container = new Container();
		container.addChild(new Text("Title", 0, 0));
		container.addChild(settings);
		container.addChild(new Text("↑↓ navigate • enter select • esc cancel", 0, 0));
		return { render: (w) => container.render(w), invalidate() {}, handleInput: (d) => settings.handleInput(d) };
	});
	await vi.waitFor(() => expect(current()?.view.mode).toBe("settings"));
	expect(current().view).toMatchObject({ title: "Title", text: [], breadcrumb: [] });
	await act({ type: "open", id: "model" });
	expect(current().view).toMatchObject({ mode: "select", breadcrumb: ["Model"] });
	await act({ type: "pick", index: 0 });
	expect(changed).toHaveBeenCalledWith("model", "b");
	expect(current().view).toMatchObject({ mode: "settings", breadcrumb: [], items: [{ value: "b" }] });
	await act({ type: "back" });
	await expect(finished).resolves.toBeUndefined();
});
it("filters searchable settings, rejects stale actions and normal responses, and cancels live UI", async () => {
	const { ui, broker, current, act } = setup();
	const dispose = vi.fn();
	const finished = ui.custom(() =>
		Object.assign(
			new SettingsList(
				[
					{ id: "a", label: "Alpha", currentValue: "on", values: ["on", "off"] },
					{ id: "b", label: "Beta", currentValue: "on", values: ["on", "off"] },
				],
				5,
				getSettingsListTheme(),
				() => {},
				() => {},
				{ enableSearch: true },
			),
			{ dispose },
		),
	);
	await vi.waitFor(() => expect(current()).toBeDefined());
	const first = current();
	expect(broker.respond(first.id, { cancelled: true })).toBe(false);
	await act({ type: "filter", query: "Beta" });
	expect(current().view).toMatchObject({ mode: "settings", query: "Beta", items: [{ id: "b" }] });
	expect(broker.tuiAction(first.id, first.revision, { type: "dismiss" })).toEqual({ ok: false, reason: "stale" });
	await act({ type: "filter", query: "Alpha" });
	await act({ type: "set", id: "a", value: "off" });
	expect(current().view).toMatchObject({ items: [{ value: "off" }] });
	broker.cancelAll();
	await expect(finished).resolves.toBeUndefined();
	expect(dispose).toHaveBeenCalledOnce();
	expect(broker.tuiAction(first.id, 1, { type: "keys", data: "x" })).toEqual({ ok: false, reason: "gone" });
});
it("forwards raw keys, clamps widths, preserves ANSI and caps terminal output", async () => {
	const { ui, current, act, broker } = setup();
	const input = vi.fn();
	const dispose = vi.fn();
	const finished = ui.custom((tui) => ({
		render: (w) => Array.from({ length: 205 }, (_, i) => `\x1b[31m${i}:${w}:${tui.terminal.columns}`),
		invalidate() {},
		handleInput: input,
		dispose,
	}));
	await vi.waitFor(() => expect(current()).toBeDefined());
	expect(current().view).toMatchObject({ mode: "terminal", columns: 100 });
	if (current().view.mode === "terminal") expect((current().view as { lines: string[] }).lines).toHaveLength(200);
	expect(broker.tuiAction(current().id, -1, { type: "keys", data: "raw" })).toEqual({ ok: true });
	expect(input).toHaveBeenCalledWith("raw");
	await act({ type: "resize", columns: 999 });
	expect(current().view).toMatchObject({ columns: 200, lines: expect.arrayContaining(["\x1b[31m204:200:200"]) });
	await act({ type: "dismiss" });
	await expect(finished).resolves.toBeUndefined();
	expect(dispose).toHaveBeenCalledOnce();
});
it("handles throwing factories and synchronous done with async component cleanup", async () => {
	const { ui, events, broker } = setup();
	await expect(
		ui.custom(() => {
			throw new Error("fixture failure");
		}),
	).resolves.toBeUndefined();
	expect(events).toContainEqual({ type: "notification", level: "error", message: "Extension custom UI failed" });
	const dispose = vi.fn();
	await expect(
		ui.custom(async (_t, _th, _kb, done) => {
			done("result");
			return { render: () => [], invalidate() {}, dispose };
		}),
	).resolves.toBe("result");
	await vi.waitFor(() => expect(dispose).toHaveBeenCalledOnce());
	expect(broker.list()).toEqual([]);
});
it("throttles render requests, suppresses identical views and supports forced terminal mode", async () => {
	const { ui, current, act, events } = setup();
	let request = () => {};
	void ui.custom((tui) => {
		request = () => tui.requestRender();
		return new SelectList([{ label: "One", value: "1" }], 5, getSelectListTheme());
	});
	await vi.waitFor(() => expect(current()).toBeDefined());
	for (let i = 0; i < 100; i++) request();
	await new Promise((r) => setTimeout(r, 65));
	expect(events.filter((e) => e.type === "interaction_updated")).toHaveLength(0);
	await act({ type: "mode", mode: "terminal" });
	expect(current().view).toMatchObject({ mode: "terminal", forced: true });
	await act({ type: "mode", mode: "auto" });
	expect(current().view.mode).toBe("select");
});
it("falls back for malformed private state and multiple sibling lists", async () => {
	const { ui, current } = setup();
	void ui.custom(() => {
		const list = new SelectList([], 5, getSelectListTheme());
		Object.defineProperty(list, "selectedIndex", { value: "changed upstream" });
		return list;
	});
	await vi.waitFor(() => expect(current()?.view.mode).toBe("terminal"));
	const other = setup();
	void other.ui.custom(() => {
		const c = new Container();
		c.addChild(new SelectList([], 5, getSelectListTheme()));
		c.addChild(
			new SettingsList(
				[],
				5,
				getSettingsListTheme(),
				() => {},
				() => {},
			),
		);
		return c;
	});
	await vi.waitFor(() => expect(other.current()?.view.mode).toBe("terminal"));
});

it("cancels an asynchronous factory and disposes its late component", async () => {
	const { ui, broker } = setup();
	let release = () => {};
	const gate = new Promise<void>((resolve) => {
		release = resolve;
	});
	const dispose = vi.fn();
	const finished = ui.custom(async () => {
		await gate;
		return { render: () => [], invalidate() {}, dispose };
	});
	broker.cancelAll();
	await expect(finished).resolves.toBeUndefined();
	release();
	await vi.waitFor(() => expect(dispose).toHaveBeenCalledOnce());
	expect(broker.list()).toEqual([]);
});

it("uses terminal fallback for an unrecognized submenu instead of exposing its hidden parent", async () => {
	const { ui, current, act } = setup();
	void ui.custom(
		() =>
			new SettingsList(
				[
					{
						id: "other",
						label: "Other",
						currentValue: "",
						submenu: (_value, close) => ({
							render: () => ["custom submenu"],
							invalidate() {},
							handleInput: () => close(),
						}),
					},
				],
				5,
				getSettingsListTheme(),
				() => {},
				() => {},
			),
	);
	await vi.waitFor(() => expect(current()?.view.mode).toBe("settings"));
	await act({ type: "open", id: "other" });
	expect(current().view).toMatchObject({ mode: "terminal", lines: ["custom submenu"] });
	await act({ type: "back" });
	expect(current().view).toMatchObject({ mode: "settings", breadcrumb: [] });
});
it("activates action rows, drops rules and keeps the root title inside submenus", async () => {
	const { ui, current, act } = setup();
	const changed = vi.fn();
	const finished = ui.custom((_tui, _theme, _kb, done) => {
		const inner = (_value: string, close: (v?: string) => void) => {
			const list = new SettingsList(
				[{ id: "reset", label: "Reset to default", currentValue: "", values: [""] }],
				5,
				getSettingsListTheme(),
				(id, value) => {
					changed(id, value);
					close();
				},
				() => close(),
			);
			const box = new Container();
			box.addChild(new Text("Context windows", 0, 0));
			box.addChild(list);
			return { render: (w: number) => box.render(w), invalidate() {}, handleInput: (d: string) => list.handleInput(d) };
		};
		const settings = new SettingsList(
			[{ id: "windows", label: "Context windows", currentValue: "", submenu: inner }],
			5,
			getSettingsListTheme(),
			() => {},
			() => done(undefined),
		);
		const container = new Container();
		container.addChild(new Text("──────────", 0, 0));
		container.addChild(new Text("── Codex ──", 0, 0));
		container.addChild(settings);
		return { render: (w) => container.render(w), invalidate() {}, handleInput: (d) => settings.handleInput(d) };
	});
	await vi.waitFor(() => expect(current()?.view.mode).toBe("settings"));
	expect(current().view).toMatchObject({ title: "Codex", text: [] });
	await act({ type: "open", id: "windows" });
	expect(current().view).toMatchObject({
		mode: "settings",
		title: "Codex",
		text: [],
		breadcrumb: ["Context windows"],
		items: [{ id: "reset", values: [""] }],
	});
	expect(await act({ type: "activate", id: "reset" })).toEqual({ ok: true });
	expect(changed).toHaveBeenCalledWith("reset", "");
	expect(current().view).toMatchObject({ breadcrumb: [], items: [{ id: "windows" }] });
	await act({ type: "back" });
	await expect(finished).resolves.toBeUndefined();
});
it("turns pi-tui cursor markers into terminal output and strips them from text", async () => {
	const { stripAnsi, toTerminalLine } = await import("../src/ui-bridge.ts");
	const { CURSOR_MARKER, renderFakeCursor } = await import("@earendil-works/pi-tui");
	const line = `> ${CURSOR_MARKER}${renderFakeCursor("5")}00000`;
	expect(toTerminalLine(line)).toBe("> \x1b[7m5\x1b[27m00000");
	expect(stripAnsi(line)).toBe("> 500000");
});
