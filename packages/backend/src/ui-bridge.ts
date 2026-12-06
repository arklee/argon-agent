/**
 * ExtensionUIContext implementation that maps pi extension UI calls onto Argon interactions and
 * events. Display components render headlessly; interactive components are hosted by TuiHost.
 */

import type { ExtensionWidget, InteractionResponse, SessionEvent } from "@argon/shared";
import type {
	ExtensionUIContext,
	ExtensionUIDialogOptions,
	ExtensionWidgetOptions,
} from "@earendil-works/pi-coding-agent";
import { ExtensionRenderer } from "./extension-render.ts";
import type { InteractionBroker } from "./interactions.ts";
import { log } from "./log.ts";
import { theme as displayTheme, TuiHost } from "./tui-host.ts";

/** Columns component widgets are rendered at (the GUI shows them in a monospace block). */
export const WIDGET_COLUMNS = 100;
const MAX_WIDGET_LINES = 200;
const RENDER_DELAY_MS = 50;

// CSI sequences, OSC sequences (e.g. hyperlinks), APC sequences (pi-tui's cursor markers) and other
// two-byte escapes.
// biome-ignore lint/suspicious/noControlCharactersInRegex: matching terminal escape sequences
const ANSI = /\x1b\[[0-9;?]*[ -/]*[@-~]|\x1b[\]_][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b[@-Z\\-_]/g;

/**
 * What pi's TUI does to a rendered line before writing it to the terminal: its private cursor markers
 * (APC sequences terminated by BEL, which a real terminal would treat as an unterminated control string
 * and swallow the rest of the line with) become reverse video or disappear.
 */
export function toTerminalLine(line: string): string {
	return (
		line
			.replaceAll("\x1b_pi:fc\x07", "\x1b[7m")
			.replaceAll("\x1b_pi:/fc\x07", "\x1b[27m")
			// biome-ignore lint/suspicious/noControlCharactersInRegex: matching terminal escape sequences
			.replace(/\x1b_[^\x07\x1b]*(?:\x07|\x1b\\)/g, "")
	);
}

export function stripAnsi(text: string): string {
	return text.replace(ANSI, "");
}

interface WidgetComponent {
	render(width: number): string[];
	invalidate?(): void;
	dispose?(): void;
}

type WidgetFactory = (tui: unknown, theme: ExtensionUIContext["theme"]) => WidgetComponent;

/**
 * Just enough of pi-tui's TUI for widget components: they call requestRender() when their content
 * changes and may read the terminal size. Anything else is a no-op.
 */
export function createHeadlessTui(requestRender: () => void, columns = () => WIDGET_COLUMNS): unknown {
	const noop = () => undefined;
	const terminal = {
		get columns() {
			return columns();
		},
		rows: 40,
		write: noop,
	};
	return new Proxy(
		{
			requestRender,
			terminal,
			get columns() {
				return columns();
			},
			rows: 40,
		},
		{
			get: (target, prop) => {
				if (prop === "then") return undefined;
				return prop in target ? target[prop as keyof typeof target] : noop;
			},
		},
	);
}

/**
 * A theme stand-in for a GUI host: every styling method returns its text argument unchanged, so
 * extensions that format strings with `ctx.ui.theme.fg(...)` keep working without ANSI codes.
 */
function createPlainTheme(): ExtensionUIContext["theme"] {
	const passthrough = (...args: unknown[]) => {
		for (let i = args.length - 1; i >= 0; i--) {
			if (typeof args[i] === "string") return args[i];
		}
		return "";
	};
	return new Proxy(
		{},
		{
			get: (_target, prop) => {
				if (prop === "then") return undefined;
				if (prop === "name") return "argon-plain";
				return passthrough;
			},
		},
	) as ExtensionUIContext["theme"];
}

function dialogOptions(opts: ExtensionUIDialogOptions | undefined) {
	return { timeoutMs: opts?.timeout, signal: opts?.signal };
}

export function createUIBridge(
	broker: InteractionBroker,
	emit: (event: SessionEvent) => void,
): ExtensionUIContext & { disposeWidgets(): void; tuiHost: TuiHost; setReportedEditorText(text: string): void } {
	let draft = "";
	const theme = createPlainTheme();
	const tuiHost = new TuiHost(broker, emit);
	const valueFrom = (r: InteractionResponse) => ("value" in r ? r.value : undefined);
	const components = new Map<string, { component: WidgetComponent; timer?: NodeJS.Timeout }>();

	const displayRenderer = new ExtensionRenderer();
	const statuses = new Map<string, string>();
	const chrome = new Map<
		string,
		{
			component: import("@earendil-works/pi-tui").Component & { dispose?(): void };
			timer?: NodeJS.Timeout;
			requestRender: () => void;
		}
	>();
	const unmountChrome = (slot: "header" | "footer") => {
		const old = chrome.get(slot);
		chrome.delete(slot);
		if (old) {
			clearTimeout(old.timer);
			displayRenderer.guard(`${slot}:dispose`, () => old.component.dispose?.());
		}
		if (old) emit({ type: "extension_chrome_changed", slot });
	};
	const mountChrome = (slot: "header" | "footer", factory: Parameters<ExtensionUIContext["setFooter"]>[0]) => {
		unmountChrome(slot);
		if (!factory) return;
		let previous: string | undefined;
		const entry = {
			component: { render: () => [], invalidate() {} } as import("@earendil-works/pi-tui").Component & {
				dispose?(): void;
			},
			timer: undefined as NodeJS.Timeout | undefined,
			requestRender: () => {},
		};
		const render = () => {
			entry.timer = undefined;
			if (chrome.get(slot) !== entry) return;
			const lines = displayRenderer.render(slot, () => entry.component as import("@earendil-works/pi-tui").Component);
			const serialized = JSON.stringify(lines);
			if (serialized !== previous) {
				previous = serialized;
				emit({ type: "extension_chrome_changed", slot, lines });
			}
		};
		entry.requestRender = () => {
			if (chrome.get(slot) === entry && !entry.timer) entry.timer = setTimeout(render, RENDER_DELAY_MS);
		};
		chrome.set(slot, entry);
		const component = displayRenderer.guard(`${slot}:factory`, () =>
			factory(createHeadlessTui(entry.requestRender) as Parameters<NonNullable<typeof factory>>[0], displayTheme, {
				getGitBranch: () => null,
				getExtensionStatuses: () => new Map(statuses),
				getAvailableProviderCount: () => 0,
				onBranchChange: () => () => {},
			}),
		);
		if (!component) {
			unmountChrome(slot);
			return;
		}
		entry.component = component;
		render();
	};

	const emitWidget = (key: string, lines: string[] | undefined, placement: ExtensionWidget["placement"]) => {
		if (lines === undefined) {
			emit({ type: "widget_changed", key });
			return;
		}
		const clean = lines.slice(0, MAX_WIDGET_LINES).map((line) => stripAnsi(String(line)).trimEnd());
		emit({ type: "widget_changed", key, widget: { key, lines: clean, placement } });
	};

	const unmount = (key: string) => {
		const mounted = components.get(key);
		if (!mounted) return;
		components.delete(key);
		clearTimeout(mounted.timer);
		try {
			mounted.component.dispose?.();
		} catch (error) {
			log.warn(`widget ${key} dispose failed`, error);
		}
	};

	/** Component widgets are rendered here, as text, whenever they ask for a render. */
	const mount = (key: string, factory: WidgetFactory, placement: ExtensionWidget["placement"]) => {
		const entry: { component: WidgetComponent; timer?: NodeJS.Timeout } = { component: { render: () => [] } };
		const render = () => {
			entry.timer = undefined;
			if (components.get(key) !== entry) return;
			try {
				emitWidget(key, entry.component.render(WIDGET_COLUMNS), placement);
			} catch (error) {
				log.warn(`widget ${key} render failed`, error);
			}
		};
		const requestRender = () => {
			if (components.get(key) === entry && !entry.timer) entry.timer = setTimeout(render, RENDER_DELAY_MS);
		};
		try {
			entry.component = factory(createHeadlessTui(requestRender), theme);
		} catch (error) {
			log.warn(`widget ${key} could not be created`, error);
			return;
		}
		components.set(key, entry);
		render();
	};

	const ui: ExtensionUIContext = {
		async select(title, options, opts) {
			const r = await broker.request(
				{ kind: "select", title, options },
				{ ...dialogOptions(opts), fallback: { cancelled: true } },
			);
			return valueFrom(r);
		},
		async confirm(title, message, opts) {
			const r = await broker.request(
				{ kind: "confirm", title, message },
				{ ...dialogOptions(opts), fallback: { confirmed: false } },
			);
			return "confirmed" in r ? r.confirmed : false;
		},
		async input(title, placeholder, opts) {
			const r = await broker.request(
				{ kind: "input", title, placeholder },
				{ ...dialogOptions(opts), fallback: { cancelled: true } },
			);
			return valueFrom(r);
		},
		async editor(title, prefill) {
			const r = await broker.request({ kind: "editor", title, prefill }, { fallback: { cancelled: true } });
			return valueFrom(r);
		},
		notify(message, type) {
			emit({ type: "notification", level: type ?? "info", message });
		},
		setStatus(key, text) {
			if (text === undefined) statuses.delete(key);
			else statuses.set(key, text);
			chrome.get("footer")?.requestRender();
			emit({ type: "status_entry", key, text });
		},
		setWidget(key: string, content: unknown, options?: ExtensionWidgetOptions) {
			const placement = options?.placement === "belowEditor" ? "belowEditor" : "aboveEditor";
			unmount(key);
			if (content === undefined) emitWidget(key, undefined, placement);
			else if (Array.isArray(content)) emitWidget(key, content as string[], placement);
			else if (typeof content === "function") mount(key, content as WidgetFactory, placement);
		},
		onTerminalInput: () => () => {},
		setWorkingMessage(message?: string) {
			emit({ type: "working_message_changed", message: message ? stripAnsi(message) : undefined });
		},
		setWorkingVisible() {},
		setWorkingIndicator() {},
		setHiddenThinkingLabel() {},
		setFooter: (factory) => mountChrome("footer", factory),
		setHeader: (factory) => mountChrome("header", factory),
		setTitle() {},
		custom: tuiHost.custom,
		pasteToEditor(text) {
			// The client inserts at its caret and reports the resulting draft back.
			draft += text;
			emit({ type: "editor_text", op: "insert", text });
		},
		setEditorText(text) {
			draft = text;
			emit({ type: "editor_text", op: "set", text });
		},
		getEditorText: () => draft,
		addAutocompleteProvider() {},
		setEditorComponent() {},
		getEditorComponent: () => undefined,
		get theme() {
			return theme;
		},
		getAllThemes: () => [],
		getTheme: () => undefined,
		setTheme: () => ({ success: false, error: "Theme switching is not supported in Argon" }),
		getToolsExpanded: () => false,
		setToolsExpanded() {},
	} as ExtensionUIContext;
	return Object.assign(ui, {
		tuiHost,
		setReportedEditorText(text: string) {
			draft = text;
		},
		disposeWidgets() {
			for (const slot of ["header", "footer"] as const) unmountChrome(slot);
			for (const key of [...components.keys()]) unmount(key);
		},
	});
}
