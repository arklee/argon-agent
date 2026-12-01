import type { ExtensionClientInfo } from "@argon/shared";
import { create } from "zustand";

interface GlobalExtensionUiState {
	clients: Record<string, ExtensionClientInfo>;
	states: Record<string, unknown>;
}

/** Backend-wide extension UI clients and states (available even with no open session). */
export const useGlobalExtensionUi = create<GlobalExtensionUiState>(() => ({
	clients: {},
	states: {},
}));

export function setGlobalExtensionUiSnapshot(
	clients: Record<string, ExtensionClientInfo>,
	states: Record<string, unknown>,
): void {
	useGlobalExtensionUi.setState({ clients, states });
}

export function setGlobalExtensionClient(namespace: string, client: ExtensionClientInfo | undefined): void {
	useGlobalExtensionUi.setState((prev) => {
		const clients = { ...prev.clients };
		if (client) clients[namespace] = client;
		else delete clients[namespace];
		return { clients };
	});
}

export function setGlobalExtensionState(namespace: string, state: unknown): void {
	useGlobalExtensionUi.setState((prev) => {
		const states = { ...prev.states };
		if (state === undefined) delete states[namespace];
		else states[namespace] = state;
		return { states };
	});
}

export function clearGlobalExtensionUi(): void {
	useGlobalExtensionUi.setState({ clients: {}, states: {} });
}
