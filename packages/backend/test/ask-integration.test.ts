import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PROTOCOL_VERSION, type ServerFrame } from "@argon/shared";
import type { AgentSession, ExtensionToolContext } from "@earendil-works/pi-coding-agent";
import { expect, it, vi } from "vitest";
import WebSocket from "ws";
import { loadConfig } from "../src/config.ts";
import { SessionRegistry } from "../src/registry.ts";
import { startServer } from "../src/server.ts";
import { ArgonSettingsStore } from "../src/settings.ts";

vi.mock("../src/magpie-host.ts", () => ({
	MagpieHost: class {
		async start() {}
		async dispose() {}
	},
}));

it("registers ask in the SDK and answers over WS after reconnect, including legacy clients", async () => {
	const home = await mkdtemp(join(tmpdir(), "argon-ask-"));
	const registry = await SessionRegistry.create({
		agentDir: join(home, "agent"),
		argonHome: home,
		settings: new ArgonSettingsStore(home),
	});
	const server = await startServer(registry, loadConfig({ ARGON_HOME: home, ARGON_PORT: "0", ARGON_TOKEN: "test" }));
	const sockets: WebSocket[] = [];
	async function connect(modern: boolean) {
		const socket = new WebSocket(server.url);
		sockets.push(socket);
		const frames: ServerFrame[] = [];
		socket.on("message", (data) => frames.push(JSON.parse(data.toString())));
		await new Promise<void>((resolve, reject) => {
			socket.once("open", resolve);
			socket.once("error", reject);
		});
		socket.send(
			JSON.stringify({
				kind: "hello",
				protocolVersion: PROTOCOL_VERSION,
				token: "test",
				clientName: "ask-test",
				...(modern ? { capabilities: ["interaction.ask"] } : {}),
			}),
		);
		await vi.waitFor(() => expect(frames.some((f) => f.kind === "welcome")).toBe(true));
		let id = 0;
		const request = async (method: string, params: unknown) => {
			const requestId = String(++id);
			socket.send(JSON.stringify({ kind: "request", id: requestId, method, params }));
			await vi.waitFor(() => expect(frames.some((f) => f.kind === "response" && f.id === requestId)).toBe(true));
			return frames.find(
				(f): f is Extract<ServerFrame, { kind: "response" }> => f.kind === "response" && f.id === requestId,
			)!;
		};
		const notices = () =>
			frames.flatMap((frame) =>
				frame.kind === "global_event" && frame.event.type === "system_notification" ? [frame.event] : [],
			);
		return { socket, frames, request, notices };
	}
	try {
		const managed = await registry.create(home);
		const session = (managed as unknown as { session: AgentSession }).session;
		expect(session.getAllTools().find((t) => t.name === "ask")?.sourceInfo).toMatchObject({
			source: "builtin",
			path: "builtin:ask",
		});
		expect(session.getActiveToolNames()).toContain("ask");
		for (const mode of ["codemode", "codemode_only", "classic"]) {
			await registry.saveAgentConfig({ mode });
			expect(session.getActiveToolNames()).toContain("ask");
		}
		const tool = session.extensionRunner.getToolDefinition("ask")!;
		const first = await connect(true);
		const observer = await connect(true); // No attach, even while another client reconnects and answers.
		await first.request("sessions.attach", { sessionId: managed.sessionId });
		const sinceSeq = managed.snapshot().seq;
		const pending = tool.execute(
			"call",
			{
				prompts: [
					{ title: "Choose a scope", choices: [{ label: "Project" }, { label: "Global" }] },
					{ title: "Notes" },
				],
			},
			undefined,
			undefined,
			{} as ExtensionToolContext,
		);
		await vi.waitFor(() =>
			expect(
				first.frames.some(
					(f) =>
						f.kind === "session_event" &&
						f.envelope.event.type === "interaction_requested" &&
						f.envelope.event.interaction.kind === "ask",
				),
			).toBe(true),
		);
		const interaction = managed.snapshot().state.pendingInteractions[0]!;
		await vi.waitFor(() => expect(observer.notices()).toHaveLength(1));
		expect(observer.notices()).toEqual(first.notices());
		expect(observer.notices()[0]?.notice).toEqual({
			kind: "input_requested",
			sessionId: managed.sessionId,
			sessionPath: managed.sessionPath,
			interactionId: interaction.id,
			inputKind: "ask",
		});
		expect(await observer.request("sessions.list", { includeEmptyId: managed.sessionId })).toMatchObject({
			ok: true,
			result: { sessions: expect.arrayContaining([expect.objectContaining({ sessionId: managed.sessionId })]) },
		});
		first.socket.terminate();
		const legacy = await connect(false);
		const replay = await legacy.request("sessions.attach", { sessionId: managed.sessionId, sinceSeq });
		expect(replay).toMatchObject({
			ok: true,
			result: {
				events: [{ event: { type: "interaction_requested", interaction: { id: interaction.id, kind: "editor" } } }],
			},
		});
		const modern = await connect(true);
		const snapshot = await modern.request("sessions.attach", { sessionId: managed.sessionId });
		expect(legacy.notices()).toEqual([]);
		expect(modern.notices()).toEqual([]);
		expect(snapshot).toMatchObject({
			ok: true,
			result: { snapshot: { state: { pendingInteractions: [{ id: interaction.id, kind: "ask" }] } } },
		});
		expect(
			await modern.request("interactions.respond", {
				sessionId: managed.sessionId,
				interactionId: interaction.id,
				response: { answers: [] },
			}),
		).toMatchObject({ ok: false, error: { code: "bad_request" } });
		expect(managed.snapshot().state.pendingInteractions).toHaveLength(1);
		const answers = {
			answers: [
				{ id: "q1", selections: ["c1"] },
				{ id: "q2", selections: [], text: "Keep it local" },
			],
		};
		expect(
			await legacy.request("interactions.respond", {
				sessionId: managed.sessionId,
				interactionId: interaction.id,
				response: { value: JSON.stringify(answers) },
			}),
		).toMatchObject({ ok: true, result: { accepted: true } });
		await expect(pending).resolves.toMatchObject({
			content: [{ text: "Choose a scope\nSelected options: Project\n\nNotes\nUser text: Keep it local" }],
		});
		expect(
			await modern.request("interactions.respond", {
				sessionId: managed.sessionId,
				interactionId: interaction.id,
				response: answers,
			}),
		).toMatchObject({ ok: true, result: { accepted: false } });
		expect(managed.snapshot().state.pendingInteractions).toEqual([]);
		await vi.waitFor(() => expect(observer.notices()).toHaveLength(2));
		expect(observer.notices()[1]?.notice).toMatchObject({ kind: "input_resolved", interactionId: interaction.id });
		expect(observer.frames.some((frame) => frame.kind === "session_event")).toBe(false);
	} finally {
		for (const socket of sockets) socket.terminate();
		await server.close();
		await registry.dispose();
		await rm(home, { recursive: true, force: true });
	}
});
