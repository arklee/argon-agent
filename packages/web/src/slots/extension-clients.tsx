import type { ExtensionClientContribution, ExtensionClientInfo } from "@argon/shared";
import { Puzzle } from "lucide-react";
import { useEffect } from "react";
import { useApp } from "@/stores/app";
import { ExtensionFrame } from "./ExtensionFrame";
import { registerSlot, type SidePanelTabProps } from "./registry";

/**
 * Slot entries declared by extension clients (decisions D28 S5). The session in view lists its clients in
 * `extensionClients`; each contribution becomes a slot entry rendering the client in an ExtensionFrame. They come
 * and go with the session's extensions, so they need no owner. Text is the extension's own (not translated).
 */

/** Keys are prefixed so an extension cannot replace a built-in entry. */
const entryId = (namespace: string, id: string) => `ext:${namespace}:${id}`;

function register(
	sessionId: string,
	namespace: string,
	client: ExtensionClientInfo,
	item: ExtensionClientContribution,
	index: number,
): () => void {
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
	const Section = () => <ExtensionFrame {...common} cwd={useApp.getState().sessionStates[sessionId]?.cwd} autoHeight />;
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
	sessionId: string;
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

/** Keeps the extension slot entries in step with the loaded sessions. Mount once. */
export function useExtensionClientSlots(): void {
	const enabled = useApp(
		(s) => s.connection?.status === "connected" && s.connection.capabilities.includes("ui.extensions.client"),
	);
	const hosts = useApp(selectHosts);
	useEffect(() => {
		if (!enabled) return;
		const { tabs, settings } = JSON.parse(hosts) as { tabs: Host[]; settings: Host[] };
		const disposers: (() => void)[] = [];
		let index = 0;
		const add = (host: Host, slot: ExtensionClientContribution["slot"]) => {
			for (const item of host.client.contributes)
				if (item.slot === slot) disposers.push(register(host.sessionId, host.namespace, host.client, item, index++));
		};
		for (const host of tabs) add(host, "sidePanel.tab");
		for (const host of settings) add(host, "settings.section");
		return () => {
			for (const dispose of disposers) dispose();
		};
	}, [enabled, hosts]);
}
