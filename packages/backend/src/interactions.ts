/**
 * Pending user interactions owned by the backend. They survive client disconnects: any client that
 * (re)attaches sees them in the snapshot and can answer. Answers are accepted once.
 */

import { randomUUID } from "node:crypto";
import type { Interaction, InteractionResponse, TuiAction, TuiActionResult } from "@argon/shared";
import { validateAskResponse } from "./ask-response.ts";

type DistributiveOmit<T, K extends PropertyKey> = T extends unknown ? Omit<T, K> : never;
export type InteractionDraft = DistributiveOmit<Interaction, "id" | "createdAt" | "expiresAt">;

type LiveAction = (revision: number, action: TuiAction) => TuiActionResult;

interface PendingInteraction {
	liveAction?: LiveAction;
	interaction: Interaction;
	resolve: (response: InteractionResponse) => void;
}

export interface InteractionHost {
	onRequested(interaction: Interaction): void;
	onResolved(interactionId: string): void;
	onUpdated?(interaction: Interaction): void;
}

interface WaitingSubscriber {
	filter: (interaction: Interaction) => boolean;
	listener: (waiting: boolean) => void;
	lastWaiting: boolean;
}

export class InteractionBroker {
	private readonly cancellationListeners = new Map<() => void, boolean>();
	private readonly pending = new Map<string, PendingInteraction>();
	private readonly waitingSubscribers = new Set<WaitingSubscriber>();

	constructor(private readonly host: InteractionHost) {}

	request(
		draft: InteractionDraft,
		options: { timeoutMs?: number; signal?: AbortSignal; fallback: InteractionResponse },
	): Promise<InteractionResponse> {
		const id = randomUUID();
		const createdAt = Date.now();
		const interaction = {
			...draft,
			id,
			createdAt,
			expiresAt: options.timeoutMs ? createdAt + options.timeoutMs : undefined,
		} as Interaction;

		return new Promise<InteractionResponse>((resolve) => {
			let timer: ReturnType<typeof setTimeout> | undefined;
			const finish = (response: InteractionResponse) => {
				if (!this.pending.delete(id)) return;
				clearTimeout(timer);
				options.signal?.removeEventListener("abort", onAbort);
				this.notifyWaiting();
				this.host.onResolved(id);
				resolve(response);
			};
			const onAbort = () => finish(options.fallback);
			if (options.signal?.aborted) {
				resolve(options.fallback);
				return;
			}
			options.signal?.addEventListener("abort", onAbort, { once: true });
			if (options.timeoutMs) timer = setTimeout(() => finish(options.fallback), options.timeoutMs);
			this.pending.set(id, { interaction, resolve: finish });
			this.notifyWaiting();
			this.host.onRequested(interaction);
		});
	}

	/** Backend-owned interaction; cancellation invokes its component's dismiss callback. */
	requestLive(draft: Extract<InteractionDraft, { kind: "tui" }>, dismiss: () => void, liveAction: LiveAction) {
		const interaction: Interaction = { ...draft, id: randomUUID(), createdAt: Date.now() };
		this.pending.set(interaction.id, { interaction, resolve: dismiss, liveAction });
		this.notifyWaiting();
		this.host.onRequested(interaction);
		return interaction.id;
	}

	/** The broker presenting the interaction may host a component created by a child runtime. */
	tuiAction(id: string, revision: number, action: TuiAction): TuiActionResult {
		return this.pending.get(id)?.liveAction?.(revision, action) ?? { ok: false, reason: "gone" };
	}

	updateLive(interaction: Extract<Interaction, { kind: "tui" }>): void {
		const pending = this.pending.get(interaction.id);
		if (pending?.interaction.kind !== "tui") return;
		pending.interaction = interaction;
		this.host.onUpdated?.(interaction);
	}

	resolveLive(id: string): void {
		if (this.pending.get(id)?.interaction.kind !== "tui") return;
		this.pending.delete(id);
		this.notifyWaiting();
		this.host.onResolved(id);
	}

	/** Returns false when the interaction is no longer pending (already answered, expired, cancelled). */
	respond(interactionId: string, response: InteractionResponse): boolean {
		const pending = this.pending.get(interactionId);
		if (!pending || pending.interaction.kind === "tui") return false;
		pending.resolve(
			pending.interaction.kind === "ask" ? validateAskResponse(pending.interaction.prompts, response) : response,
		);
		return true;
	}

	/** Include custom factories that have not produced a component yet. */
	onCancel(listener: () => void, isSubagent = false): () => void {
		this.cancellationListeners.set(listener, isSubagent);
		return () => {
			this.cancellationListeners.delete(listener);
		};
	}

	/** Cancel only the parent session's own interactions, leaving background subagent interactions pending. */
	cancelParent(): void {
		for (const [listener, isSubagent] of [...this.cancellationListeners]) {
			if (!isSubagent) listener();
		}
		for (const pending of [...this.pending.values()]) {
			if (!pending.interaction.subagent) pending.resolve({ cancelled: true });
		}
	}

	cancelAll(): void {
		for (const listener of [...this.cancellationListeners.keys()]) listener();
		for (const pending of [...this.pending.values()]) pending.resolve({ cancelled: true });
	}

	list(): Interaction[] {
		return [...this.pending.values()].map((p) => p.interaction);
	}

	isWaiting(filter: (interaction: Interaction) => boolean = () => true): boolean {
		for (const pending of this.pending.values()) {
			if (filter(pending.interaction)) return true;
		}
		return false;
	}

	/** Notify when whether any matching interaction is pending flips between false and true. */
	subscribeWaiting(filter: (interaction: Interaction) => boolean, listener: (waiting: boolean) => void): () => void {
		const sub: WaitingSubscriber = {
			filter,
			listener,
			lastWaiting: this.isWaiting(filter),
		};
		this.waitingSubscribers.add(sub);
		return () => {
			this.waitingSubscribers.delete(sub);
		};
	}

	private notifyWaiting(): void {
		for (const sub of [...this.waitingSubscribers]) {
			const next = this.isWaiting(sub.filter);
			if (next !== sub.lastWaiting) {
				sub.lastWaiting = next;
				sub.listener(next);
			}
		}
	}
}

/** Route child interactions through the parent broker with a stable origin. */
export function attributedBroker(
	broker: InteractionBroker,
	subagent: { id: string; handle: string },
): InteractionBroker {
	return new Proxy(broker, {
		get(target, property) {
			if (property === "request")
				return (draft: InteractionDraft, options: Parameters<InteractionBroker["request"]>[1]) =>
					target.request({ ...draft, subagent }, options);
			if (property === "requestLive")
				return (draft: Extract<InteractionDraft, { kind: "tui" }>, dismiss: () => void, action: LiveAction) =>
					target.requestLive({ ...draft, subagent }, dismiss, action);
			if (property === "updateLive")
				return (interaction: Extract<Interaction, { kind: "tui" }>) => target.updateLive({ ...interaction, subagent });
			if (property === "onCancel") return (listener: () => void) => target.onCancel(listener, true);
			const value = Reflect.get(target, property, target);
			return typeof value === "function" ? value.bind(target) : value;
		},
	});
}
