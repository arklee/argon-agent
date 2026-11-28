/**
 * Unsent composer text, kept per backend environment in localStorage so it survives switching
 * sessions and the full-page reload that switching environments does (docs/remote.md "切换环境").
 * Keyed by session path (stable across reloads); a session without a file yet falls back to its cwd.
 */

import type { SessionState } from "@argon/shared";

const MAX_DRAFTS = 50;

interface Stored {
	[key: string]: { text: string; at: number };
}

const storageKey = (environmentId: string) => `argon.drafts.${environmentId}`;

export function draftKey(session: Pick<SessionState, "sessionPath" | "cwd">): string {
	return session.sessionPath ?? `new:${session.cwd}`;
}

function read(environmentId: string): Stored {
	try {
		const parsed = JSON.parse(localStorage.getItem(storageKey(environmentId)) ?? "{}") as unknown;
		return parsed && typeof parsed === "object" ? (parsed as Stored) : {};
	} catch {
		return {};
	}
}

export function loadDraft(environmentId: string | undefined, key: string): string {
	if (!environmentId) return "";
	const entry = read(environmentId)[key];
	return typeof entry?.text === "string" ? entry.text : "";
}

export function saveDraft(environmentId: string | undefined, key: string, text: string): void {
	if (!environmentId) return;
	const drafts = read(environmentId);
	if (text.trim()) drafts[key] = { text, at: Date.now() };
	else if (key in drafts) delete drafts[key];
	else return;
	const keys = Object.keys(drafts);
	if (keys.length > MAX_DRAFTS) {
		keys.sort((a, b) => drafts[a]!.at - drafts[b]!.at);
		for (const old of keys.slice(0, keys.length - MAX_DRAFTS)) delete drafts[old];
	}
	try {
		if (Object.keys(drafts).length === 0) localStorage.removeItem(storageKey(environmentId));
		else localStorage.setItem(storageKey(environmentId), JSON.stringify(drafts));
	} catch {
		// Storage full or unavailable: drafts are a convenience, never block typing.
	}
}
