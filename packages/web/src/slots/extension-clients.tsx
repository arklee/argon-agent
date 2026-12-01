import type { ExtensionClientContribution, ExtensionClientInfo } from "@argon/shared";
import { Puzzle } from "lucide-react";
import { useEffect, useRef } from "react";
import { toast } from "sonner";
import { t } from "@/i18n";
import { getClient, useApp } from "@/stores/app";
import { ExtensionFrame } from "./ExtensionFrame";
import {
	clearGlobalExtensionUi,
	setGlobalExtensionClient,
	setGlobalExtensionState,
	setGlobalExtensionUiSnapshot,
	useGlobalExtensionUi,
} from "./global-ui";
import { createExtensionHost } from "./host";
import { registerSlot, type SidePanelTabProps } from "./registry";
import { useExtensionUiTrusted } from "./trust";

/**
 * Slot entries declared by extension clients (decisions D28 S5). The session in view lists its clients in
 * `extensionClients`; each contribution becomes a slot entry rendering the client in an ExtensionFrame. They come
 * and go with the session's extensions, so they need no owner. Text is the extension's own (not translated).
 */

/** Keys are prefixed so an extension cannot replace a built-in entry. */
const entryId = (namespace: string, id: string) => `ext:${namespace}:${id}`;

function register(
	sessionId: string | undefined,
	namespace: string,
	client: ExtensionClientInfo,
	item: ExtensionClientContribution,
	index: number,
): () => void {
	if (!client.hash) return () => {};
	const common = { sessionId, namespace, hash: client.hash, slot: item.slot, id: item.id };
	if (item.slot === "sidePanel.tab") {
		// biome-ignore lint/correctness/noComponentHookFactories: Built once per registration, not per render.
		const Tab = ({ cwd }: SidePanelTabProps) => <ExtensionFrame {...common} cwd={cwd} />;
		return registerSlot("sidePanel.tab", {
			id: entryId(namespace, item.id),
			order: 100 + index,
			icon: Puzzle,
			title: () => item.title,
			component: Tab,
		});
	}
	// biome-ignore lint/correctness/noComponentHookFactories: Built once per registration, not per render.
	const Section = () => (
		<ExtensionFrame
			{...common}
			cwd={sessionId ? useApp.getState().sessionStates[sessionId]?.cwd : undefined}
			autoHeight
		/>
	);
	return registerSlot("settings.section", {
		id: entryId(namespace, item.id),
		order: 1000 + index,
		icon: Puzzle,
		title: () => item.title,
		description: () => item.description ?? "",
		component: Section,
	});
}

interface Host {
	sessionId?: string;
	namespace: string;
	client: ExtensionClientInfo;
}

/**
 * Which session hosts each extension client. Side panel tabs belong to the session in view. Settings pages are
 * global, so any loaded session that has the client can host them (the one in view first); only with no loaded
 * session at all do they disappear. Returned as JSON so the selector is stable across unrelated state changes.
 */
function selectHosts(s: ReturnType<typeof useApp.getState>): string {
	const active = s.activeSessionId;
	const sessions = Object.values(s.sessionStates).sort(
		(a, b) => Number(b.sessionId === active) - Number(a.sessionId === active),
	);
	const tabs: Host[] = [];
	const settings = new Map<string, Host>();
	for (const session of sessions) {
		for (const [namespace, client] of Object.entries(session.extensionClients ?? {})) {
			const host = { sessionId: session.sessionId, namespace, client };
			if (session.sessionId === active) tabs.push(host);
			if (!settings.has(namespace)) settings.set(namespace, host);
		}
	}
	return JSON.stringify({ tabs, settings: [...settings.values()] });
}

/** Runs while a trusted module is active: its slot registrations, then its own dispose. */
interface Activation {
	key: string;
	dispose(): void;
}

/** Loads and activates a trusted module (decisions D28 S6). Errors are reported, never thrown at the app. */
async function activateModule(
	sessionId: string | undefined,
	namespace: string,
	moduleHash: string,
): Promise<Activation> {
	const key = `${namespace}\0${moduleHash}`;
	const disposers: (() => void)[] = [];
	const dispose = () => {
		for (const fn of disposers.splice(0).reverse()) {
			try {
				fn();
			} catch (error) {
				console.warn(`[extension ${namespace}] dispose failed`, error);
			}
		}
	};
	try {
		const { code } = await getClient().request("extensions.clientModule", {
			...(sessionId ? { sessionId } : {}),
			namespace,
			kind: "module",
		});
		const url = URL.createObjectURL(new Blob([code], { type: "text/javascript" }));
		let module: { default?: unknown };
		try {
			module = await import(/* @vite-ignore */ url);
		} finally {
			URL.revokeObjectURL(url);
		}
		if (typeof module.default !== "function") throw new Error("The module has no default export activate(host)");
		const host = createExtensionHost(namespace, (fn) => disposers.push(fn));
		const result = await (module.default as (host: unknown) => unknown)(host);
		if (typeof result === "function") disposers.push(result as () => void);
	} catch (error) {
		dispose();
		console.warn(`[extension ${namespace}] could not activate its UI module`, error);
		toast.error(t("extensionFrame.activateFailed", { namespace, error: String(error) }));
	}
	return { key, dispose };
}

/** Keeps the extension slot entries in step with the loaded sessions and global extension host. Mount once. */
export function useExtensionClientSlots(): void {
	const connection = useApp((s) => s.connection);
	const enabled = useApp(
		(s) => s.connection?.status === "connected" && s.connection.capabilities.includes("ui.extensions.client"),
	);
	const globalEnabled = useApp(
		(s) => s.connection?.status === "connected" && s.connection.capabilities.includes("ui.extensions.global"),
	);
	const trusted = useExtensionUiTrusted();
	const sessionHosts = useApp(selectHosts);
	const globalClients = useGlobalExtensionUi((s) => s.clients);

	// Sync backend-wide global extension UI clients and states when supported.
	useEffect(() => {
		if (!globalEnabled || connection?.status !== "connected") {
			clearGlobalExtensionUi();
			return;
		}
		const client = getClient();
		let alive = true;
		void client
			.request("extensions.globalUi", {})
			.then(({ clients, states }) => {
				if (alive) setGlobalExtensionUiSnapshot(clients, states);
			})
			.catch((error) => console.warn("[extension global ui] initial load failed", error));
		const unsubscribe = client.onGlobalEvent((event) => {
			if (!alive) return;
			if (event.type === "global_extension_client_changed") setGlobalExtensionClient(event.namespace, event.client);
			else if (event.type === "global_extension_state_changed") setGlobalExtensionState(event.namespace, event.state);
		});
		return () => {
			alive = false;
			unsubscribe();
		};
	}, [globalEnabled, connection]);

	const hosts = (() => {
		const parsed = JSON.parse(sessionHosts) as { tabs: Host[]; settings: Host[] };
		const settings = new Map<string, Host>();
		for (const [namespace, client] of Object.entries(globalClients)) {
			settings.set(namespace, { namespace, client });
		}
		for (const host of parsed.settings) {
			if (!settings.has(host.namespace)) settings.set(host.namespace, host);
		}
		return JSON.stringify({ tabs: parsed.tabs, settings: [...settings.values()] });
	})();

	// Trusted modules, one per namespace; kept across effect runs while their code is unchanged.
	const active = useRef(new Map<string, Promise<Activation>>());
	useEffect(() => {
		const { settings } = JSON.parse(hosts) as { settings: Host[] };
		const wanted = new Map<string, Host>();
		if (enabled && trusted) for (const host of settings) if (host.client.moduleHash) wanted.set(host.namespace, host);
		for (const [namespace, activation] of active.current) {
			const host = wanted.get(namespace);
			void activation.then((a) => {
				if (!host || a.key !== `${namespace}\0${host.client.moduleHash}`) a.dispose();
			});
			if (!host) active.current.delete(namespace);
		}
		for (const [namespace, host] of wanted) {
			const key = `${namespace}\0${host.client.moduleHash}`;
			const current = active.current.get(namespace);
			const next = (current ?? Promise.resolve(undefined)).then((a) =>
				a?.key === key ? a : activateModule(host.sessionId, namespace, host.client.moduleHash as string),
			);
			active.current.set(namespace, next);
		}
	}, [enabled, trusted, hosts]);
	useEffect(() => {
		const map = active.current;
		return () => {
			for (const activation of map.values()) void activation.then((a) => a.dispose());
			map.clear();
		};
	}, []);

	// Declared contributions run in iframes, except for namespaces whose trusted module is active instead.
	useEffect(() => {
		if (!enabled) return;
		const { tabs, settings } = JSON.parse(hosts) as { tabs: Host[]; settings: Host[] };
		const viaModule = (host: Host) => trusted && Boolean(host.client.moduleHash);
		const disposers: (() => void)[] = [];
		let index = 0;
		const add = (host: Host, slot: ExtensionClientContribution["slot"]) => {
			if (viaModule(host)) return;
			for (const item of host.client.contributes)
				if (item.slot === slot) disposers.push(register(host.sessionId, host.namespace, host.client, item, index++));
		};
		for (const host of tabs) add(host, "sidePanel.tab");
		for (const host of settings) add(host, "settings.section");
		return () => {
			for (const dispose of disposers) dispose();
		};
	}, [enabled, trusted, hosts]);
}
