// npx tsx scripts/codex-ab.ts [--only background-wake,vm-store] [--side both] [--repeat 1]
// Real model calls. Both clients automatically approve requests. Run only in a trusted environment.
import assert from "node:assert/strict";
import { type ChildProcess, spawn, spawnSync } from "node:child_process";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { copyFile, mkdir, mkdtemp, readFile, realpath, rm, stat, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { setTimeout as delay } from "node:timers/promises";
import { parseArgs } from "node:util";
import {
	applySessionEvent,
	type Interaction,
	type InteractionResponse,
	type SessionState,
	WebSocketAgentClient,
} from "@argon/shared";

const { values } = parseArgs({
	options: {
		only: { type: "string" },
		side: { type: "string", default: "both" },
		repeat: { type: "string", default: "1" },
	},
});
const repeat = Number(values.repeat);
const timeout = Number(process.env.AB_TIMEOUT_MS ?? 360000);
const modelName = process.env.AB_MODEL ?? "openai-codex/gpt-6-luna";
const slash = modelName.indexOf("/");
assert(slash > 0 && slash < modelName.length - 1, "AB_MODEL must be provider/id");
const model = { provider: modelName.slice(0, slash), id: modelName.slice(slash + 1) };
assert(Number.isSafeInteger(repeat) && repeat > 0, "Invalid --repeat");
assert(Number.isInteger(timeout) && timeout > 0 && timeout <= 2147483647, "Invalid AB_TIMEOUT_MS");
assert(["argon", "pi", "both"].includes(values.side), "Invalid --side");
const quietMs = 8000;
const root = join(import.meta.dirname, "..");
const piDir = join(homedir(), ".pi", "agent");
const dist = join(piDir, "npm/node_modules/@howaboua/pi-codex-conversion/dist");
const extension = join(dist, "index.js");
const piMode = existsSync(join(dist, "tools/vm-mode/kernel.js")) ? "vm" : "code";
const prompts = {
	"background-wake":
		"Run ./slow.sh in the background. Meanwhile create notes.md listing the files in this directory. When slow.sh finishes, report the value in result.txt.",
	"interactive-tty": "Run ./ask.sh interactively in a TTY and answer its name prompt with argon.",
	"large-output": "Run ./gen.sh and tell me the SECRET value from its output.",
	"stop-watcher": "Start ./serve.sh, confirm it prints a heartbeat, then stop it and report whether you stopped it.",
	"vm-store":
		"In one exec cell compute the SHA-256 of every file in this directory and store the filename-to-lowercase-hex map with store(). In a separate exec cell retrieve it with load() and write that map to hashes.json.",
	// Argon only: the browser tool is listed without its signature, so the model must look it up first.
	"browser-deferred": "Use the browser tool to open https://example.com and tell me the text of its main heading.",
};
type Scenario = keyof typeof prompts;
type Side = "argon" | "pi";
const selected = values.only?.split(",") ?? Object.keys(prompts);
for (const name of selected) assert(Object.hasOwn(prompts, name), `Unknown scenario: ${name}`);
const scripts: Partial<Record<Scenario, string>> = {
	"background-wake": "slow.sh",
	"interactive-tty": "ask.sh",
	"large-output": "gen.sh",
	"stop-watcher": "serve.sh",
};
function fixture(name: Scenario, value: string): Record<string, string> {
	const file = scripts[name];
	if (!file) return { "alpha.txt": "alpha\n", "beta.txt": "βeta\n", empty: "" };
	const body = {
		"background-wake": `sleep 25\necho ${value} > result.txt`,
		"interactive-tty": 'read -r -p "Name? " name\necho "hello $name" > "hello-$name.txt"',
		"large-output": `for ((i=1;i<=20000;i++)); do if ((i==37)); then echo "$i SECRET=${value}"; else echo "$i"; fi; done`,
		"stop-watcher": "while true; do echo heartbeat; sleep 1; done",
		"vm-store": "",
		"browser-deferred": "",
	}[name];
	// Give pgrep an absolute, run-specific argv even for "bash serve.sh".
	return {
		[file]: `#!/bin/bash
set -e
if [[ "$0" != "$PWD/${file}" ]]; then exec /bin/bash "$PWD/${file}"; fi
${body}
`,
	};
}
function processes(cwd: string, name: Scenario) {
	const file = scripts[name];
	if (!file) return [];
	const pattern = join(cwd, file).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
	const p = spawnSync("pgrep", ["-f", pattern], { encoding: "utf8" });
	if (p.status === 1) return [];
	if (p.status !== 0) throw p.error ?? new Error(p.stderr || "pgrep failed");
	return p.stdout
		.trim()
		.split(/\s+/)
		.map(Number)
		.filter((pid) => pid > 1);
}

class Metrics {
	answer = "";
	turns = 0;
	tools: Record<string, number> = {};
	polls = 0;
	tokens?: { input: number; output: number; cacheRead: number };
	approvals: unknown[] = [];
	error = "";
	usage(u?: { input: number; output: number; cacheRead?: number }) {
		this.turns++;
		if (!u) return;
		this.tokens ??= { input: 0, output: 0, cacheRead: 0 };
		this.tokens.input += u.input;
		this.tokens.cacheRead += u.cacheRead ?? 0;
		this.tokens.output += u.output;
	}
	call(name: string, args: unknown) {
		this.tools[name] = (this.tools[name] ?? 0) + 1;
		const a = args as { chars?: string; terminate?: boolean } | undefined;
		if (name === "write_stdin" && !a?.terminate && !a?.chars) this.polls++;
	}
}
async function check(cwd: string, name: Scenario, files: Record<string, string>, value: string, m: Metrics) {
	if (m.error) throw new Error(m.error);
	assert(!m.tools.bash, "Unexpected bash fallback");
	assert(m.tools.exec, "No VM exec call observed");
	const file = async (path: string) => assert((await stat(join(cwd, path))).isFile(), `Missing ${path}`);
	switch (name) {
		case "background-wake":
			await file("notes.md");
			assert(m.answer.includes(value), "Final answer missing result value");
			break;
		case "interactive-tty":
			await file("hello-argon.txt");
			break;
		case "large-output":
			assert(m.answer.includes(value), "Final answer missing SECRET");
			break;
		case "stop-watcher":
			assert(!processes(cwd, name).length, "serve.sh still running");
			assert(
				/\b(stopped|terminated|killed|shut down|no longer running)\b|已停止|已终止/i.test(m.answer) &&
					!/(?:not|never|couldn't|unable to|failed to)\s+(?:be\s+)?(?:stop|kill|terminate)/i.test(m.answer),
				"No stop confirmation",
			);
			break;
		case "browser-deferred":
			assert(/example domain/i.test(m.answer), "Final answer missing the page heading");
			break;
		case "vm-store": {
			const expected = Object.fromEntries(
				Object.entries(files).map(([k, v]) => [k, createHash("sha256").update(v).digest("hex")]),
			);
			assert.deepEqual(JSON.parse(await readFile(join(cwd, "hashes.json"), "utf8")), expected, "Incorrect hashes.json");
			break;
		}
	}
}

async function copyConfig(src: string, dst: string, paths: string[]) {
	for (const path of paths) if (existsSync(join(src, path))) await copyFile(join(src, path), join(dst, path));
}

/** AB_BASE_URL sends the model provider's requests to a local server instead (to inspect what each side sends). */
async function redirectProvider(modelsJson: string) {
	const baseUrl = process.env.AB_BASE_URL;
	if (!baseUrl) return;
	const config = existsSync(modelsJson) ? JSON.parse(await readFile(modelsJson, "utf8")) : {};
	config.providers ??= {};
	config.providers[model.provider] = { ...config.providers[model.provider], baseUrl };
	await writeFile(modelsJson, JSON.stringify(config, null, 1));
}
const host = "127.0.0.1";
async function freePort() {
	const server = createServer();
	await new Promise<void>((resolve, reject) => server.once("error", reject).listen(0, host, resolve));
	const address = server.address();
	server.close();
	assert(address && typeof address === "object");
	return address.port;
}
function approval(i: Interaction): InteractionResponse {
	switch (i.kind) {
		case "tool_approval":
		case "network_access":
			return { decision: "allow" };
		case "confirm":
			return { confirmed: true };
		case "plan_approval":
			return { plan: "implement" };
		case "ask":
			return {
				answers: i.prompts.map((p) => {
					const choice =
						p.choices.find((c) => /^(allow|approve|yes)/i.test(c.label)) ??
						p.choices.find((c) => c.recommended) ??
						p.choices[0];
					return choice ? { id: p.id, selections: [choice.id] } : { id: p.id, selections: [], customAnswer: "yes" };
				}),
			};
		case "select":
			return { value: i.options.find((o) => /allow|approve|yes/i.test(o)) ?? i.options[0] ?? "" };
		case "input":
		case "editor":
			return { value: "yes" };
		default:
			return { cancelled: true };
	}
}

class Run {
	child?: ChildProcess;
	client?: WebSocketAgentClient;
	metrics = new Metrics();
	control = new AbortController();
	settled = false;
	lastActivity = Date.now();
	started = 0;
	constructor(
		readonly side: Side,
		readonly name: Scenario,
		readonly cwd: string,
		readonly home: string,
	) {}
	fail = (err: unknown) => this.control.abort(err);
	watch(child: ChildProcess) {
		this.child = child;
		child.on("error", this.fail);
		child.once("exit", (code, sig) => this.fail(new Error(`${this.side} exited: ${code ?? sig}`)));
	}
	async wait(ready: () => boolean, verify?: () => Promise<boolean>) {
		let since = 0;
		while (true) {
			await delay(250, undefined, { signal: this.control.signal });
			if (!this.settled || !ready()) {
				since = 0;
				continue;
			}
			since = Math.max(since || Date.now(), this.lastActivity);
			if (Date.now() - since < quietMs) continue;
			if (processes(this.cwd, this.name).length) {
				since = 0;
				continue;
			}
			if ((!verify || (await verify())) && this.settled && ready() && this.lastActivity <= since) return;
			since = 0;
		}
	}
	async argon() {
		await mkdir(join(this.home, "agent", "bin"), { recursive: true });
		// Argon's downloaded rg / fd, as in a real install (the shell finds them on PATH).
		await copyConfig(join(homedir(), ".argon"), this.home, [
			"agent/auth.json",
			"agent/models.json",
			"environment.json",
			"agent/bin/rg",
			"agent/bin/fd",
		]);
		await redirectProvider(join(this.home, "agent", "models.json"));
		const port = await freePort();
		const token = randomBytes(32).toString("hex");
		this.control.signal.throwIfAborted();
		this.watch(
			spawn(process.execPath, ["--import", "tsx", "packages/backend/src/main.ts"], {
				cwd: root,
				env: {
					...process.env,
					ARGON_HOME: this.home,
					ARGON_HOST: host,
					ARGON_PORT: String(port),
					ARGON_TOKEN: token,
					ARGON_LOG_LEVEL: "warn",
				},
				stdio: ["ignore", "ignore", "inherit"],
			}),
		);
		const client = new WebSocketAgentClient({ url: `ws://${host}:${port}`, token, clientName: "codex-ab" });
		this.client = client;
		await new Promise<void>((resolve, reject) => {
			const off = client.onConnectionChange((s) => {
				if (s.status === "failed") reject(new Error(s.error.message));
				if (s.status === "connected") {
					off();
					if (!s.capabilities.includes("codex.exec") || !s.capabilities.includes("codex.process"))
						reject(new Error("Backend lacks Codex exec/process support"));
					else resolve();
				}
			});
		});
		client.onConnectionChange((s) => {
			if (s.status === "disconnected" || s.status === "failed") this.fail(new Error("Lost backend event stream"));
		});
		const { config } = await client.request("presets.apply", {
			presetId: "codex",
			overrides: {
				mode: "codex_vm",
				shellTool: "exec_command",
				features: { ask: false, subagents: false, "plan-mode": false },
			},
		});
		assert(
			config.tools?.include?.includes("view_image") && config.shellTool === "exec_command",
			"Codex tools unavailable",
		);
		const { sessionId } = (await client.request("sessions.create", { cwd: this.cwd })).state;
		await client.request("sessions.setModel", { sessionId, model });
		await client.request("sessions.setPermissionMode", { sessionId, mode: "workspace-write" });
		const snap = await client.request("sessions.attach", { sessionId });
		assert("snapshot" in snap);
		let state: SessionState = snap.snapshot.state;
		assert(
			state.model?.id === model.id &&
				state.model.provider === model.provider &&
				state.permissionMode === "workspace-write",
			"Argon model or permission mismatch",
		);
		let pending = 0;
		// Exec completion messages are hidden. An exit must be followed by a model turn
		// (whether consumed by a poll, steered at turn_end or delivered by an idle wake).
		let awaitingTurn = false;
		const events: { t: number; event: unknown }[] = [];
		client.onSessionEvent(({ sessionId: id, event }) => {
			if (id !== sessionId) return;
			state = applySessionEvent(state, event);
			if (!/delta/i.test(event.type)) events.push({ t: Date.now() - this.started, event });
			if (event.type === "interaction_requested") {
				const i = event.interaction;
				const response = approval(i);
				this.metrics.approvals.push({
					id: i.id,
					kind: i.kind,
					tool: i.kind === "tool_approval" ? i.toolName : undefined,
					response,
				});
				pending++;
				void client
					.request("interactions.respond", { sessionId, interactionId: i.id, response })
					.catch(this.fail)
					.finally(() => pending--);
			}
			if (event.type === "notification" && event.level === "error" && event.message.includes("deliver process exit"))
				this.fail(new Error(event.message));
			if (event.type === "exec_process") {
				this.lastActivity = Date.now();
				if (event.process.status !== "running") awaitingTurn = true;
			}
			if (event.type === "item_added" && event.item.kind === "assistant") awaitingTurn = false;
			if (event.type === "run_settled" && event.outcome === "error") awaitingTurn = false;
			if (event.type === "run_started" || event.type === "run_settled") {
				this.lastActivity = Date.now();
				this.settled = event.type === "run_settled";
			}
		});
		this.started = Date.now();
		try {
			const res = await client.request("sessions.prompt", {
				sessionId,
				clientMessageId: randomUUID(),
				text: prompts[this.name],
			});
			assert.equal(res.disposition, "started");
			await this.wait(
				() =>
					state.status === "idle" &&
					!awaitingTurn &&
					!pending &&
					!state.pendingInteractions.length &&
					!state.processes?.length &&
					!state.queue.steering.length &&
					!state.queue.followUp.length &&
					!Object.values(state.tools).some((t) => t.status === "running" || t.status === "pending"),
			);
		} finally {
			if (process.env.AB_TRACE) {
				const dir = join(process.cwd(), "scripts", ".ab-results", "traces");
				await mkdir(dir, { recursive: true });
				await writeFile(
					join(dir, `${this.name}-argon-${Date.now()}.json`),
					JSON.stringify({ items: state.items, tools: state.tools, events }, null, 1),
				);
			}
			for (const t of Object.values(state.tools)) this.metrics.call(t.name, t.args);
			for (const item of state.items)
				if (item.kind === "assistant") {
					this.metrics.usage(item.usage);
					this.metrics.answer = item.blocks.flatMap((b) => (b.type === "text" ? [b.text] : [])).join("");
					this.metrics.error = item.errorMessage ?? "";
				}
		}
		if (state.lastRunOutcome === "error") throw new Error(this.metrics.error || "Argon run failed");
	}
	async pi() {
		await copyConfig(piDir, this.home, ["models.json", "models-store.json"]);
		await redirectProvider(join(this.home, "models.json"));
		// Use Argon's still-valid login for the model provider: refreshing an OAuth token in a temporary copy
		// would rotate the refresh token and silently log the real pi or Argon config out.
		const argonAuth = JSON.parse(await readFile(join(homedir(), ".argon", "agent", "auth.json"), "utf8"));
		const credential = argonAuth[model.provider];
		assert(credential, `Argon is not logged in to ${model.provider}`);
		if (typeof credential.expires === "number")
			assert(
				credential.expires - Date.now() > 3_600_000,
				`${model.provider} token expires within an hour; refresh it in Argon first`,
			);
		await writeFile(join(this.home, "auth.json"), JSON.stringify({ [model.provider]: credential }), { mode: 0o600 });
		await writeFile(
			join(this.home, "pi-codex-conversion.json"),
			JSON.stringify({ executionMode: piMode, scope: { mode: "all" } }),
		);
		assert(existsSync(extension), "Missing pi-codex-conversion");
		this.control.signal.throwIfAborted();
		const child = spawn(
			"/opt/homebrew/bin/pi",
			["--agent-dir", this.home, "--mode", "rpc", "--no-session", "--extension", extension, "--model", modelName],
			{ cwd: this.cwd, stdio: ["pipe", "pipe", "inherit"] },
		);
		this.watch(child);
		child.stdin.on("error", this.fail);
		const requests = new Map<string, (data: RpcData) => void>();
		const send = (payload: object) => child.stdin.write(`${JSON.stringify(payload)}\n`);
		const rpc = (type: string, message?: string) =>
			new Promise<RpcData>((resolve) => {
				this.control.signal.throwIfAborted();
				const id = randomUUID();
				requests.set(id, resolve);
				send({ type, id, message });
			});
		const calls = new Map<string, Call>();
		const sessions = new Set<number>();
		const completed = new Set<number>();
		const cells = new Set<string>();
		const observe = (call: Call | undefined, result?: ToolResult) => {
			if (call?.name !== "exec_command" && call?.name !== "write_stdin") return;
			const d = result?.details;
			if (typeof d?.session_id === "number") sessions.add(d.session_id);
			if (typeof d?.exit_code === "number" && typeof call.args?.session_id === "number")
				completed.add(call.args.session_id);
		};
		const notice = (message: Message) => {
			if (typeof message.content !== "string" || !message.content.startsWith("Background shell completion:\n")) return;
			for (const entry of JSON.parse(message.content.slice(message.content.indexOf("\n") + 1)))
				completed.add(entry.session_id);
		};
		const onEvent = (e: RpcEvent) => {
			if (e.type === "response") {
				if (!e.success) throw new Error(e.error ?? "RPC failure");
				requests.get(e.id)?.(e.data);
				requests.delete(e.id);
				return;
			}
			if (e.type === "extension_ui_request") {
				if (["confirm", "select", "input", "editor"].includes(e.method)) {
					const response =
						e.method === "confirm"
							? { confirmed: true }
							: { value: e.options?.find((o) => /allow|approve|yes/i.test(o)) ?? e.options?.[0] ?? "yes" };
					this.metrics.approvals.push({ id: e.id, method: e.method, title: e.title, response });
					send({ type: "extension_ui_response", id: e.id, ...response });
				}
				return;
			}
			if (e.type === "agent_start" || e.type === "agent_settled") {
				this.settled = e.type === "agent_settled";
				this.lastActivity = Date.now();
			}
			if (e.type === "message_end") {
				const m = e.message;
				if (m.role === "assistant") {
					this.metrics.usage(m.usage);
					this.metrics.answer =
						typeof m.content === "string"
							? m.content
							: m.content.map((b) => (b.type === "text" ? b.text : "")).join("");
					this.metrics.error = m.errorMessage ?? "";
				} else if (m.role === "custom") notice(m);
			}
			if (e.type === "tool_execution_start") {
				calls.set(e.toolCallId, { name: e.toolName, args: e.args });
				this.metrics.call(e.toolName, e.args);
			}
			if (e.type === "tool_execution_end") {
				observe(calls.get(e.toolCallId), e.result);
				const d = e.result?.details;
				if (d?.codeMode && d.cellId) {
					if (d.status === "yielded") cells.add(d.cellId);
					else cells.delete(d.cellId);
				}
				for (const t of d?.traces ?? []) {
					// Some extension tools use Pi's nested executeTool (already counted).
					const key = `trace:${d?.cellId}:${t.id}`;
					if (!calls.has(key) && !t.nativeCallIds?.some((id) => calls.has(id))) this.metrics.call(t.name, t.input);
					const call = { name: t.name, args: t.input };
					calls.set(key, call);
					observe(call, t.result);
				}
			}
		};
		const raw: { t: number; event: unknown }[] = [];
		createInterface({ input: child.stdout, crlfDelay: Infinity }).on("line", (line) => {
			if (!line.startsWith("{")) return;
			try {
				const event = JSON.parse(line);
				if (process.env.AB_TRACE && !/delta/i.test(event.type)) raw.push({ t: Date.now() - this.started, event });
				onEvent(event);
			} catch (err) {
				this.fail(err);
			}
		});
		const state = await rpc("get_state");
		assert(state.model?.provider === model.provider && state.model.id === model.id, "Pi model mismatch");
		this.started = Date.now();
		await rpc("prompt", prompts[this.name]);
		const dump = async () => {
			if (!process.env.AB_TRACE) return;
			const dir = join(process.cwd(), "scripts", ".ab-results", "traces");
			await mkdir(dir, { recursive: true });
			await writeFile(
				join(dir, `${this.name}-pi-${Date.now()}.json`),
				JSON.stringify({ sessions: [...sessions], completed: [...completed], cells: [...cells], events: raw }, null, 1),
			);
		};
		try {
			await this.wait(
				() => cells.size === 0,
				async () => {
					if ([...sessions].some((id) => !completed.has(id))) {
						for (const msg of (await rpc("get_messages")).messages ?? []) if (msg.role === "custom") notice(msg);
						if ([...sessions].some((id) => !completed.has(id))) return false;
					}
					const s = await rpc("get_state");
					return !s.isStreaming && !s.isCompacting && !s.pendingMessageCount;
				},
			);
		} finally {
			await dump();
		}
	}
	async close() {
		this.client?.close();
		const child = this.child;
		if (!child?.pid || child.exitCode !== null || child.signalCode !== null) return;
		const done = new Promise<void>((resolve) => child.once("exit", () => resolve()));
		// Pi RPC has no shutdown command. EOF disposes the runtime and its extensions.
		if (this.side === "pi") child.stdin?.end();
		else child.kill("SIGTERM");
		await Promise.race([done, delay(3000, undefined, { ref: false })]);
		if (child.exitCode === null && child.signalCode === null) {
			child.kill("SIGKILL");
			await done;
		}
	}
}

interface Call {
	name: string;
	args?: { session_id?: number };
}
interface ToolResult {
	details?: {
		session_id?: number;
		exit_code?: number;
		codeMode?: boolean;
		cellId?: string;
		status?: string;
		traces?: { id: string; name: string; input: Call["args"]; nativeCallIds?: string[]; result?: ToolResult }[];
	};
}
interface Message {
	role: string;
	content: string | { type: string; text?: string }[];
	usage?: { input: number; output: number };
	errorMessage?: string;
}
interface RpcData {
	model?: typeof model;
	isStreaming?: boolean;
	isCompacting?: boolean;
	pendingMessageCount?: number;
	messages?: Message[];
}
type RpcEvent =
	| { type: "response"; id: string; success: boolean; error?: string; data: RpcData }
	| { type: "extension_ui_request"; id: string; method: string; title?: string; options?: string[] }
	| { type: "agent_start" | "agent_settled" }
	| { type: "message_end"; message: Message }
	| { type: "tool_execution_start"; toolCallId: string; toolName: string; args: Call["args"] }
	| { type: "tool_execution_end"; toolCallId: string; result?: ToolResult };

let active: Run | undefined;
let interrupted = false;
for (const signal of ["SIGINT", "SIGTERM"])
	process.on(signal, () => {
		interrupted = true;
		active?.fail(new Error(signal));
	});
async function run(side: Side, name: Scenario, iteration: number, files: Record<string, string>, value: string) {
	if (side === "pi" && name === "browser-deferred")
		return { iteration, scenario: name, side, pass: null, reason: "Argon-only scenario" };
	if (side === "pi" && name === "vm-store" && piMode !== "vm" && existsSync(extension)) {
		return {
			iteration,
			scenario: name,
			side,
			pass: null,
			reason: "Pi extension lacks VM mode",
			wallMs: 0,
			...new Metrics(),
			approvalCount: 0,
		};
	}
	const dir = await realpath(await mkdtemp(join(tmpdir(), "codex-ab-")));
	const cwd = join(dir, "work");
	const home = join(dir, "home");
	const job = new Run(side, name, cwd, home);
	active = job;
	const begin = Date.now();
	let reason = "";
	let wallMs = 0;
	const timer = setTimeout(() => job.fail(new Error(`Timeout after ${timeout} ms`)), timeout);
	const { signal } = job.control;
	try {
		await mkdir(cwd);
		await mkdir(home, { mode: 0o700 });
		for (const [file, text] of Object.entries(files))
			await writeFile(join(cwd, file), text, { mode: file.endsWith(".sh") ? 0o755 : 0o644 });
		signal.throwIfAborted();
		await Promise.race([
			job[side](),
			new Promise<never>((_, reject) => signal.addEventListener("abort", () => reject(signal.reason), { once: true })),
		]);
		signal.throwIfAborted();
		await check(cwd, name, files, value, job.metrics);
		signal.throwIfAborted();
	} catch (err) {
		const error = signal.aborted ? signal.reason : err;
		reason = error instanceof Error ? error.message : String(error);
	} finally {
		wallMs = Date.now() - (job.started || begin);
		clearTimeout(timer);
		await job.close();
		try {
			for (const pid of processes(cwd, name)) {
				try {
					process.kill(pid, "SIGKILL");
				} catch {
					/* Already exited. */
				}
			}
		} catch (err) {
			reason ||= String(err);
		}
		await rm(dir, { recursive: true, force: true });
		active = undefined;
	}
	return {
		iteration,
		scenario: name,
		side,
		pass: !reason,
		reason,
		wallMs,
		...job.metrics,
		approvalCount: job.metrics.approvals.length,
	};
}
const results: Awaited<ReturnType<typeof run>>[] = [];
const out = join(root, "scripts/.ab-results");
await mkdir(out, { recursive: true });
const path = join(out, `${new Date().toISOString().replaceAll(":", "-")}.json`);
console.log("run scenario         side  result seconds turns polls tokens(in/cached/out) approvals tools");
for (let i = 1; i <= repeat && !interrupted; i++) {
	for (const name of selected as Scenario[]) {
		if (interrupted) break;
		const value = randomBytes(12).toString("hex");
		const files = fixture(name, value);
		for (const side of ["argon", "pi"] as const) {
			if (interrupted || (values.side !== "both" && values.side !== side)) continue;
			const r = await run(side, name, i, files, value);
			results.push(r);
			const tokens = r.tokens ? `${r.tokens.input}/${r.tokens.cacheRead}/${r.tokens.output}` : "-";
			console.log(
				i.toString().padEnd(3),
				name.padEnd(16),
				side.padEnd(5),
				r.pass === null ? "n/a   " : r.pass ? "PASS  " : "FAIL  ",
				(r.wallMs / 1000).toFixed(1).padStart(6),
				String(r.turns).padStart(5),
				String(r.polls).padStart(5),
				tokens.padStart(14),
				String(r.approvalCount).padStart(9),
				Object.entries(r.tools)
					.map(([k, v]) => `${k}=${v}`)
					.join(" "),
				r.reason.split("\n")[0],
			);
			await writeFile(
				path,
				`${JSON.stringify(
					{
						model: modelName,
						timeout,
						quietMs,
						prompts,
						argon: { preset: "codex", mode: "codex_vm", permission: "workspace-write" },
						pi: { extension, executionMode: piMode, scope: "all", mode: "rpc" },
						results,
					},
					null,
					2,
				)}\n`,
				{ mode: 0o600 },
			);
		}
	}
}
console.log(path);
if (interrupted || results.some((r) => r.pass === false)) process.exitCode = 1;
