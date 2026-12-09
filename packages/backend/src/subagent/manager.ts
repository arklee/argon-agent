import { randomBytes } from "node:crypto";
import type { SubagentRecord, SubagentSteerDisposition } from "@argon/shared";
import type { SessionEntry } from "@earendil-works/pi-coding-agent";
import { log } from "../log.ts";
import { effectiveSubagentSettings } from "./agents.ts";
import { resolveInheritContext } from "./fork.ts";
import { type OutboxParent, SubagentOutbox } from "./outbox.ts";
import {
	type ChildSessionHandle,
	type RunSubagentDeps,
	type RunSubagentInput,
	runSubagent,
	type SingleSubagentResult,
} from "./runner.ts";

export type Spec = RunSubagentInput & {
	description: string;
	origin?: "tool" | "mention";
	toolCallId?: string;
	background?: boolean;
};
interface Entry {
	record: SubagentRecord;
	spec?: Spec;
	controller: AbortController;
	child?: ChildSessionHandle;
	queuedSteers: string[];
	settled: Promise<SingleSubagentResult>;
	resolve: (result: SingleSubagentResult) => void;
	result?: SingleSubagentResult;
	backgrounded: Promise<void>;
	resolveBackgrounded: () => void;
	lastEmit: number;
	priorToolUses?: number;
	priorTokens?: number;
	poolSlot?: boolean;
	owned?: boolean;
	completedOffBranch?: boolean;
	resultPersistedRound?: number;
	timer?: ReturnType<typeof setTimeout>;
}

export interface PersistedResult {
	content: string;
	error?: string;
	summary?: SingleSubagentResult["summary"];
}
export interface PersistedSubagent {
	record: SubagentRecord;
	result?: PersistedResult;
}

/** Fold the current branch in order; a result belongs to its own round only. */
export function foldSubagentEntries(entries: readonly SessionEntry[]): PersistedSubagent[] {
	const folded = new Map<string, PersistedSubagent>();
	for (const entry of entries) {
		if (
			entry.type !== "custom" ||
			entry.customType !== "argon.subagent" ||
			!entry.data ||
			typeof entry.data !== "object"
		)
			continue;
		const data = entry.data as Partial<PersistedSubagent>;
		if (!data.record || typeof data.record.id !== "string" || typeof data.record.handle !== "string") continue;
		const previous = folded.get(data.record.id);
		folded.set(data.record.id, {
			record: data.record,
			result: data.result ?? (previous?.record.round === data.record.round ? previous.result : undefined),
		});
	}
	return [...folded.values()];
}

/** Owns the in-memory rounds associated with one parent session. */
export class SubagentManager {
	private entries = new Map<string, Entry>();
	private detached = new Map<string, Entry>();
	private queue: Entry[] = [];
	private activeBackground = 0;
	private disposed = false;
	private disposing = false;
	private visible = new Set<string>();
	private lastActive = false;
	readonly outbox: SubagentOutbox;
	constructor(
		private deps: RunSubagentDeps,
		parent: OutboxParent,
		private emit: (record: SubagentRecord) => void,
		private persist?: (record: SubagentRecord, result?: PersistedResult) => void,
		private restoreSpec?: (record: SubagentRecord) => Promise<Spec>,
		private onActiveChanged?: (record: SubagentRecord) => void,
	) {
		this.outbox = new SubagentOutbox(parent, (record) => {
			this.persistRecord(record);
			this.publish(record);
		});
	}
	private publish(record: SubagentRecord): void {
		if (!this.disposed && this.visible.has(record.id) && this.entries.get(record.id)?.record === record)
			this.emit({ ...record });
	}
	private persistRecord(record: SubagentRecord): void {
		const entry = this.entries.get(record.id);
		if (this.disposed || !this.visible.has(record.id) || entry?.record !== record) return;
		const includeResult = entry.result !== undefined && entry.resultPersistedRound !== record.round;
		if (includeResult) entry.resultPersistedRound = record.round;
		const result = includeResult ? entry.result : undefined;
		this.persist?.(
			{ ...record },
			result ? { content: result.content ?? "", error: result.error, summary: result.summary } : undefined,
		);
	}
	get hasActive(): boolean {
		return [...this.entries.values(), ...this.detached.values()].some(
			(entry) => entry.record.status === "running" || entry.record.status === "queued",
		);
	}
	/** Folded branch state, retaining genuinely active executions when returning to their branch. */
	rebuild(saved: PersistedSubagent[]): SubagentRecord[] {
		this.visible = new Set(saved.map(({ record }) => record.id));
		const held: Array<{ record: SubagentRecord; report: string; commands: number }> = [];
		const records: SubagentRecord[] = [];
		for (const item of saved) {
			let entry = this.entries.get(item.record.id);
			const key = `${item.record.id}:${item.record.round}`;
			const returning = this.detached.get(key);
			if (
				entry?.owned &&
				(entry.record.status === "running" || entry.record.status === "queued") &&
				entry.record.round !== item.record.round
			) {
				this.detached.set(`${entry.record.id}:${entry.record.round}`, entry);
				this.entries.delete(item.record.id);
				entry = undefined;
			}
			if (returning) {
				this.detached.delete(key);
				this.entries.set(item.record.id, returning);
				entry = returning;
			}
			const keepLive =
				entry?.owned &&
				(entry.record.status === "running" ||
					entry.record.status === "queued" ||
					((item.record.status === "running" || item.record.status === "queued") &&
						entry.record.round === item.record.round &&
						entry.completedOffBranch &&
						entry.result));
			if (!entry || !keepLive) {
				const record = { ...item.record };
				const result: SingleSubagentResult | undefined = item.result
					? {
							agent: record.agent,
							task: record.prompt,
							status: record.status === "completed" ? "done" : record.status === "failed" ? "failed" : "aborted",
							tokens: record.tokens ?? 0,
							durationMs: (record.endedAt ?? 0) - (record.startedAt ?? 0),
							...item.result,
						}
					: undefined;
				entry = {
					record,
					result,
					queuedSteers: [],
					lastEmit: 0,
					...(result ? { resultPersistedRound: record.round } : {}),
				} as unknown as Entry;
				this.newRound(entry);
				if (result) entry.resolve(result);
				this.entries.set(record.id, entry);
				if (record.status === "running" || record.status === "queued") {
					record.status = "interrupted";
					record.activity = undefined;
					this.persistRecord(record);
				}
			}
			const record = entry.record;
			if (entry.completedOffBranch) {
				entry.completedOffBranch = false;
				this.persistRecord(record);
			}
			records.push({ ...record });
			if ((record.delivery === "held" || record.delivery === "pending") && entry.result)
				held.push({
					record,
					report: entry.result.content ?? entry.result.error ?? "",
					commands: entry.result.summary?.commands.length ?? 0,
				});
		}
		this.outbox.restore(held);
		return records.map((record) => ({ ...this.entries.get(record.id)!.record }));
	}
	private live(entry: Entry): void {
		const delay = 500 - (Date.now() - entry.lastEmit);
		if (delay <= 0) {
			entry.lastEmit = Date.now();
			this.publish(entry.record);
		} else if (!entry.timer)
			entry.timer = setTimeout(() => {
				entry.timer = undefined;
				entry.lastEmit = Date.now();
				this.publish(entry.record);
			}, delay);
	}
	private change(entry: Entry): void {
		if (entry.timer) clearTimeout(entry.timer);
		entry.timer = undefined;
		entry.lastEmit = Date.now();
		this.persistRecord(entry.record);
		this.publish(entry.record);
		const active = this.hasActive;
		if (active !== this.lastActive) {
			this.lastActive = active;
			this.onActiveChanged?.(entry.record);
		}
	}
	setWaiting(id: string, waiting: boolean): void {
		const entry =
			[...this.detached.values()].find((item) => item.record.id === id && item.record.status === "running") ??
			this.entries.get(id);
		if (!entry || entry.record.waitingApproval === waiting) return;
		entry.record.waitingApproval = waiting;
		this.publish(entry.record);
	}
	resolve(target: string): SubagentRecord | undefined {
		return this.find(target)?.record;
	}
	private find(target: string): Entry | undefined {
		const key = target.toLowerCase();
		return [...this.entries.values()].find(
			(e) => this.visible.has(e.record.id) && (e.record.id === target || e.record.handle.toLowerCase() === key),
		);
	}
	private newRound(entry: Entry): void {
		entry.controller = new AbortController();
		entry.settled = new Promise((resolve) => {
			entry.resolve = resolve;
		});
		entry.backgrounded = new Promise((resolve) => {
			entry.resolveBackgrounded = resolve;
		});
	}
	start(spec: Spec): { record: SubagentRecord; settled: Promise<SingleSubagentResult>; backgrounded: Promise<void> } {
		const settings = effectiveSubagentSettings(this.deps.getSubagentSettings());
		const inherit = resolveInheritContext(settings, spec.inheritContextOverride, spec.agent);
		if (inherit && (spec.modelOverride !== undefined || spec.thinkingOverride !== undefined))
			throw new Error("Drop model and thinking overrides or use inherit_context: false");
		if (inherit) {
			if (!this.deps.captureFork) throw new Error("Cannot capture parent context for this subagent");
			spec = { ...spec, fork: this.deps.captureFork(spec) };
		}
		let id: string;
		do {
			id = (randomBytes(4).readUInt32BE() % 2176782336).toString(36).padStart(6, "0");
		} while (this.entries.has(id));
		const base = spec.name?.trim() || spec.agent.name.toLowerCase();
		let handle = base;
		let suffix = 2;
		while (this.find(handle)) {
			if (spec.name) throw new Error(`Subagent handle already exists: ${base}`);
			handle = `${base}-${suffix++}`;
		}
		const record: SubagentRecord = {
			id,
			handle,
			agent: spec.agent.name,
			agentDisplayName: spec.agent.displayName,
			agentColor: spec.agent.color,
			description: spec.description,
			prompt: spec.task,
			origin: spec.origin ?? "tool",
			toolCallId: spec.toolCallId,
			mode: spec.background === false ? "foreground" : "background",
			status: "queued",
			round: 1,
			inheritContext: inherit,
			...(inherit &&
			(spec.agent.model !== undefined ||
				spec.agent.thinking !== undefined ||
				spec.agent.memory !== undefined ||
				spec.agent.tools !== undefined ||
				spec.agent.extensions !== undefined ||
				spec.agent.mcp !== undefined ||
				spec.agent.skills !== undefined ||
				settings.models?.[spec.agent.name] !== undefined ||
				settings.thinking?.[spec.agent.name] !== undefined)
				? { notes: ["forked: agent model/tools/memory settings ignored, restrictions enforced at call time"] }
				: {}),
			createdAt: Date.now(),
			maxTurns: spec.maxTurnsOverride ?? spec.agent.maxTurns ?? 60,
		};
		const entry = { record, spec, queuedSteers: [], lastEmit: 0, owned: true } as unknown as Entry;
		this.newRound(entry);
		this.entries.set(id, entry);
		this.visible.add(id);
		this.change(entry);
		this.enqueue(entry);
		return { record: { ...record }, settled: entry.settled, backgrounded: entry.backgrounded };
	}
	private enqueue(entry: Entry): void {
		if (entry.record.mode === "foreground") void this.run(entry, false);
		else {
			this.queue.push(entry);
			this.drain();
		}
	}
	private drain(): void {
		const limit = effectiveSubagentSettings(this.deps.getSubagentSettings()).maxConcurrent ?? 8;
		while (this.activeBackground < limit && this.queue.length) {
			const entry = this.queue.shift();
			if (entry) {
				this.activeBackground++;
				entry.poolSlot = true;
				void this.run(entry, true);
			}
		}
	}
	private async run(entry: Entry, pooled: boolean): Promise<void> {
		const r = entry.record;
		r.status = "running";
		r.startedAt = Date.now();
		this.change(entry);
		let result: SingleSubagentResult;
		try {
			result = await runSubagent(this.deps, {
				...entry.spec!,
				identity: { id: r.id, handle: r.handle },
				onActivity: (update) => {
					if (update.turns !== undefined) r.turns = update.turns;
					if (update.toolUses !== undefined) r.toolUses = (entry.priorToolUses ?? 0) + update.toolUses;
					if ("activity" in update) r.activity = update.activity;
					this.live(entry);
				},
				inheritContextOverride: r.inheritContext,
				maxTurnsOverride: r.maxTurns,
				signal: entry.controller.signal,
				onChild: (child) => {
					entry.child = child;
					for (const text of entry.queuedSteers.splice(0))
						void child.steer(text).catch((error) => log.warn("Could not steer subagent", error));
				},
				onProgress: (progress) => {
					const identityChanged = r.sessionId !== progress.sessionId || r.sessionPath !== progress.sessionPath;
					r.sessionId = progress.sessionId;
					r.sessionPath = progress.sessionPath;
					r.model = progress.model;
					r.thinkingLevel = progress.thinkingLevel;
					r.tokens = (entry.priorTokens ?? 0) + progress.tokens;
					if (identityChanged) this.persistRecord(r);
					this.live(entry);
				},
			});
		} catch (error) {
			result = {
				agent: r.agent,
				task: entry.spec!.task,
				status: entry.controller.signal.aborted ? "aborted" : "failed",
				tokens: 0,
				durationMs: 0,
				error: String(error),
			};
		}
		entry.child = undefined;
		entry.result = result;
		entry.completedOffBranch = !this.visible.has(r.id) || this.entries.get(r.id) !== entry;
		r.endedAt = Date.now();
		r.activity = undefined;
		if (result.turnLimitReached) r.notes = [...(r.notes ?? []), "stopped at the turn limit"];
		r.status = result.status === "done" ? "completed" : result.status === "aborted" ? "stopped" : "failed";
		r.sessionId = result.sessionId ?? r.sessionId;
		r.sessionPath = result.sessionPath ?? r.sessionPath;
		r.tokens = (entry.priorTokens ?? 0) + result.tokens;
		r.error = result.error;
		r.resultPreview = result.content?.slice(0, 300);
		r.changedFiles = result.summary?.changedFiles;
		r.failedCommands = result.summary?.failedCommands;
		if (this.disposed) {
			r.delivery = "inline";
		} else if (this.disposing) {
			r.delivery = r.mode === "foreground" ? "inline" : "pending";
			this.change(entry);
		} else if (r.mode === "foreground") {
			r.delivery = "inline";
			this.change(entry);
		} else {
			this.change(entry);
			if (!entry.completedOffBranch)
				this.outbox.enqueue(r, result.content ?? result.error ?? "", result.summary?.commands.length);
			else r.delivery = "pending";
		}
		entry.resolve(result);
		if (pooled || entry.poolSlot) {
			this.activeBackground--;
			entry.poolSlot = false;
		}
		this.drain();
	}
	async steer(target: string, text: string): Promise<SubagentSteerDisposition> {
		return (await this.steerDetailed(target, text, true)).disposition;
	}
	async steerDetailed(
		target: string,
		text: string,
		background = true,
	): Promise<{
		disposition: SubagentSteerDisposition;
		record: SubagentRecord;
		settled: Promise<SingleSubagentResult>;
		backgrounded: Promise<void>;
	}> {
		const entry = this.find(target);
		if (!entry) throw new Error(`Unknown subagent: ${target}`);
		if (entry.record.status === "running") {
			if (entry.child) await entry.child.steer(text);
			else entry.queuedSteers.push(text);
			return {
				disposition: "steered",
				record: { ...entry.record },
				settled: entry.settled,
				backgrounded: entry.backgrounded,
			};
		}
		if (entry.record.status === "queued") {
			entry.queuedSteers.push(text);
			return {
				disposition: "queued",
				record: { ...entry.record },
				settled: entry.settled,
				backgrounded: entry.backgrounded,
			};
		}
		if (!entry.record.sessionPath) throw new Error("Subagent has no session to resume");
		const spec = entry.spec ?? (await this.restoreSpec?.(entry.record));
		if (!spec) throw new Error("Cannot restore subagent definition");
		const currentStatus: string = this.find(target)?.record.status ?? "";
		if (currentStatus === "queued" || currentStatus === "running") return this.steerDetailed(target, text, background);
		entry.spec = { ...spec, task: text, resume: entry.record.sessionPath, background };
		if (entry.record.inheritContext && !entry.spec.fork) {
			if (!this.deps.captureFork) throw new Error("Cannot restore parent configuration for this subagent");
			entry.spec.fork = this.deps.captureFork(entry.spec);
		}
		entry.owned = true;
		entry.priorToolUses = entry.record.toolUses;
		entry.priorTokens = entry.record.tokens;
		entry.record.round++;
		entry.record.turns = 0;
		entry.record.mode = background ? "background" : "foreground";
		entry.record.status = "queued";
		entry.record.delivery = undefined;
		entry.record.startedAt = undefined;
		entry.record.endedAt = undefined;
		entry.record.resultPreview = undefined;
		entry.result = undefined;
		this.newRound(entry);
		this.change(entry);
		this.enqueue(entry);
		return {
			disposition: "resumed",
			record: { ...entry.record },
			settled: entry.settled,
			backgrounded: entry.backgrounded,
		};
	}
	stop(target?: string): number {
		const entries = target ? [this.find(target)] : [...new Set([...this.entries.values(), ...this.detached.values()])];
		if (target && !entries[0]) throw new Error(`Unknown subagent: ${target}`);
		let count = 0;
		for (const entry of entries) {
			if (!entry || !["queued", "running"].includes(entry.record.status)) continue;
			count++;
			entry.controller.abort();
			if (entry.record.status === "queued") {
				this.queue = this.queue.filter((e) => e !== entry);
				entry.record.status = "stopped";
				entry.record.endedAt = Date.now();
				const result: SingleSubagentResult = {
					agent: entry.record.agent,
					task: entry.spec!.task,
					status: "aborted",
					tokens: 0,
					durationMs: 0,
				};
				entry.result = result;
				entry.completedOffBranch = !this.visible.has(entry.record.id) || this.entries.get(entry.record.id) !== entry;
				this.change(entry);
				if (entry.completedOffBranch || this.disposing) {
					entry.record.delivery = "pending";
					this.persistRecord(entry.record);
				} else this.outbox.enqueue(entry.record, "Stopped before starting.");
				entry.resolve(result);
			}
		}
		return count;
	}
	background(target?: string): number {
		const entries = target ? [this.find(target)] : [...new Set([...this.entries.values(), ...this.detached.values()])];
		if (target && !entries[0]) throw new Error(`Unknown subagent: ${target}`);
		let count = 0;
		for (const e of entries)
			if (e?.record.status === "running" && e.record.mode === "foreground") {
				e.record.mode = "background";
				e.poolSlot = true;
				this.activeBackground++;
				e.resolveBackgrounded();
				this.change(e);
				count++;
			}
		return count;
	}
	async result(
		target: string,
		wait = false,
		signal?: AbortSignal,
	): Promise<{ record: SubagentRecord; result?: SingleSubagentResult }> {
		const e = this.find(target);
		if (!e) throw new Error(`Unknown subagent: ${target}`);
		if (wait && ["queued", "running"].includes(e.record.status)) {
			if (signal?.aborted) throw new Error("Aborted");
			if (signal) {
				let onAbort!: () => void;
				const aborted = new Promise<never>((_, reject) => {
					onAbort = () => reject(new Error("Aborted"));
					signal.addEventListener("abort", onAbort, { once: true });
				});
				try {
					await Promise.race([e.settled, aborted]);
				} finally {
					signal.removeEventListener("abort", onAbort);
				}
			} else {
				await e.settled;
			}
		}
		this.outbox.read(e.record.id);
		return { record: { ...e.record }, result: e.result };
	}
	async dispose(): Promise<void> {
		this.disposing = true;
		this.outbox.dispose();
		const active = [...new Set([...this.entries.values(), ...this.detached.values()])]
			.filter((entry) => entry.record.status === "running" || entry.record.status === "queued")
			.map((entry) => entry.settled);
		this.stop();
		await Promise.allSettled(active);
		this.disposed = true;
		this.outbox.dispose();
	}
}
