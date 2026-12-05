import { useEffect, useRef } from "react";
import { getClient, useApp } from "@/stores/app";
import { useGlobalExtensionUi } from "./global-ui";

/**
 * Frontend half of the extension UI channel (decisions D28). A pi extension serves a namespace through
 * `argon:ui:serve`, publishes state through `argon:ui:state` and pushes events through `argon:ui:event`;
 * GUI code reaches it with these helpers. Everything is scoped to the session in view.
 */

/** Whether the backend offers the channel. */
export function useExtensionChannel(): boolean {
	return useApp((s) => s.connection?.status === "connected" && s.connection.capabilities.includes("ui.extensions"));
}

/** The state an extension published for `namespace` (session in view first, then global host). */
export function useExtensionState<T = unknown>(namespace: string): T | undefined {
	const sessionState = useApp((s) =>
		s.activeSessionId ? s.sessionStates[s.activeSessionId]?.extensionStates?.[namespace] : undefined,
	);
	const globalState = useGlobalExtensionUi((s) => s.states[namespace]);
	return (sessionState !== undefined ? sessionState : globalState) as T | undefined;
}

/**
 * Calls a method the extension serves under `namespace`. Targets `sessionId` when given; otherwise uses the
 * active session if it hosts `namespace`, or falls back to the backend-wide global extension host.
 */
export async function callExtension<T = unknown>(
	namespace: string,
	method: string,
	params?: unknown,
	sessionId?: string,
): Promise<T> {
	let targetSessionId = sessionId;
	if (targetSessionId === undefined) {
		const active = useApp.getState().activeSessionId;
		const sessionHasNamespace = active
			? Boolean(useApp.getState().sessionStates[active]?.extensionClients?.[namespace])
			: false;
		const globalHasNamespace = Boolean(useGlobalExtensionUi.getState().clients[namespace]);
		if (sessionHasNamespace) targetSessionId = active;
		else if (!globalHasNamespace) targetSessionId = active;
	}
	const { result } = await getClient().request("extensions.call", {
		...(targetSessionId ? { sessionId: targetSessionId } : {}),
		namespace,
		method,
		params,
	});
	return result as T;
}

/** Runs `listener` for each `extension_event` (session in view) or `global_extension_event` of `namespace`. */
export function useExtensionEvent(
	namespace: string,
	name: string | undefined,
	listener: (data: unknown, name: string) => void,
): void {
	const sessionId = useApp((s) => s.activeSessionId);
	const latest = useRef(listener);
	latest.current = listener;
	useEffect(() => {
		const client = getClient();
		const unsubSession = sessionId
			? client.onSessionEvent(({ sessionId: id, event }) => {
					if (id !== sessionId || event.type !== "extension_event" || event.namespace !== namespace) return;
					if (name === undefined || event.name === name) latest.current(event.data, event.name);
				})
			: undefined;
		const unsubGlobal = client.onGlobalEvent((event) => {
			if (event.type !== "global_extension_event" || event.namespace !== namespace) return;
			if (name === undefined || event.name === name) latest.current(event.data, event.name);
		});
		return () => {
			unsubSession?.();
			unsubGlobal();
		};
	}, [sessionId, namespace, name]);
}
