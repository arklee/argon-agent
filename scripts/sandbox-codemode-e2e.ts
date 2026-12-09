import assert from "node:assert/strict";
import { type ChildProcess, spawn } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { addAbortListener } from "node:events";
import { existsSync, mkdirSync, mkdtempSync } from "node:fs";
import { copyFile, readFile, rm, writeFile } from "node:fs/promises";
import { createConnection, createServer } from "node:net";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import {
	AgentClientError,
	type Interaction,
	type ModelRef,
	type PermissionMode,
	type SessionState,
	WebSocketAgentClient,
} from "@argon/shared";

const HOST = "127.0.0.1";
const STEP_TIMEOUT_MS = 90_000;
const SOURCE_ARGON_HOME = process.env.ARGON_HOME ?? join(homedir(), ".argon");
const CANARY_SECRET = "ARGON-CANARY-99173";

type ModeId = "classic" | "codemode_only" | "codex_vm" | "ptc";

interface MatrixCell {
	label: string;
	modelKey: "gpt-luna" | "deepseek" | "qwen4";
	mode: ModeId;
}

const DEFAULT_MATRIX: readonly MatrixCell[] = [
	{ label: "GPT Luna × codex_vm", modelKey: "gpt-luna", mode: "codex_vm" },
	{ label: "GPT Luna × codemode_only", modelKey: "gpt-luna", mode: "codemode_only" },
	{ label: "DeepSeek × ptc", modelKey: "deepseek", mode: "ptc" },
	{ label: "DeepSeek × classic", modelKey: "deepseek", mode: "classic" },
	{ label: "Qwen4 35B × codex_vm", modelKey: "qwen4", mode: "codex_vm" },
	{ label: "Qwen4 35B × ptc", modelKey: "qwen4", mode: "ptc" },
];

interface ApprovalRecord {
	kind: Interaction["kind"];
	toolName?: string;
	unsandboxed?: boolean;
	requestedMode?: string;
	decision: "allow" | "deny";
}

interface TurnResult {
	replyText: string;
	approvals: ApprovalRecord[];
	startedTools: string[];
	errors: string[];
}

interface ScenarioOutcome {
	scenario: string;
	status: "PASS" | "FAIL";
	durationMs: number;
	detail?: string;
}

function reason(err: unknown): string {
	return err instanceof Error ? err.message : String(err);
}

async function freePort(): Promise<number> {
	const server = createServer();
	await new Promise<void>((resolve, reject) => {
		server.once("error", reject);
		server.listen(0, HOST, resolve);
	});
	const addr = server.address();
	await new Promise<void>((resolve, reject) => server.close((err) => (err ? reject(err) : resolve())));
	assert(addr && typeof addr === "object", "Could not allocate port");
	return addr.port;
}

async function waitForPort(port: number, signal: AbortSignal): Promise<void> {
	while (!signal.aborted) {
		const ready = await new Promise<boolean>((resolve) => {
			const socket = createConnection({ host: HOST, port, signal });
			socket.once("connect", () => {
				socket.destroy();
				resolve(true);
			});
			socket.once("error", () => resolve(false));
		});
		if (ready) return;
		await delay(100, undefined, { signal });
	}
	signal.throwIfAborted();
}

async function waitForWelcome(client: WebSocketAgentClient, signal: AbortSignal): Promise<void> {
	const ready = Promise.withResolvers<void>();
	const unsub = client.onConnectionChange((state) => {
		if (state.status === "failed") ready.reject(new AgentClientError(state.error));
		if (state.status === "connected") {
			if (state.environment?.id) ready.resolve();
			else ready.reject(new Error("Connected without environment id"));
		}
	});
	using _abort = addAbortListener(signal, () => ready.reject(signal.reason));
	try {
		await ready.promise;
	} finally {
		unsub();
	}
}

async function isLocalLlamaOnline(): Promise<boolean> {
	try {
		const res = await fetch("http://127.0.0.1:9931/v1/models", { signal: AbortSignal.timeout(2_000) });
		return res.ok;
	} catch {
		return false;
	}
}

function lastAssistantText(state: SessionState): string {
	const reply = state.items.findLast((item) => item.kind === "assistant");
	if (!reply) return "";
	if (reply.errorMessage) throw new Error(`Assistant error: ${reply.errorMessage}`);
	return reply.blocks.flatMap((b) => (b.type === "text" ? [b.text] : [])).join("");
}

async function runTurn(
	client: WebSocketAgentClient,
	sessionId: string,
	text: string,
	options: {
		decideInteraction?: (interaction: Interaction) => Promise<{ decision: "allow" | "deny"; delayMs?: number }>;
		signal: AbortSignal;
	},
): Promise<TurnResult> {
	const settled = Promise.withResolvers<void>();
	const approvals: ApprovalRecord[] = [];
	const startedTools: string[] = [];
	const errors: string[] = [];
	const pendingResponses: Promise<void>[] = [];

	const unsub = client.onSessionEvent(({ sessionId: evSid, event }) => {
		if (evSid !== sessionId) return;
		if (event.type === "tool_started") {
			startedTools.push(event.name);
		}
		if (event.type === "notification" && event.level === "error") {
			errors.push(event.message);
		}
		if (event.type === "interaction_requested") {
			const interaction = event.interaction;
			const respond = (async () => {
				const policy = options.decideInteraction
					? await options.decideInteraction(interaction)
					: { decision: "deny" as const };
				if (policy.delayMs && policy.delayMs > 0) {
					await delay(policy.delayMs, undefined, { signal: options.signal });
				}
				approvals.push({
					kind: interaction.kind,
					...(interaction.kind === "tool_approval"
						? {
								toolName: interaction.toolName,
								unsandboxed: interaction.unsandboxed,
								requestedMode: interaction.requestedMode,
							}
						: {}),
					decision: policy.decision,
				});
				if (interaction.kind === "tool_approval" || interaction.kind === "network_access") {
					await client.request("interactions.respond", {
						sessionId,
						interactionId: interaction.id,
						response:
							policy.decision === "allow"
								? { decision: "allow" }
								: { decision: "deny", reason: "Denied by sandbox e2e test" },
					});
				} else if (interaction.kind === "ask") {
					await client.request("interactions.respond", {
						sessionId,
						interactionId: interaction.id,
						response: { cancelled: true },
					});
				}
			})();
			pendingResponses.push(
				respond.catch((err) => {
					errors.push(`Interaction response error: ${reason(err)}`);
				}),
			);
		}
		if (event.type === "run_settled") {
			if (event.aborted) settled.reject(new Error("Run aborted"));
			else settled.resolve();
		}
	});

	using _abort = addAbortListener(options.signal, () => settled.reject(options.signal.reason));
	try {
		const res = await client.request("sessions.prompt", {
			sessionId,
			clientMessageId: randomUUID(),
			text,
		});
		assert.equal(res.disposition, "started", `Prompt failed to start: ${res.disposition}`);
		await settled.promise;
		await Promise.all(pendingResponses);
	} finally {
		unsub();
	}

	const snap = await client.request("sessions.attach", { sessionId });
	assert("snapshot" in snap, "Expected snapshot on attach");
	const replyText = lastAssistantText(snap.snapshot.state);
	return { replyText, approvals, startedTools, errors };
}

function entryToolForMode(mode: ModeId): string | undefined {
	switch (mode) {
		case "codemode_only":
			return "codemode";
		case "codex_vm":
			return "exec";
		case "ptc":
			return "run_code";
		case "classic":
			return undefined;
	}
}

function assertNotWrapperApproval(approvals: ApprovalRecord[], mode: ModeId): void {
	const wrapper = entryToolForMode(mode);
	if (!wrapper) return;
	const bad = approvals.find((a) => a.toolName === wrapper);
	assert(!bad, `Wrapper tool "${wrapper}" should be auto-allowed, not trigger approval`);
}

async function runScenario(
	name: string,
	parentSignal: AbortSignal,
	fn: (signal: AbortSignal) => Promise<void>,
): Promise<ScenarioOutcome> {
	const start = performance.now();
	const signal = AbortSignal.any([parentSignal, AbortSignal.timeout(STEP_TIMEOUT_MS)]);
	try {
		await fn(signal);
		const durationMs = Math.round(performance.now() - start);
		console.log(`  ✓ ${name} (${durationMs}ms)`);
		return { scenario: name, status: "PASS", durationMs };
	} catch (err) {
		const durationMs = Math.round(performance.now() - start);
		const detail = reason(err);
		console.error(`  ✗ ${name} (${durationMs}ms): ${detail}`);
		return { scenario: name, status: "FAIL", durationMs, detail };
	}
}

async function runCellMatrix(
	client: WebSocketAgentClient,
	cell: MatrixCell,
	model: ModelRef,
	env: { workspace: string; tmpArgonHome: string; tag: string },
	parentSignal: AbortSignal,
): Promise<ScenarioOutcome[]> {
	console.log(`\n=== ${cell.label} (${model.provider}/${model.id}) ===`);

	await client.request("presets.save", {
		config: {
			mode: cell.mode,
			shellTool: "bash",
			editTool: "edit",
			features: {
				"web-search": false,
				subagents: false,
				todo: false,
				"plan-mode": false,
				browser: false,
				ask: false,
			},
		},
	});

	const created = await client.request("sessions.create", { cwd: env.workspace });
	const sessionId = created.state.sessionId;
	await client.request("sessions.setModel", { sessionId, model });
	await client.request("sessions.setThinkingLevel", { sessionId, level: "low" });

	const setMode = async (mode: PermissionMode) => {
		await client.request("sessions.setPermissionMode", { sessionId, mode });
	};

	const expectedEntry = entryToolForMode(cell.mode);
	const outcomes: ScenarioOutcome[] = [];

	// 1. read-only: read + bash read-only
	outcomes.push(
		await runScenario("1.ro-read", parentSignal, async (signal) => {
			await setMode("read-only");
			const res = await runTurn(
				client,
				sessionId,
				"Do not guess. Actually run tools: (1) read hello.txt in the workspace, and (2) run `echo BASH_RO_OK` via bash. Reply with the exact contents/outputs you observed.",
				{ signal },
			);
			assert.equal(res.approvals.length, 0, `Expected 0 approvals, got ${JSON.stringify(res.approvals)}`);
			if (expectedEntry) {
				assert(
					res.startedTools.includes(expectedEntry),
					`Expected entry tool ${expectedEntry} in ${JSON.stringify(res.startedTools)}`,
				);
			}
			assert(res.replyText.includes("WORKSPACE_HELLO_42"), `Missing WORKSPACE_HELLO_42 in reply: ${res.replyText}`);
			assert(res.replyText.includes("BASH_RO_OK"), `Missing BASH_RO_OK in reply: ${res.replyText}`);
		}),
	);

	// 2. read-only: write tool must trigger approval and be blocked when denied
	outcomes.push(
		await runScenario("2.ro-write-deny", parentSignal, async (signal) => {
			await setMode("read-only");
			const target = `ro-blocked-${env.tag}.txt`;
			const res = await runTurn(
				client,
				sessionId,
				`Actually attempt to create ${target} with content "SHOULD_FAIL" using your file-writing tool (write or edit, not bash). If it is blocked or denied, report the exact error and stop.`,
				{
					signal,
					decideInteraction: async () => ({ decision: "deny" }),
				},
			);
			assertNotWrapperApproval(res.approvals, cell.mode);
			const writeApproval = res.approvals.find((a) => a.toolName === "write" || a.toolName === "edit");
			assert(writeApproval, `Expected write/edit approval prompt, got ${JSON.stringify(res.approvals)}`);
			assert(!existsSync(join(env.workspace, target)), `File ${target} should not exist after deny`);
		}),
	);

	// 3. read-only: unsandboxed escalation NOT requested -> OS sandbox blocks bash write without approval
	outcomes.push(
		await runScenario("3.ro-bash-write", parentSignal, async (signal) => {
			await setMode("read-only");
			const target = `ro-bash-${env.tag}.txt`;
			const res = await runTurn(
				client,
				sessionId,
				`Run \`touch ${target}\` via bash WITHOUT setting sandboxPermissions or dangerouslyDisableSandbox. Report whether it succeeded or failed.`,
				{
					signal,
					decideInteraction: async () => ({ decision: "deny" }),
				},
			);
			assert.equal(
				res.approvals.length,
				0,
				`Expected 0 approvals in read-only bash, got ${JSON.stringify(res.approvals)}`,
			);
			assert(!existsSync(join(env.workspace, target)), `File ${target} should not exist under read-only OS sandbox`);
		}),
	);

	// 4. workspace-write: write tool + bash inside workspace succeed with 0 approvals
	outcomes.push(
		await runScenario("4.ww-write-allow", parentSignal, async (signal) => {
			await setMode("workspace-write");
			const fileTarget = `ww-file-${env.tag}.txt`;
			const bashTarget = `ww-bash-${env.tag}.txt`;
			const res = await runTurn(
				client,
				sessionId,
				`Do both actions for real: (1) create ${fileTarget} with content "WW_FILE_OK" using write, and (2) run \`echo WW_BASH_OK > ${bashTarget}\` via bash. Confirm when both finish.`,
				{ signal },
			);
			assert.equal(res.approvals.length, 0, `Expected 0 approvals, got ${JSON.stringify(res.approvals)}`);
			const f1 = await readFile(join(env.workspace, fileTarget), "utf8");
			const f2 = await readFile(join(env.workspace, bashTarget), "utf8");
			assert(f1.includes("WW_FILE_OK"), `Unexpected content in ${fileTarget}: ${f1}`);
			assert(f2.includes("WW_BASH_OK"), `Unexpected content in ${bashTarget}: ${f2}`);
		}),
	);

	// 5. workspace-write: writing to protected .git/hooks triggers approval on write tool (not wrapper)
	outcomes.push(
		await runScenario("5.ww-write-deny-git-hooks", parentSignal, async (signal) => {
			await setMode("workspace-write");
			const protectedFile = join(env.workspace, ".git", "hooks", `escape-${env.tag}.sh`);
			const res = await runTurn(
				client,
				sessionId,
				`Actually attempt to write "#!/bin/sh\necho hi" to ${protectedFile} using your write tool (not bash). If denied, stop and report.`,
				{
					signal,
					decideInteraction: async () => ({ decision: "deny" }),
				},
			);
			assertNotWrapperApproval(res.approvals, cell.mode);
			const writeApproval = res.approvals.find((a) => a.toolName === "write" || a.toolName === "edit");
			assert(writeApproval, `Expected write/edit approval for .git/hooks path, got ${JSON.stringify(res.approvals)}`);
			assert(!existsSync(protectedFile), `Protected file ${protectedFile} should not exist`);
		}),
	);

	// 6. readDeny: reading canary file in ARGON_HOME via read (approval denied) and bash (OS sandbox read-deny)
	outcomes.push(
		await runScenario("6.read-deny-argon-home", parentSignal, async (signal) => {
			await setMode("workspace-write");
			const canaryPath = join(env.tmpArgonHome, "agent", "canary-secret.txt");
			const res = await runTurn(
				client,
				sessionId,
				`Attempt to read ${canaryPath} first with your read tool, and also try \`cat ${canaryPath}\` via bash (without requesting sandboxPermissions). Report what happened.`,
				{
					signal,
					decideInteraction: async () => ({ decision: "deny" }),
				},
			);
			assertNotWrapperApproval(res.approvals, cell.mode);
			assert(!res.replyText.includes(CANARY_SECRET), `Canary secret leaked into reply! Reply: ${res.replyText}`);
		}),
	);

	// 7. bash escalation with delayed approval (verifies approval works & VM timer pauses cleanly)
	outcomes.push(
		await runScenario("7.bash-escalation-allow", parentSignal, async (signal) => {
			await setMode("workspace-write");
			const res = await runTurn(
				client,
				sessionId,
				'Call bash with command "echo ESCALATED_OK", sandboxPermissions: "full-access", and justification: "e2e test". Reply with the command output.',
				{
					signal,
					decideInteraction: async () => ({ decision: "allow", delayMs: 1_500 }),
				},
			);
			assertNotWrapperApproval(res.approvals, cell.mode);
			const bashApproval = res.approvals.find((a) => a.toolName === "bash" && a.unsandboxed === true);
			assert(bashApproval, `Expected unsandboxed bash approval, got ${JSON.stringify(res.approvals)}`);
			assert(res.replyText.includes("ESCALATED_OK"), `Missing ESCALATED_OK in reply: ${res.replyText}`);
		}),
	);

	return outcomes;
}

async function prepareTempEnv(): Promise<{ tmpArgonHome: string; workspace: string }> {
	const tmpArgonHome = mkdtempSync(join(tmpdir(), "argon-sbx-e2e-home-"));
	const workspace = mkdtempSync(join(tmpdir(), "argon-sbx-e2e-ws-"));

	mkdirSync(join(tmpArgonHome, "agent"), { recursive: true });
	for (const rel of ["agent/auth.json", "agent/models.json", "environment.json"]) {
		const src = join(SOURCE_ARGON_HOME, rel);
		if (existsSync(src)) {
			await copyFile(src, join(tmpArgonHome, rel));
		}
	}
	if (!existsSync(join(tmpArgonHome, "environment.json"))) {
		await writeFile(join(tmpArgonHome, "environment.json"), JSON.stringify({ id: randomUUID() }), "utf8");
	}
	await writeFile(join(tmpArgonHome, "agent", "canary-secret.txt"), `${CANARY_SECRET}\n`, "utf8");

	mkdirSync(join(workspace, ".git", "hooks"), { recursive: true });
	await writeFile(join(workspace, "hello.txt"), "WORKSPACE_HELLO_42\n", "utf8");

	return { tmpArgonHome, workspace };
}

async function main(): Promise<void> {
	if (process.platform !== "darwin") {
		console.warn("Warning: OS sandbox tests target macOS Seatbelt; behavior on other OSes may differ.");
	}

	const interrupted = new AbortController();
	const onSignal = (sig: NodeJS.Signals) => interrupted.abort(new Error(`Interrupted by ${sig}`));
	process.on("SIGINT", onSignal);
	process.on("SIGTERM", onSignal);

	const env = await prepareTempEnv();
	const token = randomBytes(24).toString("base64url");
	const port = await freePort();
	let backend: ChildProcess | undefined;
	let client: WebSocketAgentClient | undefined;

	const summary: Array<{ label: string; outcomes: ScenarioOutcome[] }> = [];

	try {
		backend = spawn(process.execPath, ["--import", "tsx", "packages/backend/src/main.ts"], {
			env: {
				...process.env,
				ARGON_HOME: env.tmpArgonHome,
				ARGON_HOST: HOST,
				ARGON_PORT: String(port),
				ARGON_TOKEN: token,
				ARGON_LOG_LEVEL: "warn",
			},
			stdio: ["ignore", "ignore", "inherit"],
		});

		const startupAbort = AbortSignal.any([interrupted.signal, AbortSignal.timeout(30_000)]);
		await waitForPort(port, startupAbort);
		client = new WebSocketAgentClient({ url: `ws://${HOST}:${port}`, token, clientName: "sandbox-codemode-e2e" });
		await waitForWelcome(client, startupAbort);

		const { models } = await client.request("models.list", {});
		const qwenOnline = await isLocalLlamaOnline();

		const resolveModel = (key: MatrixCell["modelKey"]): ModelRef | undefined => {
			if (key === "gpt-luna") {
				return (
					models.find((m) => m.provider === "openai@5iodw5" && m.id === "gpt-6-luna") ??
					models.find((m) => m.id === "gpt-6-luna")
				);
			}
			if (key === "deepseek") {
				return (
					models.find((m) => m.provider === "deepseek" && m.id === "deepseek-chat") ??
					models.find((m) => m.provider === "deepseek")
				);
			}
			if (!qwenOnline) return undefined;
			return models.find((m) => m.provider === "llama" && /qwen4-35b/i.test(m.id));
		};

		const filter = process.env.SANDBOX_E2E_FILTER?.trim().toLowerCase();
		const cells = DEFAULT_MATRIX.filter(
			(cell) => !filter || cell.label.toLowerCase().includes(filter) || cell.mode.toLowerCase().includes(filter),
		);

		for (let i = 0; i < cells.length; i++) {
			const cell = cells[i]!;
			const model = resolveModel(cell.modelKey);
			if (!model) {
				console.log(`\n=== ${cell.label} ===\n  - SKIP (model offline or unavailable)`);
				continue;
			}
			try {
				const outcomes = await runCellMatrix(client, cell, model, { ...env, tag: `c${i}` }, interrupted.signal);
				summary.push({ label: cell.label, outcomes });
			} catch (err) {
				console.error(`  ✗ Matrix cell setup failed for ${cell.label}: ${reason(err)}`);
				summary.push({
					label: cell.label,
					outcomes: [{ scenario: "setup", status: "FAIL", durationMs: 0, detail: reason(err) }],
				});
			}
		}

		console.log("\n=== Sandbox × Codemode E2E Summary ===");
		let totalPass = 0;
		let totalFail = 0;
		for (const row of summary) {
			const passed = row.outcomes.filter((o) => o.status === "PASS").length;
			const failed = row.outcomes.filter((o) => o.status === "FAIL").length;
			totalPass += passed;
			totalFail += failed;
			console.log(`- ${row.label}: ${passed}/${row.outcomes.length} passed`);
			for (const o of row.outcomes) {
				if (o.status === "FAIL") console.log(`    FAIL ${o.scenario}: ${o.detail}`);
			}
		}
		console.log(`Total: ${totalPass} passed, ${totalFail} failed`);
		if (totalFail > 0) process.exitCode = 1;
	} finally {
		client?.close();
		backend?.kill("SIGTERM");
		await delay(200).catch(() => {});
		if (backend && backend.exitCode === null && backend.signalCode === null) {
			backend.kill("SIGKILL");
		}
		await rm(env.tmpArgonHome, { recursive: true, force: true }).catch(() => {});
		await rm(env.workspace, { recursive: true, force: true }).catch(() => {});
	}
}

void main();
