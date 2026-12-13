import type { Dispose, GuiComposer, MentionItem, MentionSource, SessionRef } from "@argon/gui-sdk";
import { useEffect, useMemo, useState } from "react";
import { create } from "zustand";
import type { Suggestion } from "@/components/SlashCompletion";
import { captureComposer } from "@/lib/composer-insert";
import { useGlobalExtensionUi } from "@/slots/global-ui";
import { isOwnerAvailable, type SlotOwner, useSlots } from "@/slots/registry";
import { useApp } from "@/stores/app";
import { GuiError } from "../runtime/lifecycle";
import type { Bindings } from "./bindings";

interface RegisteredMention {
	readonly id: string;
	readonly bindings: Bindings;
	readonly owner: SlotOwner;
	readonly discovery: number;
	readonly source: MentionSource;
}

let mentionSeq = 0;

export const useMentionSources = create<{ entries: RegisteredMention[] }>(() => ({ entries: [] }));

export function createComposer(bindings: Bindings, owner: SlotOwner): GuiComposer {
	const { instance } = bindings;
	const pending = new Set<RegisteredMention>();
	let published = false;

	const removeAll = () => {
		if (pending.size === 0) return;
		const targets = new Set(pending);
		pending.clear();
		if (published) {
			useMentionSources.setState((s) => ({ entries: s.entries.filter((e) => !targets.has(e)) }));
		}
		published = false;
	};

	instance.signal.addEventListener("abort", removeAll, { once: true });
	instance.beforeCommit(() => {
		if (instance.signal.aborted || pending.size === 0) return;
		published = true;
		const items = [...pending];
		useMentionSources.setState((s) => ({ entries: [...s.entries, ...items] }));
	});

	const api: GuiComposer = {
		getText(scope) {
			bindings.requireAlive(scope);
			if (scope.kind !== "session") throw new GuiError("forbidden");
			const composer = captureComposer(scope.owner.id);
			if (!composer) throw new GuiError("unavailable");
			return composer.getText();
		},
		setText(scope, text) {
			if (typeof text !== "string") throw new GuiError("invalid");
			const sessionId = bindings.requireWritable(scope);
			const composer = captureComposer(sessionId);
			if (!composer?.setText(text)) throw new GuiError("unavailable");
		},
		insertText(scope, text) {
			if (typeof text !== "string") throw new GuiError("invalid");
			const sessionId = bindings.requireWritable(scope);
			const composer = captureComposer(sessionId);
			if (!composer?.insertText(text)) throw new GuiError("unavailable");
		},
		registerMention(source): Dispose {
			if (published || instance.signal.aborted) throw new GuiError("stale");
			if (typeof source !== "function") throw new GuiError("invalid");
			const entry: RegisteredMention = {
				id: `${instance.id}:mention:${++mentionSeq}`,
				bindings,
				owner: { ...owner, target: "session" },
				discovery: instance.order + 1,
				source,
			};
			pending.add(entry);
			return instance.onDispose(() => {
				if (!pending.delete(entry)) return;
				if (published) {
					useMentionSources.setState((s) => ({ entries: s.entries.filter((e) => e !== entry) }));
				}
			});
		},
	};
	return Object.freeze(api);
}

function isValidMentionItem(item: unknown): item is MentionItem {
	if (!item || typeof item !== "object") return false;
	const candidate = item as Partial<MentionItem>;
	return (
		typeof candidate.id === "string" &&
		candidate.id.length > 0 &&
		typeof candidate.name === "string" &&
		candidate.name.length > 0 &&
		!/\s/.test(candidate.name) &&
		(candidate.label === undefined || typeof candidate.label === "string") &&
		(candidate.description === undefined || typeof candidate.description === "string") &&
		(candidate.badge === undefined || typeof candidate.badge === "string")
	);
}

const noCapabilities: readonly string[] = [];

export function usePluginMentionSuggestions(sessionId: string, text: string, cursor: number): Suggestion[] {
	const entries = useMentionSources((s) => s.entries);
	const globalExtensions = useSlots((s) => s.globalExtensions);
	const globalClients = useGlobalExtensionUi((s) => s.clients);
	const capabilities = useApp((s) =>
		s.connection?.status === "connected" ? s.connection.capabilities : noCapabilities,
	);
	const cwd = useApp((s) => s.sessionStates[sessionId]?.cwd);
	const readOnly = useApp((s) => !!s.sessionStates[sessionId]?.readOnly);
	const loadedExtensions = useApp((s) => s.sessionStates[sessionId]?.loadedExtensions);
	const extensionClients = useApp((s) => s.sessionStates[sessionId]?.extensionClients);
	const builtinSubagentTools = useApp((s) => s.sessionStates[sessionId]?.builtinSubagentTools);
	const present = useApp((s) => !!s.sessionStates[sessionId] && !s.unloadedSessions[sessionId]);

	const textBeforeCursor = text.slice(0, cursor);
	const match = /(?:^|[\s(["'])@([A-Za-z0-9][\w.-]*)?$/.exec(textBeforeCursor);
	const query = match ? (match[1] ?? "") : undefined;
	const atStart = match ? match.index === 0 : false;
	const tokenLength = match ? 1 + (match[1]?.length ?? 0) : 0;

	const eligible = useMemo(() => {
		if (query === undefined || !present || cwd === undefined) return [];
		const session = { loadedExtensions, extensionClients, builtinSubagentTools };
		return [...entries]
			.sort((a, b) => a.discovery - b.discovery)
			.filter((entry) => isOwnerAvailable(entry.owner, { capabilities, globalExtensions, globalClients, session }));
	}, [
		query,
		present,
		cwd,
		entries,
		capabilities,
		globalExtensions,
		globalClients,
		loadedExtensions,
		extensionClients,
		builtinSubagentTools,
	]);

	const [results, setResults] = useState<{ forKey: string; items: { sourceId: string; item: MentionItem }[] }>();
	const key = `${sessionId}:${cursor}:${text}`;

	useEffect(() => {
		if (query === undefined || eligible.length === 0 || cwd === undefined) {
			setResults(undefined);
			return;
		}
		const controller = new AbortController();
		const sessionRef: SessionRef = { id: sessionId, cwd, readOnly };
		const disposers: Dispose[] = [];

		const run = async () => {
			const collected: { sourceId: string; item: MentionItem }[] = [];
			await Promise.all(
				eligible.map(async (entry) => {
					const namespace = entry.owner.client?.namespace;
					const declaration = namespace ? extensionClients?.[namespace] : undefined;
					const bound = entry.bindings.bind(
						{ kind: "session", owner: sessionRef, display: sessionRef },
						entry.owner,
						declaration,
					);
					disposers.push(bound.dispose);
					if (bound.scope.kind !== "session") return;
					const signal = AbortSignal.any([controller.signal, bound.scope.signal]);
					try {
						const raw = await entry.source(bound.scope, { query, atStart, signal });
						if (signal.aborted || !Array.isArray(raw)) return;
						for (const item of raw) {
							if (isValidMentionItem(item)) collected.push({ sourceId: entry.id, item });
						}
					} catch {
						// Ignore failing mention sources so built-in @file and other providers keep working.
					}
				}),
			);
			if (!controller.signal.aborted) {
				setResults({ forKey: key, items: collected });
			}
		};

		void run();
		return () => {
			controller.abort();
			for (const dispose of disposers) dispose();
		};
	}, [query, atStart, eligible, sessionId, cwd, readOnly, extensionClients, key]);

	return useMemo(() => {
		if (query === undefined || results?.forKey !== key) return [];
		const start = cursor - tokenLength;
		const rest = text.slice(cursor).replace(/^\S*/, "");
		return results.items.slice(0, 20).map(({ sourceId, item }) => {
			const inserted = `@${item.name} `;
			return {
				key: `${sourceId}:${item.id}`,
				label: item.label ?? `@${item.name}`,
				description: item.description,
				badge: item.badge,
				kind: "mention" as const,
				apply: text.slice(0, start) + inserted + rest.replace(/^\s+/, ""),
				cursor: start + inserted.length,
			};
		});
	}, [query, results, key, cursor, tokenLength, text]);
}
