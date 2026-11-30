import { useEffect, useRef } from "react";
import { getClient, useActiveSession, useApp } from "@/stores/app";

/**
 * Frontend half of the extension UI channel (decisions D28). A pi extension serves a namespace through
 * `argon:ui:serve`, publishes state through `argon:ui:state` and pushes events through `argon:ui:event`;
 * GUI code reaches it with these helpers. Everything is scoped to the session in view.
 */

/** Whether the backend offers the channel. */
export function useExtensionChannel(): boolean {
	return useApp((s) => s.connection?.status === "connected" && s.connection.capabilities.includes("ui.extensions"));
}

/** The state an extension published for `namespace` in the session in view; undefined until it does. */
export function useExtensionState<T = unknown>(namespace: string): T | undefined {
	return useActiveSession()?.extensionStates?.[namespace] as T | undefined;
}

/** Calls a method the extension serves under `namespace` in the session `sessionId` (default: the one in view). */
export async function callExtension<T = unknown>(
	namespace: string,
	method: string,
	params?: unknown,
	sessionId = useApp.getState().activeSessionId,
): Promise<T> {
	if (!sessionId) throw new Error("No session");
	const { result } = await getClient().request("extensions.call", { sessionId, namespace, method, params });
	return result as T;
}

/** Runs `listener` for each `extension_event` of `namespace` (and `name`, if given) in the session in view. */
export function useExtensionEvent(
	namespace: string,
	name: string | undefined,
	listener: (data: unknown, name: string) => void,
): void {
	const sessionId = useApp((s) => s.activeSessionId);
	const latest = useRef(listener);
	latest.current = listener;
	useEffect(() => {
		if (!sessionId) return;
		return getClient().onSessionEvent(({ sessionId: id, event }) => {
			if (id !== sessionId || event.type !== "extension_event" || event.namespace !== namespace) return;
			if (name === undefined || event.name === name) latest.current(event.data, event.name);
		});
	}, [sessionId, namespace, name]);
}
