import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type Interaction, PROTOCOL_VERSION, type ServerFrame } from "@argon/shared";
import { type AgentSession, SessionManager } from "@earendil-works/pi-coding-agent";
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

it.each([false, true])("runs real SDK menus (WebSocket reconnect: %s)", async (overWebSocket) => {
	const home = await mkdtemp(join(tmpdir(), "argon-tui-"));
	const extensions = join(home, "agent", "extensions");
	await mkdir(extensions, { recursive: true });
	const source = await readFile(
		new URL("../../../node_modules/@earendil-works/pi-coding-agent/examples/extensions/tools.ts", import.meta.url),
		"utf8",
	);
	// The unmodified example: it refuses unless ctx.mode is "tui", which Argon now reports.
	expect(source).toContain('ctx.mode !== "tui"');
	await writeFile(join(extensions, "tools.ts"), source);
	await writeFile(
		join(extensions, "preset.ts"),
		`
import { getSelectListTheme } from "@earendil-works/pi-coding-agent";
import { Container, SelectList, Text } from "@earendil-works/pi-tui";
export default function(pi) {
 pi.registerCommand("choose-preset", { description: "fixture", handler: async (_, ctx) => {
  const value = await ctx.ui.custom((tui, theme, kb, done) => {
   const list = new SelectList([{label:"Fast",value:"fast"},{label:"Careful",value:"careful"}],5,getSelectListTheme());
   list.onSelect = item => done(item.value); list.onCancel = () => done(undefined);
   const root = new Container(); root.addChild(new Text(theme.fg("accent", "Choose preset"),0,0)); root.addChild(list);
   return {render: w => root.render(w), invalidate() {}, handleInput: d => list.handleInput(d)};
  });
  pi.appendEntry("selected-preset", {value});
 }});
}`,
	);
	const registry = await SessionRegistry.create({
		agentDir: join(home, "agent"),
		argonHome: home,
		settings: new ArgonSettingsStore(home),
	});
	let server: Awaited<ReturnType<typeof startServer>> | undefined;
	const sockets: WebSocket[] = [];
	async function connect() {
		const socket = new WebSocket(server!.url);
		sockets.push(socket);
		const frames: ServerFrame[] = [];
		socket.on("message", (data) => frames.push(JSON.parse(data.toString())));
		await new Promise<void>((resolve, reject) => {
			socket.once("open", resolve);
			socket.once("error", reject);
		});
		socket.send(
			JSON.stringify({ kind: "hello", protocolVersion: PROTOCOL_VERSION, token: "test", clientName: "tui-test" }),
		);
		await vi.waitFor(() => expect(frames.some((f) => f.kind === "welcome")).toBe(true));
		expect(frames.find((f) => f.kind === "welcome")).toMatchObject({
			capabilities: expect.arrayContaining(["interaction.tui"]),
		});
		let id = 0;
		const request = async (method: string, params: unknown) => {
			const requestId = String(++id);
			socket.send(JSON.stringify({ kind: "request", id: requestId, method, params }));
			await vi.waitFor(() => expect(frames.some((f) => f.kind === "response" && f.id === requestId)).toBe(true));
			return frames.find((f) => f.kind === "response" && f.id === requestId);
		};
		return { socket, request };
	}
	try {
		const createSession = vi.spyOn(SessionManager, "create").mockImplementation((cwd) => SessionManager.inMemory(cwd));
		const managed = await registry.create(home);
		createSession.mockRestore();
		const session = (managed as unknown as { session: AgentSession }).session;
		const current = () => managed.snapshot().state.pendingInteractions[0] as Extract<Interaction, { kind: "tui" }>;
		if (overWebSocket)
			server = await startServer(registry, loadConfig({ ARGON_HOME: home, ARGON_PORT: "0", ARGON_TOKEN: "test" }));
		const client = async () =>
			overWebSocket
				? connect()
				: {
						socket: { terminate() {} },
						request: async (method: string, params: unknown) => {
							const p = params as {
								interactionId: string;
								revision: number;
								action: import("@argon/shared").TuiAction;
								response: import("@argon/shared").InteractionResponse;
							};
							if (method === "sessions.attach") return { ok: true, result: { snapshot: managed.snapshot() } };
							if (method === "interactions.respond")
								return { ok: true, result: { accepted: managed.respond(p.interactionId, p.response) } };
							return { ok: true, result: managed.tuiAction(p.interactionId, p.revision, p.action) };
						},
					};
		const first = await client();
		await first.request("sessions.attach", { sessionId: managed.sessionId });
		const running = session.prompt("/tools");
		await vi.waitFor(() => expect(current()?.view.mode).toBe("settings"));
		const initial = current();
		if (initial.view.mode !== "settings") throw new Error("Expected settings");
		expect(initial.view.items.map((i) => i.id).sort()).toEqual(
			session
				.getAllTools()
				.map((t) => t.name)
				.sort(),
		);
		expect(initial.view.title).toBe("Tool Configuration");
		const item = initial.view.items.find((i) => i.value === "enabled")!;
		first.socket.terminate();
		const second = await client();
		expect(await second.request("sessions.attach", { sessionId: managed.sessionId })).toMatchObject({
			ok: true,
			result: { snapshot: { state: { pendingInteractions: [{ id: initial.id, kind: "tui" }] } } },
		});
		expect(
			await second.request("interactions.respond", {
				sessionId: managed.sessionId,
				interactionId: initial.id,
				response: { cancelled: true },
			}),
		).toMatchObject({ result: { accepted: false } });
		const act = (action: unknown) =>
			second.request("interactions.tuiAction", {
				sessionId: managed.sessionId,
				interactionId: current().id,
				revision: current().revision,
				action,
			});
		expect(await act({ type: "set", id: item.id, value: "disabled" })).toMatchObject({ result: { ok: true } });
		await vi.waitFor(() =>
			expect(current().view).toMatchObject({
				items: expect.arrayContaining([expect.objectContaining({ id: item.id, value: "disabled" })]),
			}),
		);
		expect(session.getActiveToolNames()).not.toContain(item.id);
		await act({ type: "back" });
		await running;
		expect(managed.snapshot().state.pendingInteractions).toEqual([]);
		const choosing = session.prompt("/choose-preset");
		await vi.waitFor(() => expect(current()?.view.mode).toBe("select"));
		await act({ type: "pick", index: 1 });
		await choosing;
		expect(session.sessionManager.getBranch()).toContainEqual(
			expect.objectContaining({ type: "custom", customType: "selected-preset", data: { value: "careful" } }),
		);
		expect(managed.snapshot().state.pendingInteractions).toEqual([]);
	} finally {
		for (const socket of sockets) socket.terminate();
		vi.restoreAllMocks();
		await server?.close();
		await registry.dispose();
		await rm(home, { recursive: true, force: true });
	}
});
