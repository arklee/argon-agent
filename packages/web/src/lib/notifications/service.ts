import {
	type AgentClient,
	type ConnectionState,
	type DesktopNotificationTarget,
	isNotificationContent,
	isNotificationKey,
	type SessionSummary,
	type SystemNotificationEvent,
} from "@argon/shared";
import { platform } from "./platform";
import { type Category, presentation, shouldShow } from "./policy";
import { useNotificationPreferences } from "./preferences";

type Connected = Extract<ConnectionState, { status: "connected" }>;
interface Host {
	sessions: SessionSummary[];
	activeSessionId?: string;
	openSession(summary: SessionSummary): Promise<void>;
}
interface Slot {
	id: string;
	sessionId?: string;
	category: Category;
}

/** Only resolve against a fresh listing from this connection. Never open a path from IPC. */
export function resolveTarget(target: DesktopNotificationTarget, sessions: SessionSummary[]) {
	const match = sessions.find((s) => s.sessionId === target.sessionId);
	if (match && (!target.sessionPath || match.sessionPath === target.sessionPath)) return match;
	return target.sessionPath ? sessions.find((s) => s.sessionPath === target.sessionPath) : undefined;
}

/** A single connected epoch. No replay or synthesis of events from session state. */
export function notificationService(
	client: AgentClient,
	connection: Connected,
	get: () => Host,
	unavailable: () => void,
) {
	const environmentId = connection.environment.id;
	const { instanceId } = connection;
	let disposed = false;
	const seen = new Set<string>();
	const slots = new Map<string, Slot>();
	const foreground = () => document.visibilityState === "visible" && document.hasFocus();
	function close(key: string) {
		const slot = slots.get(key);
		if (!slot) return;
		slots.delete(key);
		void platform.close(slot.id);
	}
	function viewed() {
		if (!foreground()) return;
		for (const [key, { sessionId }] of slots) if (!sessionId || sessionId === get().activeSessionId) close(key);
	}
	async function navigate(id: string, target?: DesktopNotificationTarget) {
		if (disposed) return;
		for (const [key, slot] of slots) if (id === slot.id) close(key);
		if (!target) return;
		if (
			!connection.capabilities.includes("system.notifications") ||
			target.environmentId !== environmentId ||
			target.instanceId !== instanceId
		)
			return unavailable();
		try {
			const { sessions } = await client.request("sessions.list", { includeEmptyId: target.sessionId });
			if (disposed) return;
			const summary = resolveTarget(target, sessions);
			if (!summary) return unavailable();
			await get().openSession(summary);
		} catch {
			if (!disposed) unavailable();
		}
	}
	const offClick = platform.onClick((id, target) => void navigate(id, target));
	const offPreferences = useNotificationPreferences.subscribe((prefs, old) => {
		const rank = { hidden: 0, name: 1, full: 2 };
		for (const [key, slot] of slots) {
			if (
				rank[prefs.preview] < rank[old.preview] ||
				!shouldShow(prefs, slot.category, slot.sessionId, {
					foreground: foreground(),
					activeSessionId: get().activeSessionId,
				})
			)
				close(key);
		}
	});
	window.addEventListener("focus", viewed);
	document.addEventListener("visibilitychange", viewed);

	function receive({ eventId, notice }: SystemNotificationEvent) {
		if (disposed || !connection.capabilities.includes("system.notifications") || seen.has(eventId)) return;
		seen.add(eventId);
		if (seen.size > 1024) seen.delete(seen.values().next().value!);
		const session = notice.kind === "extension" && notice.scope === "global" ? undefined : notice;
		const sessionId = session?.sessionId;
		let key: string;
		let category: Category;
		switch (notice.kind) {
			case "work_started":
			case "work_ended":
				key = JSON.stringify(["work", sessionId]);
				close(key);
				if (notice.kind === "work_started" || notice.result === "stopped") return;
				category = notice.result;
				break;
			case "input_requested":
			case "input_resolved":
				key = JSON.stringify(["input", sessionId, notice.interactionId]);
				if (notice.kind === "input_resolved") return close(key);
				if (slots.has(key)) return;
				category = "input";
				break;
			case "extension":
				if (!isNotificationKey(notice.namespace) || !isNotificationKey(notice.id)) return;
				key = JSON.stringify(["extension", notice.scope, sessionId, notice.namespace, notice.id]);
				if (notice.op === "close") return close(key);
				if (!isNotificationContent(notice.content)) return;
				close(key);
				category = "extension";
				break;
			default:
				return;
		}
		const prefs = useNotificationPreferences.getState();
		const { activeSessionId, sessions } = get();
		if (
			!shouldShow(prefs, category, sessionId, { foreground: foreground(), activeSessionId }) ||
			!globalThis.crypto?.randomUUID
		)
			return;
		const name = sessions.find((s) => s.sessionId === sessionId)?.name;
		const target = session
			? { environmentId, instanceId, sessionId: session.sessionId, sessionPath: session.sessionPath }
			: undefined;
		// Each delivery has a fresh physical ID. An old async completion can't close its replacement.
		const id = crypto.randomUUID();
		if (slots.size >= 64) close(slots.keys().next().value!);
		slots.set(key, { id, category, sessionId });
		void platform
			.show({ id, target, ...presentation(notice, category, prefs, name) }, JSON.stringify([environmentId, key]))
			.then((ok) => {
				if (slots.get(key)?.id !== id) {
					if (ok) void platform.close(id);
				} else if (!ok) slots.delete(key);
			});
	}
	return {
		receive,
		viewed,
		dispose() {
			if (disposed) return;
			disposed = true;
			offClick();
			offPreferences();
			window.removeEventListener("focus", viewed);
			document.removeEventListener("visibilitychange", viewed);
			for (const key of slots.keys()) close(key);
		},
	};
}
