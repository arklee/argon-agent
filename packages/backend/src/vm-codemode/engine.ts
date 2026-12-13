import { randomUUID } from "node:crypto";
import { Worker } from "node:worker_threads";
import { log } from "../log.ts";
import { renderReturnValue, textPrefix } from "./output.ts";
import { transformCell } from "./transform.ts";
import type {
	VmBindingSummary,
	VmFailureKind,
	VmOutputItem,
	VmRunOptions,
	VmRunOutcome,
	VmToolBinding,
	VmToolResult,
	VmWaitOptions,
} from "./types.ts";
import { WORKER_SOURCE } from "./worker-source.ts";

const DEFAULT_TIMEOUT_MS = 120_000;
const DEFAULT_MAX_OUTPUT_CHARS = 64_000;
const DEFAULT_MAX_PARALLEL_CALLS = 10;
const WORKER_HEAP_MB = 256;
const DEFAULT_RESET_TIMEOUT_MS = 3_000;

type WorkerOutbound =
	| { runId: number; kind: "store"; key: string; json?: string }
	| { runId: number; kind: "notify"; text: string }
	| { runId: number; kind: "output"; item: VmOutputItem }
	| { runId: number; kind: "tool_call"; callId: number; name: string; json: string }
	| { runId: number; kind: "done"; valueJson?: string; bindings: VmBindingSummary[] }
	| { runId: number; kind: "error"; error: string; bindings: VmBindingSummary[] }
	| { kind: "reset_done" };

class PausableTimer {
	private remainingMs: number;
	private startedAt: number | undefined;
	private timer: ReturnType<typeof setTimeout> | undefined;
	private paused: boolean;
	private cleared = false;

	constructor(
		delayMs: number,
		private readonly onFire: () => void,
		initiallyPaused: boolean,
	) {
		this.remainingMs = Math.max(0, delayMs);
		this.paused = initiallyPaused;
		if (!this.paused) this.schedule();
	}

	private schedule(): void {
		if (this.cleared || this.paused) return;
		this.startedAt = Date.now();
		this.timer = setTimeout(
			() => {
				if (this.cleared || this.paused) return;
				this.cleared = true;
				this.timer = undefined;
				this.startedAt = undefined;
				this.onFire();
			},
			Math.max(0, this.remainingMs),
		);
	}

	pause(): void {
		if (this.cleared || this.paused) return;
		this.paused = true;
		if (this.timer) {
			clearTimeout(this.timer);
			this.timer = undefined;
		}
		if (this.startedAt !== undefined) {
			this.remainingMs = Math.max(0, this.remainingMs - (Date.now() - this.startedAt));
			this.startedAt = undefined;
		}
	}

	resume(): void {
		if (this.cleared || !this.paused) return;
		this.paused = false;
		this.schedule();
	}

	clear(): void {
		this.cleared = true;
		this.paused = false;
		this.startedAt = undefined;
		if (this.timer) {
			clearTimeout(this.timer);
			this.timer = undefined;
		}
	}
}

interface ActiveRun {
	runId: number;
	cellId: string;
	options: VmRunOptions;
	startedAt: number;
	abortController: AbortController;
	output: VmOutputItem[];
	notifications: string[];
	outputChars: number;
	outputTruncated: boolean;
	maxOutputChars: number;
	toolMap: Map<string, VmToolBinding>;
	toolCallCount: number;
	activeCalls: number;
	writeInFlight: boolean;
	waitQueue: Array<{ readOnly: boolean; start: () => void }>;
	settled: boolean;
	settledOutcome?: Exclude<VmRunOutcome, { status: "yielded" }>;
	/** Outstanding calls per namespace. Publish only when the visible set changes. */
	waiting: Map<string, number>;
	waiter?: {
		toolContext?: VmWaitOptions["toolContext"];
		onWaiting?: (names: string[]) => void;
		onNotify?: VmWaitOptions["onNotify"];
		resolve: (outcome: VmRunOutcome) => void;
		timer?: PausableTimer;
	};
	timeoutTimer?: PausableTimer;
	cleanupCallerSignal?: () => void;
}

// Drain only at delivery, after applying the exec/wait budget to normal output.
function drainOutput(active: ActiveRun) {
	const output = active.output.splice(0);
	if (active.notifications.length) {
		output.unshift({ type: "text", text: `Notifications:\n- ${active.notifications.splice(0).join("\n- ")}` });
	}
	return output;
}

function appendOutput(active: ActiveRun, item: VmOutputItem) {
	if (active.outputTruncated) return;
	const remaining = active.maxOutputChars - active.outputChars;
	const length = item.type === "image" ? 512 : item.text.length;
	if (length > remaining) {
		active.outputTruncated = true;
		if (item.type !== "image") {
			const text = textPrefix(item.text, remaining);
			if (text) active.output.push({ ...item, text });
			active.outputChars += text.length;
		}
		return;
	}
	active.outputChars += length;
	active.output.push(item);
}

function fitReturn(active: ActiveRun, value: unknown) {
	const remaining = active.maxOutputChars - active.outputChars;
	if (active.outputTruncated || remaining <= 0) {
		active.outputTruncated = true;
		return;
	}
	const rendered = renderReturnValue(value);
	if (rendered === undefined) return value;
	const kept = textPrefix(rendered, remaining);
	active.outputChars += kept.length;
	if (kept.length === rendered.length) return value;
	active.outputTruncated = true;
	return kept;
}

/**
 * Single-session Node VM execution engine backed by `worker_threads` Workers.
 * Supports `scoped-repl` persistent state, `stateless` runs, yield/resume (`exec`/`wait`),
 * read/write concurrency barriers, tool-call quotas, and hard termination on timeout/abort.
 */
export class VmEngine {
	private worker: Worker | undefined;
	private workerStateMode: VmRunOptions["stateMode"] | undefined;
	private nextRunId = 0;
	private readonly stored = new Map<string, string>();
	private active: ActiveRun | undefined;
	private knownBindings: string[] = [];
	private pendingResetWaiter: (() => void) | undefined;
	private resetPromise: Promise<void> | undefined;
	private timersPaused = false;
	private disposed = false;

	constructor(private readonly resetTimeoutMs = DEFAULT_RESET_TIMEOUT_MS) {}

	get bindings(): readonly string[] {
		return this.knownBindings;
	}

	private ensureWorker(): Worker {
		if (this.worker) return this.worker;
		const worker = new Worker(WORKER_SOURCE, {
			eval: true,
			resourceLimits: { maxOldGenerationSizeMb: WORKER_HEAP_MB },
		});
		worker.on("message", (msg: WorkerOutbound) => {
			if (this.worker === worker) this.handleWorkerMessage(msg);
		});
		worker.on("error", (err) => {
			if (this.worker === worker) this.handleWorkerExit(`VM worker error: ${err.message}`);
		});
		worker.on("exit", (code) => {
			if (this.worker === worker) {
				this.handleWorkerExit(`VM worker exited unexpectedly (code ${code})`);
			}
		});
		this.worker = worker;
		return worker;
	}

	private terminateWorker(): void {
		const worker = this.worker;
		this.worker = undefined;
		this.workerStateMode = undefined;
		this.knownBindings = [];
		if (worker) {
			void worker.terminate().catch(() => {});
		}
		if (this.pendingResetWaiter) {
			const resolve = this.pendingResetWaiter;
			this.pendingResetWaiter = undefined;
			resolve();
		}
	}

	private handleWorkerExit(reason: string): void {
		this.worker = undefined;
		this.workerStateMode = undefined;
		this.knownBindings = [];
		if (this.pendingResetWaiter) {
			const resolve = this.pendingResetWaiter;
			this.pendingResetWaiter = undefined;
			resolve();
		}
		const active = this.active;
		if (active && !active.settled) {
			this.finishRun(active, {
				status: "failed",
				kind: "worker-exit",
				error: reason,
				output: active.output,
				outputTruncated: active.outputTruncated,
				bindings: [],
				stateReset: true,
				durationMs: Date.now() - active.startedAt,
			});
		}
	}

	async run(options: VmRunOptions): Promise<VmRunOutcome> {
		if (this.disposed) {
			return {
				status: "failed",
				kind: "worker-exit",
				error: "VM engine has been disposed",
				output: [],
				outputTruncated: false,
				bindings: [],
				stateReset: false,
				durationMs: 0,
			};
		}
		if (this.active && !this.active.settled) {
			return {
				status: "failed",
				kind: "exception",
				error: `Another cell (${this.active.cellId}) is still running; wait for or terminate it first.`,
				output: [],
				outputTruncated: false,
				bindings: [],
				stateReset: false,
				durationMs: 0,
			};
		}

		const startedAt = Date.now();
		const transformed = transformCell(options.code, {
			stripTypes: options.stripTypes,
			stateMode: options.stateMode,
			allowTopLevelReturn: options.allowTopLevelReturn,
			existingBindings: options.stateMode === "scoped-repl" ? this.knownBindings : [],
		});

		if (!transformed.ok) {
			return {
				status: "failed",
				kind: "syntax",
				error: transformed.error,
				output: [],
				outputTruncated: false,
				bindings: [],
				stateReset: false,
				durationMs: Date.now() - startedAt,
			};
		}

		// Only rotate after admitting a new, valid cell. In particular, rejected runs
		// and wait()/yield must leave the in-flight worker and its context intact.
		// Leaving stateless also discards its realm instead of reviving old REPL state.
		if (options.stateMode === "stateless" || this.workerStateMode === "stateless") {
			this.terminateWorker();
		}

		const runId = ++this.nextRunId;
		const cellId = `cell_${runId}_${randomUUID().slice(0, 8)}`;
		const abortController = new AbortController();
		const toolMap = new Map<string, VmToolBinding>();
		for (const t of options.tools) toolMap.set(t.name, t);

		const active: ActiveRun = {
			runId,
			cellId,
			options,
			startedAt,
			abortController,
			output: [],
			notifications: [],
			outputChars: 0,
			outputTruncated: false,
			maxOutputChars: options.maxOutputChars ?? DEFAULT_MAX_OUTPUT_CHARS,
			toolMap,
			toolCallCount: 0,
			activeCalls: 0,
			writeInFlight: false,
			waitQueue: [],
			waiting: new Map(),
			settled: false,
		};
		this.active = active;

		const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
		if (timeoutMs > 0) {
			active.timeoutTimer = new PausableTimer(
				timeoutMs,
				() => {
					if (active.settled) return;
					this.abortAndTerminate(active, "timeout", `Execution timed out after ${timeoutMs}ms`);
				},
				this.timersPaused,
			);
		}

		if (options.signal) {
			const onAbort = () => {
				if (active.settled) return;
				this.abortAndTerminate(active, "abort", "Execution aborted");
			};
			if (options.signal.aborted) {
				onAbort();
				return active.settledOutcome!;
			}
			options.signal.addEventListener("abort", onAbort, { once: true });
			active.cleanupCallerSignal = () => options.signal?.removeEventListener("abort", onAbort);
		}

		const worker = this.ensureWorker();
		this.workerStateMode = options.stateMode;
		const toolsJson = JSON.stringify(
			options.tools.map((t) => ({
				name: t.name,
				exposed: t.exposed,
				description: t.description,
				signature: t.signature,
				guidelines: t.guidelines,
			})),
		);

		worker.postMessage({
			kind: "run",
			storedJson: JSON.stringify([...this.stored]),
			enableNotify: options.enableNotify,
			runId,
			code: transformed.code,
			stateMode: options.stateMode,
			discardReturn: options.discardReturn,
			errorClass: options.errorClass,
			dynamicPrefixesJson: JSON.stringify(options.dynamicPrefixes ?? []),
			toolsJson,
		});

		return this.awaitRunOrYield(active, options);
	}

	async wait(cellId: string, options: VmWaitOptions = {}): Promise<VmRunOutcome> {
		const active = this.active;
		if (!active || active.cellId !== cellId) {
			return {
				status: "failed",
				kind: "exception",
				error: `No active or pending cell found for cell_id "${cellId}"`,
				output: [],
				outputTruncated: false,
				bindings: [],
				stateReset: false,
				durationMs: 0,
			};
		}

		// The worker may have emitted items or even finished before this wait arrived.
		const limit = options.maxOutputChars ?? active.options.maxOutputChars ?? DEFAULT_MAX_OUTPUT_CHARS;
		active.maxOutputChars = limit;
		if (active.outputChars > limit) {
			const pending = active.output;
			active.output = [];
			active.outputChars = 0;
			active.outputTruncated = false;
			for (const item of pending) appendOutput(active, item);
			const settled = active.settledOutcome;
			if (settled?.status === "completed" && settled.value !== undefined) {
				settled.value = fitReturn(active, settled.value);
			}
		}
		if (options.terminate) this.abortAndTerminate(active, "abort", "Cell terminated by wait(terminate: true)");
		const outcome = active.settledOutcome;
		if (outcome) {
			this.active = undefined;
			return { ...outcome, output: drainOutput(active), outputTruncated: active.outputTruncated };
		}

		return this.awaitRunOrYield(active, options);
	}

	async reset(): Promise<void> {
		if (this.resetPromise) return this.resetPromise;
		this.stored.clear();
		if (this.active && !this.active.settled) {
			this.abortAndTerminate(this.active, "abort", "VM reset");
			return;
		}
		this.active = undefined;
		this.knownBindings = [];
		if (!this.worker) return;
		const worker = this.worker;
		this.resetPromise = new Promise<void>((resolve) => {
			const timer = setTimeout(() => {
				if (this.worker === worker) this.terminateWorker();
			}, this.resetTimeoutMs);
			this.pendingResetWaiter = () => {
				clearTimeout(timer);
				resolve();
			};
			worker.postMessage({ kind: "reset" });
		});
		try {
			await this.resetPromise;
		} finally {
			this.resetPromise = undefined;
		}
	}

	// Only running calls pause the cell timeout. A call queued during a yield waits for the next
	// `wait`; that gap counts toward the timeout like any other time the cell spends yielded.
	private shouldPauseTimers(active: ActiveRun): boolean {
		return this.timersPaused || (Boolean(active.options.pauseTimersOnToolCalls) && active.activeCalls > 0);
	}

	private syncActiveTimers(active: ActiveRun): void {
		if (active.settled) return;
		if (this.shouldPauseTimers(active)) {
			active.timeoutTimer?.pause();
			active.waiter?.timer?.pause();
		} else {
			active.timeoutTimer?.resume();
			active.waiter?.timer?.resume();
		}
	}

	setTimersPaused(paused: boolean): void {
		if (this.timersPaused === paused) return;
		this.timersPaused = paused;
		const active = this.active;
		if (!active || active.settled) return;
		this.syncActiveTimers(active);
	}

	abortActive(reason = "Execution aborted"): void {
		const active = this.active;
		if (!active || active.settled) return;
		const hasWaiter = Boolean(active.waiter);
		this.abortAndTerminate(active, "abort", reason);
		if (!hasWaiter && this.active === active) {
			this.active = undefined;
		}
	}

	async dispose(): Promise<void> {
		this.disposed = true;
		this.stored.clear();
		if (this.active && !this.active.settled) {
			this.abortAndTerminate(this.active, "abort", "VM disposed");
		}
		this.active = undefined;
		this.terminateWorker();
	}

	private awaitRunOrYield(
		active: ActiveRun,
		{ yieldTimeMs, signal: waitSignal, onWaiting, onNotify, toolContext }: VmWaitOptions,
	): Promise<VmRunOutcome> {
		return new Promise<VmRunOutcome>((resolve) => {
			let timer: PausableTimer | undefined;
			let cleanupSignal: (() => void) | undefined;

			const cleanup = () => {
				timer?.clear();
				cleanupSignal?.();
				if (active.waiter?.resolve === finishWaiter) {
					active.waiter = undefined;
				}
			};

			const finishWaiter = (outcome: VmRunOutcome) => {
				cleanup();
				if (active.waiting.size) onWaiting?.([]);
				resolve(outcome);
			};

			if (yieldTimeMs !== undefined && yieldTimeMs >= 0) {
				timer = new PausableTimer(
					yieldTimeMs,
					() => {
						if (active.settled) return;
						const drained = drainOutput(active);
						const truncated = active.outputTruncated;
						active.outputTruncated = false;
						active.outputChars = 0;
						active.maxOutputChars = active.options.pendingOutputChars ?? active.maxOutputChars;
						finishWaiter({
							status: "yielded",
							cellId: active.cellId,
							output: drained,
							outputTruncated: truncated,
							durationMs: Date.now() - active.startedAt,
						});
					},
					this.shouldPauseTimers(active),
				);
			}

			active.waiter = { resolve: finishWaiter, timer, onWaiting, onNotify, toolContext };
			if (active.waiting.size) this.publishWaiting(active);
			if (waitSignal && waitSignal !== active.options.signal) {
				const onWaitAbort = () => {
					if (!active.settled) {
						this.abortAndTerminate(active, "abort", "Wait aborted");
					}
				};
				if (waitSignal.aborted) {
					onWaitAbort();
					return;
				}
				waitSignal.addEventListener("abort", onWaitAbort, { once: true });
				cleanupSignal = () => waitSignal.removeEventListener("abort", onWaitAbort);
			}
			this.drainWaitQueue(active);
		});
	}

	private abortAndTerminate(active: ActiveRun, kind: VmFailureKind, error: string): void {
		if (active.settled) return;
		active.abortController.abort();
		this.terminateWorker();
		this.finishRun(active, {
			status: "failed",
			kind,
			error,
			output: active.output,
			outputTruncated: active.outputTruncated,
			bindings: [],
			stateReset: true,
			durationMs: Date.now() - active.startedAt,
		});
	}

	private finishRun(active: ActiveRun, outcome: Exclude<VmRunOutcome, { status: "yielded" }>): void {
		if (active.settled) return;
		active.settled = true;
		if (!active.abortController.signal.aborted) {
			active.abortController.abort();
		}
		active.timeoutTimer?.clear();
		active.waiter?.timer?.clear();
		active.cleanupCallerSignal?.();
		active.waitQueue.length = 0;

		if (outcome.status === "completed" && active.options.stateMode === "scoped-repl") {
			this.knownBindings = outcome.bindings.map((b) => b.name);
		} else if (outcome.status === "failed" && !outcome.stateReset && active.options.stateMode === "scoped-repl") {
			this.knownBindings = outcome.bindings.map((b) => b.name);
		}

		active.settledOutcome = outcome;
		if (active.waiter) {
			const waiter = active.waiter;
			active.waiter = undefined;
			const drained = drainOutput(active);
			this.active = undefined;
			waiter.resolve({ ...outcome, output: drained });
		}
	}

	private updateStore(key: string, json?: string) {
		if (typeof key === "string" && json === undefined) {
			this.stored.delete(key);
			return;
		}
		if (typeof key === "string" && typeof json === "string" && json.length <= 262144) {
			let size = key.length + json.length;
			for (const [k, value] of this.stored) if (k !== key) size += k.length + value.length;
			if (size <= 1048576) {
				this.stored.set(key, json);
				return;
			}
		}
		log.warn("Rejected invalid or oversized VM store mutation");
	}

	private handleWorkerMessage(msg: WorkerOutbound): void {
		if (msg.kind === "reset_done") {
			const resolve = this.pendingResetWaiter;
			this.pendingResetWaiter = undefined;
			resolve?.();
			return;
		}
		const active = this.active;
		if (!active || active.runId !== msg.runId || active.settled) return;

		switch (msg.kind) {
			case "store":
				this.updateStore(msg.key, msg.json);
				break;
			case "notify": {
				if (!active.options.enableNotify) break;
				const message = textPrefix(msg.text, 16384);
				active.notifications.push(message);
				if (active.notifications.length > 100) active.notifications.shift();
				(active.waiter?.onNotify ?? active.options.onNotify)?.(message);
				break;
			}
			case "output":
				appendOutput(active, msg.item);
				break;
			case "tool_call": {
				this.dispatchToolCall(active, msg.callId, msg.name, msg.json);
				break;
			}
			case "done": {
				let value: unknown;
				if (!active.options.discardReturn && !active.outputTruncated && msg.valueJson !== undefined) {
					try {
						value = JSON.parse(msg.valueJson);
					} catch {
						value = msg.valueJson;
					}
					value = fitReturn(active, value);
				}
				this.finishRun(active, {
					status: "completed",
					value,
					output: active.output,
					outputTruncated: active.outputTruncated,
					bindings: msg.bindings,
					durationMs: Date.now() - active.startedAt,
				});
				break;
			}
			case "error": {
				this.finishRun(active, {
					status: "failed",
					kind: "exception",
					error: msg.error,
					output: active.output,
					outputTruncated: active.outputTruncated,
					bindings: msg.bindings,
					stateReset: false,
					durationMs: Date.now() - active.startedAt,
				});
				break;
			}
		}
	}

	private publishWaiting(active: ActiveRun) {
		active.waiter?.onWaiting?.([...active.waiting.keys()]);
	}

	private dispatchToolCall(active: ActiveRun, callId: number, name: string, json: string): void {
		active.toolCallCount += 1;
		if (active.options.maxToolCalls !== undefined && active.toolCallCount > active.options.maxToolCalls) {
			this.abortAndTerminate(
				active,
				"quota",
				`Exceeded tool call quota (${active.options.maxToolCalls} calls per run); possible infinite loop.`,
			);
			return;
		}

		let args: unknown;
		try {
			args = json === "" ? undefined : JSON.parse(json);
		} catch (error) {
			this.worker?.postMessage({
				kind: "tool_result",
				callId,
				error: `Invalid tool arguments JSON: ${error instanceof Error ? error.message : String(error)}`,
				toolName: name,
			});
			return;
		}

		// Resolve connections before acquiring execution slots or pausing VM timers.
		// Only actual nested calls participate in the read/write barrier.
		const namespace = active.options.namespaceFor?.(name);
		if (namespace) {
			void this.resolveCall(active, callId, name, args, namespace);
		} else {
			this.scheduleCall(active, callId, name, args);
		}
	}

	private async resolveCall(active: ActiveRun, callId: number, name: string, args: unknown, namespace: string) {
		let waiting = false;
		try {
			const ready = active.options.waitForNamespace?.(namespace, active.abortController.signal);
			if (ready) {
				waiting = true;
				const count = active.waiting.get(namespace) ?? 0;
				active.waiting.set(namespace, count + 1);
				if (!count) this.publishWaiting(active);
				await ready;
			}
		} catch (error) {
			if (!active.settled)
				this.worker?.postMessage({
					kind: "tool_result",
					callId,
					error: error instanceof Error ? error.message : String(error),
					toolName: name,
				});
			return;
		} finally {
			if (!active.settled && waiting) {
				const remaining = active.waiting.get(namespace)! - 1;
				if (remaining) active.waiting.set(namespace, remaining);
				else {
					active.waiting.delete(namespace);
					this.publishWaiting(active);
				}
			}
		}
		if (!active.settled) this.scheduleCall(active, callId, name, args);
	}

	private scheduleCall(active: ActiveRun, callId: number, name: string, args: unknown) {
		const binding = active.toolMap.get(name);
		const readOnly = binding?.readOnly ?? false;
		const enforceBarrier = active.options.enforceWriteBarrier ?? false;
		const start = () => {
			if (active.settled || active.abortController.signal.aborted) return;
			const parent = active.waiter?.toolContext;
			active.activeCalls += 1;
			if (!readOnly && enforceBarrier) active.writeInFlight = true;
			this.syncActiveTimers(active);

			Promise.resolve()
				.then(() => active.options.callTool(name, args, active.abortController.signal, parent))
				.then(
					(res: VmToolResult) => {
						if (active.settled) return;
						let valueJson = "";
						try {
							valueJson = res.value === undefined ? "" : JSON.stringify(res.value);
						} catch {
							valueJson = JSON.stringify(String(res.value));
						}
						this.worker?.postMessage({
							kind: "tool_result",
							callId,
							valueJson,
							inspectText: res.inspectText,
							inspectBlocksJson: res.inspectBlocks === undefined ? undefined : JSON.stringify(res.inspectBlocks),
							toolName: name,
						});
					},
					(err: unknown) => {
						if (active.settled) return;
						this.worker?.postMessage({
							kind: "tool_result",
							callId,
							error: err instanceof Error ? err.message : String(err),
							toolName: name,
						});
					},
				)
				.finally(() => {
					active.activeCalls -= 1;
					if (!readOnly && enforceBarrier) active.writeInFlight = false;
					this.drainWaitQueue(active);
					this.syncActiveTimers(active);
				});
		};

		active.waitQueue.push({ readOnly, start });
		this.drainWaitQueue(active);
	}

	private drainWaitQueue(active: ActiveRun): void {
		if (active.settled) return;
		// pi closes the parent's nested-call recorder at yield. A new call in the gap would
		// reuse exec/1 and never reach history. Leave it queued until wait supplies its own context.
		if (active.options.toolContext && !active.waiter) return;
		const enforceBarrier = active.options.enforceWriteBarrier ?? false;
		const maxParallel = active.options.maxParallelCalls ?? DEFAULT_MAX_PARALLEL_CALLS;
		while (active.waitQueue.length > 0) {
			const next = active.waitQueue[0]!;
			const canStart = enforceBarrier
				? next.readOnly
					? !active.writeInFlight && active.activeCalls < maxParallel
					: active.activeCalls === 0
				: active.activeCalls < maxParallel;
			if (!canStart) break;
			active.waitQueue.shift();
			next.start();
		}
	}
}
