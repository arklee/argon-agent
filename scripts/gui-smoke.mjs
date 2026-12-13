// npm run smoke:gui — Chrome + Vite + real loopback backends. No model turns or user Argon home.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { appendFile, cp, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { chromium } from "playwright-core";
import { createServer } from "vite";
import scopedCounter from "../packages/backend/skills/argon-extension/references/argon-ui-counter/scoped.mjs";
import { setStderrLogging } from "../packages/backend/src/log.ts";
import { smokeConversation } from "./gui-conversation-smoke.mjs";
import { smokePrimitives } from "./gui-primitives-smoke.mjs";
import { smokeSubagents } from "./gui-subagents-smoke.mjs";

const fixtures = resolve("scripts/fixtures/gui-smoke");
const counter = resolve("packages/backend/skills/argon-extension/references/argon-ui-counter");
const root = resolve("packages/web");

async function serve(temp) {
	const entry = join(fixtures, "app.jsx").replaceAll("\\", "/");
	return createServer({
		root,
		configFile: join(root, "vite.config.ts"),
		cacheDir: join(temp, "vite"),
		server: { host: "127.0.0.1", port: 0, hmr: false },
		optimizeDeps: { entries: [entry] },
		plugins: [
			{
				name: "gui-smoke",
				configureServer(server) {
					server.middlewares.use("/gui-test", async (_, res, next) => {
						try {
							const html = `<!doctype html><div id="root"></div><script type="module" src="/@fs/${entry}"></script>`;
							res.setHeader("Content-Type", "text/html");
							res.end(await server.transformIndexHtml("/gui-test", html));
						} catch (error) {
							next(error);
						}
					});
				},
			},
		],
	});
}

async function backend(page, home, run) {
	// As in backend/bootstrap.ts, select pi paths before SDK import. Hosts run sequentially.
	Object.assign(process.env, {
		ARGON_HOME: home,
		PI_CONFIG_DIR_NAME: ".argon",
		PI_CODING_AGENT_DIR: join(home, "agent"),
		PI_CODING_AGENT_SESSION_DIR: join(home, "agent", "sessions"),
		MAGPIE_PI_STATE: join(home, "magpie"),
		PI_OFFLINE: "1",
	});
	const { loadConfig } = await import("../packages/backend/src/config.ts");
	const { SessionRegistry } = await import("../packages/backend/src/registry.ts");
	const { startServer } = await import("../packages/backend/src/server.ts");
	const { ArgonSettingsStore } = await import("../packages/backend/src/settings.ts");
	const token = randomUUID();
	const config = loadConfig({
		ARGON_HOME: home,
		ARGON_PORT: "0",
		ARGON_TOKEN: token,
		ARGON_ALLOWED_ORIGINS: new URL(page.url()).origin,
	});
	const { agentDir, argonHome } = config;
	const extensions = join(agentDir, "extensions");
	const scoped = join(extensions, "scoped");
	// Same absolute path on both hosts: a cwd-only workspace key must not pass this test.
	const cwd = join(home, "..", "workspace");
	await mkdir(cwd, { recursive: true });
	await cp(counter, join(extensions, "counter"), { recursive: true });
	await cp(fixtures, join(extensions, "smoke"), { recursive: true });
	// Run both shipped clients side by side, using the example backend in independent namespaces.
	await mkdir(scoped);
	const source = await readFile(join(counter, "index.ts"), "utf8");
	await writeFile(
		join(scoped, "index.ts"),
		source
			.replace("example.counter", "example.scoped")
			.replace("./ui.mjs", "./scoped.mjs")
			.replace(/.*path: fileURLToPath.*/, ""),
	);
	await cp(join(counter, "scoped.mjs"), join(scoped, "scoped.mjs"));
	const registry = await SessionRegistry.create({
		agentDir,
		argonHome,
		settings: new ArgonSettingsStore(home),
		backgroundModelCatalogRefresh: false,
	});
	let server;
	try {
		server = await startServer(registry, config);
		await page.evaluate((connection) => window.gui.app().connect(connection), { url: server.url, token });
		await page.waitForFunction(() => window.gui.app().connection?.status === "connected");
		const create = () =>
			page.evaluate(async (cwd) => {
				await window.gui.app().createSession(cwd);
				return window.gui.app().activeSessionId;
			}, cwd);
		await run(create, scoped, registry, cwd);
	} catch (error) {
		for (const frame of page.frames())
			console.error(
				await frame
					.locator("body")
					.textContent({ timeout: 1000 })
					.catch(() => ""),
			);
		throw error;
	} finally {
		await page.evaluate(() => window.gui.app().disconnect()).catch(() => {});
		await server?.close();
		await registry.dispose();
	}
}

// Hold one real read or search; ignore background stat checks. Release after the consumer changes state.
async function holdRead(page, trigger, method = "fs.readFile") {
	await page.evaluate((method) => {
		const client = window.gui.getClient();
		const request = client.request.bind(client);
		client.request = async (...args) => {
			if (args[0] !== method || args[1].ifChanged) return request(...args);
			client.request = request;
			const content = await request(...args);
			await new Promise((resolve) => {
				window.releaseRead = resolve;
			});
			return content;
		};
	}, method);
	await trigger();
	await page.waitForFunction(() => !!window.releaseRead);
	return () =>
		page.evaluate(() => {
			window.releaseRead();
			delete window.releaseRead;
		});
}

async function smoke(page, temp) {
	assert.equal(scopedCounter({ version: 1 }), undefined); // No GUI SDK on the old host.
	const requests = [];
	const warnings = [];
	const errors = [];
	page.on("pageerror", (error) => {
		console.error(error);
		errors.push(error.message);
	});
	page.on("console", (message) => {
		if (message.text().startsWith("[GUI]")) warnings.push(message.text());
	});
	page.on("websocket", (ws) =>
		ws.on("framesent", ({ payload }) => {
			const frame = JSON.parse(payload);
			if (frame.kind === "request") requests.push(frame);
		}),
	);
	const latest = (method) => requests.findLast((r) => r.method === method)?.params;
	const click = (target, name) => target.getByRole("button", { name, exact: true }).click();
	const scoped = (area) => page.locator(area).getByTestId("ext:example.scoped:counter");
	const global = scoped("#settings");
	const tab = scoped("#tabs");
	const probe = page.locator("#settings").getByTestId("ext:smoke.probe:todo");
	const activeHash = () =>
		page.evaluate(() => {
			const app = window.gui.app();
			return app.sessionStates[app.activeSessionId].extensionClients["example.scoped"]?.moduleHash;
		});
	const text = (locator, value) => locator.getByText(value, { exact: true }).waitFor();
	const panel = page.getByRole("tabpanel");
	const files = page.getByRole("tab", { name: "Files", exact: true });
	const editor = page.locator('.cm-content[contenteditable="true"]');
	await backend(page, join(temp, "one"), async (create, folder, registry, cwd) => {
		await click(global, "Increment");
		await text(global, "Latest event: 1");
		assert.deepEqual(latest("extensions.call"), { namespace: "example.scoped", method: "increment" });
		assert.equal(await probe.count(), 0);
		const a = await create();
		// Restore seeded custom entries through the same path as existing sessions.
		await page.evaluate(() => window.gui.getClient().request("extensions.reload", {}));
		await text(page, "Example switch");
		await text(page, "trusted");
		await text(page, "Smoketest");
		await probe.filter({ hasText: a }).waitFor();
		await page.evaluate(() => window.gui.language("zh-CN"));
		await probe.filter({ hasText: "清除" }).waitFor();
		await page.evaluate(() => window.gui.language("en"));
		await probe.filter({ hasText: "Dismiss" }).waitFor();
		const renders = await page.evaluate(() => window.renders);
		for (let i = 0; i < 3; i++) {
			await click(page, `+1 (${i})`);
			await text(page, `Counter is at ${i + 1}`);
		}
		await text(page, "Event: incremented to 3");
		// Inject deterministic deltas upstream of the real backend reducer, transport and SessionMirror.
		const managed = registry.get(a);
		managed.emit({ type: "run_started" });
		managed.emit({
			type: "item_added",
			item: { id: "smoke", kind: "assistant", blocks: [], streaming: true, timestamp: Date.now() },
		});
		for (let i = 1; i <= 5; i++) {
			managed.emit({ type: "assistant_delta", itemId: "smoke", contentIndex: 0, blockType: "text", delta: "x" });
			await page.waitForFunction((n) => {
				const app = window.gui.app();
				return app.sessionStates[app.activeSessionId].items.at(-1)?.blocks[0]?.text.length === n;
			}, i);
		}
		managed.emit({ type: "run_settled", aborted: false });
		assert.equal(await page.evaluate(() => window.renders), renders);
		assert.ok(
			warnings.some((w) => w.includes("activation failed ext:smoke.duplicate conflict")),
			warnings.join("\n"),
		);
		assert.ok(warnings.some((w) => w.includes("render failed ext:smoke.probe")));
		assert.equal(await page.getByTestId("ext:smoke.duplicate:duplicate").count(), 0);
		console.log("PASS v1 slots, scoped global, activation/render isolation, language and unrelated updates");

		await click(page, "Dismiss");
		await page.getByTestId("todo").getByRole("button").first().waitFor({ state: "hidden" });
		assert.deepEqual(latest("extensions.call"), {
			namespace: "builtin:todo",
			method: "clear",
			params: {},
			sessionId: a,
		});
		const goalBar = page.getByTestId("goal");
		await goalBar.getByRole("button", { name: "Reopen and resume goal" }).waitFor();
		await click(goalBar, "Edit goal");
		const goalDialog = page.getByRole("dialog", { name: "Edit goal" });
		await goalDialog.getByRole("textbox").fill("Edited without starting a run");
		await click(goalDialog, "Submit");
		await text(goalBar, "Goal paused");
		await text(goalBar, "Resume goal");
		await goalBar.getByText("Edited without starting a run", { exact: true }).click();
		await click(goalBar, "Set total token budget and resume");
		const budgetDialog = page.getByRole("dialog", { name: "Set total token budget and resume" });
		await budgetDialog.getByRole("textbox").waitFor();
		await budgetDialog.press("Escape");
		await budgetDialog.waitFor({ state: "hidden" });
		const expectedRevision = managed.snapshot().state.extensionStates["builtin:goal"].actionRevision;
		assert.equal(typeof expectedRevision, "string");
		await click(page, "Clear goal");
		await goalBar.getByRole("button").first().waitFor({ state: "hidden" });
		assert.deepEqual(latest("extensions.call"), {
			namespace: "builtin:goal",
			method: "clear",
			params: { expectedRevision },
			sessionId: a,
		});
		await click(page, "Add");
		await page.getByRole("menuitemcheckbox", { name: "Plan" }).click();
		await page.getByRole("button", { name: "Plan", pressed: true }).waitFor();
		assert.deepEqual(latest("sessions.setPlanMode"), { sessionId: a, active: true });
		console.log("PASS Todo dismiss, Goal clear, Plan Mode");

		await click(tab, "Increment");
		await text(tab, "Latest event: 1");
		assert.equal(latest("extensions.call").sessionId, a);
		const hash = await activeHash();
		assert.ok(hash);
		const activations = await page.evaluate(() => {
			window.oldPort = window.probe;
			return window.activations;
		});
		const b = await create();
		await probe.filter({ hasText: b }).waitFor();
		assert.equal(await activeHash(), hash);
		await text(tab, "0");
		assert.equal(await tab.getByText(/Latest event/).count(), 0);
		assert.equal(await page.evaluate(() => window.activations), activations);
		assert.equal(await page.evaluate(() => window.oldPort.call("stale").catch((e) => e.code)), "stale");
		// This intentional RPC error would otherwise dump a full server stack on every successful run.
		setStderrLogging(false);
		try {
			assert.equal(await page.evaluate(() => window.probe.call("missing").catch((e) => e.code)), "failed");
		} finally {
			setStderrLogging(true);
		}
		for (const count of [1, 2]) {
			await click(tab, "Increment");
			await text(tab, `Latest event: ${count}`);
			assert.equal(latest("extensions.call").sessionId, b);
		}
		await text(global, "0");
		await page.evaluate((sessionId) => window.gui.app().openSession({ sessionId, loaded: true }), a);
		await probe.filter({ hasText: a }).waitFor();
		await text(tab, "1");
		console.log("PASS scoped session isolation and stale/missing handler");

		// Drop just the transport, not the AgentClient or SessionMirror.
		await page.evaluate(() => {
			const client = window.gui.getClient();
			const stop = client.onConnectionChange(async (c) => {
				if (c.status !== "disconnected") return;
				stop();
				window.offline = await window.probe.call("offline").then(
					() => "sent",
					(e) => e.code,
				);
			});
			client.socket.close();
		});
		await page.waitForFunction(() => window.offline);
		assert.equal(await page.evaluate(() => window.offline), "offline");
		await page.waitForFunction(
			(id) => window.gui.app().connection.status === "connected" && !window.gui.app().syncingSessions[id],
			a,
		);
		await click(tab, "Increment");
		await text(tab, "Latest event: 2");
		assert.equal(latest("extensions.call").sessionId, a);
		assert.deepEqual(
			requests
				.filter((r) => r.method === "extensions.call" && r.params.namespace === "smoke.probe")
				.map((r) => r.params.method),
			["missing"],
		);
		// Install a separate pi extension and reload with the built-in disabled.
		const replacement = join(folder, "..", "replacement-goal");
		await mkdir(replacement);
		await cp(join(fixtures, "goal.ts"), join(replacement, "index.ts"));
		await cp(join(fixtures, "goal.mjs"), join(replacement, "goal.mjs"));
		await page.evaluate(() =>
			window.gui.getClient().request("extensions.setEnabled", { id: "builtin:goal", enabled: false }),
		);
		const externalGoal = page.getByTestId("ext:smoke.goal:goal");
		await text(externalGoal, "External goal");
		const goalSession = await page.evaluate(() => window.gui.app().activeSessionId);
		assert.ok(!registry.require(goalSession).snapshot().state.loadedExtensions.includes("builtin:goal"));
		assert.equal(await page.getByTestId("goal").count(), 0);
		await click(externalGoal, "Edit");
		const dialog = page.getByRole("dialog", { name: "Edit goal" });
		await dialog.getByRole("textbox").fill("Revised goal");
		await click(dialog, "Submit");
		await text(externalGoal, "Revised goal");
		await click(externalGoal, "Resume");
		await text(externalGoal, "active");
		await click(externalGoal, "Pause");
		await text(externalGoal, "paused");
		await click(externalGoal, "Complete");
		await text(externalGoal, "complete");
		await click(externalGoal, "Clear");
		await externalGoal.getByText("Revised goal").waitFor({ state: "hidden" });
		assert.deepEqual(
			requests
				.filter((r) => r.method === "extensions.call" && r.params.namespace === "smoke.goal")
				.map(({ params }) => [params.sessionId, params.method]),
			["edit", "resume", "pause", "complete", "clear"].map((method) => [goalSession, method]),
		);
		console.log("PASS standalone Goal replacement, scoped dialog and all five actions without built-in Goal");

		// Existing hosts keep their snapshots. Newly created sessions see another hash, then no declaration.
		await appendFile(join(folder, "scoped.mjs"), "\n// another revision\n");
		await probe.filter({ hasText: await create() }).waitFor();
		const otherHash = await activeHash();
		assert.ok(otherHash && otherHash !== hash);
		assert.equal(await tab.count(), 0);
		await rm(folder, { recursive: true });
		await probe.filter({ hasText: await create() }).waitFor();
		assert.equal(await activeHash(), undefined);
		assert.equal(await tab.count(), 0);
		await text(global, "0");
		console.log("PASS reconnect, conflicting and missing declarations");
		await click(page, "Sandbox");
		await global.waitFor({ state: "hidden" });
		assert.equal(await probe.count(), 0);
		assert.deepEqual(
			requests.filter((r) => r.method === "sessions.prompt").map((r) => r.params.text),
			[],
		);
		await writeFile(join(cwd, "sample.txt"), "A sentence");
		await click(page, "Open chat");
		await files.click();
		await page.getByRole("treeitem", { name: /sample.txt/ }).click();
		await click(panel, "Open in main area");
		await text(editor, "A sentence");
		await editor.press("ArrowRight");
		await page.keyboard.insertText(" private");
		await text(editor, "A private sentence");
		await page.getByRole("tab", { name: "Insights" }).click();
	});
	requests.length = 0;
	await backend(page, join(temp, "two"), async (create, _folder, registry, cwd) => {
		await page.frameLocator("#settings iframe").getByText("This page is drawn by the example extension.").waitFor();
		const id = await create();
		const frame = page.frameLocator("#tabs iframe");
		await text(frame, "0");
		assert.equal(await page.locator("#tabs iframe").getAttribute("sandbox"), "allow-scripts");
		// The auto-height settings frame above can move this button during a pointer click.
		await frame.getByRole("button", { name: "Increment" }).press("Enter");
		await text(frame, "Event: incremented to 1");
		assert.equal(latest("extensions.call").sessionId, id);
		assert.equal(await page.getByRole("button", { name: /^\+1/ }).count(), 0);
		assert.equal(
			requests.some((r) => r.method === "extensions.clientModule" && r.params.kind === "module"),
			false,
		);
		await click(page, "Trust");
		await text(page, "Counter is at 1");
		await text(tab, "0");
		assert.equal(await page.locator("iframe").count(), 0);
		console.log("PASS environment switch, untrusted iframe tab/settings, trust restored");
		const seeded = await registry.create(cwd, {
			setup: async (manager) => {
				manager.appendMessage({ role: "user", content: "Inspect this turn", timestamp: Date.now() });
			},
		});
		const select = (sessionId) =>
			page.evaluate((sessionId) => window.gui.app().openSession({ sessionId, loaded: true }), sessionId);
		await select(seeded.sessionId);
		await click(page, "Open chat");
		seeded.emit({
			type: "diagnostics_changed",
			diagnostics: [{ id: "smoke", level: "warning", source: "extension", message: "Session warning" }],
		});
		const diagnostic = page.getByTitle("1 problem", { exact: true });
		await diagnostic.click();
		await text(page, "Session warning");
		await click(page.getByRole("dialog"), "Clear");
		await diagnostic.waitFor({ state: "detached" });
		assert.deepEqual(latest("sessions.clearDiagnostics"), { sessionId: seeded.sessionId });
		// A real, initially disabled stdio server in this backend's temporary home.
		await registry.mcpConfig.importServers({
			scope: "global",
			servers: {
				"gui-smoke": {
					enabled: false,
					command: process.execPath,
					args: [resolve("scripts/fixtures/desktop-mcp.mjs")],
					env: { ARGON_SMOKE_MCP_PID: join(temp, "mcp.pid") },
				},
			},
		});
		const mcpOff = page.getByTitle("MCP: 0 of 1 on");
		const mcpOn = page.getByTitle("MCP: 1 of 1 on");
		await mcpOff.waitFor();
		await page.locator("#argon-composer").focus();
		await page.keyboard.insertText("/mcp");
		await page.getByTitle("Send", { exact: true }).click();
		const mcpDialog = page.getByRole("dialog", { name: "MCP servers" });
		await text(mcpDialog, "gui-smoke");
		assert.equal(latest("sessions.prompt"), undefined);
		await click(mcpDialog, "Enable");
		await text(mcpDialog, "Connected");
		const mcpTarget = { sessionId: seeded.sessionId, server: "gui-smoke" };
		assert.deepEqual(latest("sessions.mcpAction"), { ...mcpTarget, action: "enable" });
		await select(id);
		await mcpDialog.waitFor({ state: "detached" });
		await mcpOff.waitFor();
		assert.equal(registry.mcpConfig.get().global.servers[0].enabled, false);
		await select(seeded.sessionId);
		await mcpOn.click();
		await page.getByRole("menuitemcheckbox", { name: "gui-smoke" }).click();
		await page.keyboard.press("Escape");
		await page.getByRole("menu").waitFor({ state: "detached" });
		await mcpOff.waitFor();
		await page.waitForFunction(() => document.activeElement?.title === "MCP: 0 of 1 on");
		assert.deepEqual(latest("sessions.mcpAction"), { ...mcpTarget, action: "disable" });

		const disconnect = () =>
			page.evaluate(async () => {
				const client = window.gui.getClient();
				await new Promise((done) => {
					const stop = client.onConnectionChange((state) => {
						if (state.status !== "disconnected") return;
						stop();
						done();
					});
					client.socket.close();
				});
				clearTimeout(client.reconnectTimer);
			});
		await mcpOff.click();
		await page.getByRole("menuitem", { name: "Manage MCP servers…" }).click();
		await click(page, "Edit JSON");
		const json = page.getByRole("textbox", { name: /mcp.json/ });
		await json.waitFor();
		const dirty = `${await json.inputValue()}  `;
		await json.fill(dirty);
		const save = page.getByRole("button", { name: "Save", exact: true });
		await save.and(page.locator(":enabled")).waitFor();
		await disconnect();
		await save.and(page.locator(":disabled")).waitFor();
		await json.press("ControlOrMeta+s");
		assert.equal(await page.evaluate(() => window.gui.getClient().queuedWhileConnecting.length), 0);
		await page.evaluate(() => window.gui.app().reconnectNow());
		await save.and(page.locator(":enabled")).waitFor();
		assert.equal(await json.inputValue(), dirty);
		assert.equal(latest("mcp.config.setText"), undefined);
		await click(page, "Cancel");
		await json.waitFor({ state: "detached" });
		await page.keyboard.press("Escape");
		await page.getByRole("dialog").waitFor({ state: "detached" });
		console.log("PASS preserved MCP JSON draft through disconnect without queuing writes");
		console.log("PASS session-bound MCP header, /mcp dialog, server toggles, settings defaults and diagnostics");
		const expand = page.locator("[data-expand-main]");
		const dock = page.getByRole("button", { name: "Dock to panel" });
		const filter = page.getByRole("textbox", { name: "Filter turns, tools, or labels" });
		let lastTurnId;
		const long = await registry.create(cwd, {
			setup: async (manager) => {
				for (let i = 0; i < 80; i++) {
					lastTurnId = manager.appendMessage({ role: "user", content: `Turn ${i}`, timestamp: Date.now() });
				}
			},
		});
		await select(long.sessionId);
		const first = panel.locator("[data-inspector-selection]").filter({ hasText: "Turn 0" });
		const chat = page.getByRole("region", { name: "Transcript" });
		await text(chat, "Turn 79");
		// Leave partway through a row, then receive output while looking at another session.
		// Let virtua finish correcting the initial scroll-to-end as it measures uncached rows.
		await chat.evaluate(() => new Promise((resolve) => setTimeout(resolve, 250)));
		await chat.hover();
		await page.mouse.wheel(0, -1753);
		await page.getByRole("button", { name: "Scroll to bottom" }).waitFor();
		const reading = await chat.evaluate((el) => {
			if (el.scrollTop <= 0 || el.scrollHeight - el.scrollTop - el.clientHeight < 1000) throw Error("Not in history");
			const top = el.getBoundingClientRect().top;
			const row = [...el.querySelectorAll("[data-row-key]")].find((r) => r.getBoundingClientRect().bottom > top);
			return { key: row.dataset.rowKey, offset: top - row.getBoundingClientRect().top };
		});
		await select(seeded.sessionId);
		await text(chat, "Inspect this turn");
		long.emit({
			type: "item_added",
			item: { kind: "user", id: "extra-turn", text: "Background update", timestamp: Date.now(), imageCount: 0 },
		});
		await select(long.sessionId);
		await page.waitForFunction(({ key, offset }) => {
			const el = document.querySelector(".argon-chat");
			const row = el?.querySelector(`[data-row-key="${CSS.escape(key)}"]`);
			return row && Math.abs(el.getBoundingClientRect().top - row.getBoundingClientRect().top - offset) < 2;
		}, reading);
		await page.getByRole("button", { name: "Scroll to bottom" }).waitFor();
		await chat.press("End");
		await text(chat, "Background update");
		await select(seeded.sessionId);
		await text(chat, "Inspect this turn");
		await select(long.sessionId);
		await text(chat, "Background update");
		await page.waitForFunction(() => {
			const el = document.querySelector(".argon-chat");
			return el && el.scrollHeight - el.scrollTop - el.clientHeight < 2;
		});
		console.log("PASS per-session reading position, background update and resuming bottom follow");
		await click(first, "Jump to chat");
		await text(chat, "Turn 0");
		await page.waitForFunction(() => document.querySelector(".argon-chat")?.scrollTop === 0);
		await first.getByText("Turn 0", { exact: true }).click();
		const splitter = panel.getByRole("separator", { name: "Resize detail pane" });
		await splitter.waitFor();
		// Refresh from a real session event while reading far away from the selected turn.
		await first.hover();
		await page.mouse.wheel(0, 5000);
		await text(panel, "Turn 79");
		long.setEntryLabel(lastTurnId, "Refreshed");
		long.emit({ type: "diagnostics_changed", diagnostics: [] });
		await text(panel, "Refreshed");
		await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));
		assert.equal(await first.count(), 0);
		await page.setViewportSize({ width: 1280, height: 540 });
		await click(panel, "Breakdown");
		await first.waitFor(); // Shrinking the viewport brings the selected turn back into view.
		const drawer = panel.getByRole("region", { name: "Insights" });
		await drawer.waitFor();
		assert.ok(await drawer.evaluate((el) => el.getBoundingClientRect().bottom <= innerHeight + 1));
		await splitter.hover();
		await page.mouse.down();
		await page.waitForFunction(() => document.body.style.cursor === "row-resize");
		// Unmount the splitter before releasing pointer capture.
		await drawer.getByRole("button", { name: "Close details" }).evaluate((el) => el.click());
		await splitter.waitFor({ state: "detached" });
		assert.ok(await page.evaluate(() => !document.body.style.cursor && !document.body.style.userSelect));
		await page.mouse.up();
		await page.setViewportSize({ width: 1280, height: 800 });
		await select(seeded.sessionId);
		const row = panel.getByRole("button", { name: /Inspect this turn/ });
		await filter.fill("Inspect");
		await row.click();
		const detail = panel.getByRole("region", { name: "Insights" });
		await click(detail, "More options");
		await page.getByRole("menuitem", { name: "Add label" }).click();
		const label = panel.getByPlaceholder("Bookmark label…");
		await label.fill("Draft label");
		const selection = panel.getByRole("button", { name: "Jump to chat", exact: true });
		await expand.click();
		await dock.waitFor();
		await selection.waitFor();
		assert.equal(await filter.inputValue(), "Inspect");
		await select(id);
		await expand.waitFor();
		assert.equal(await label.count(), 0);
		assert.equal(await filter.inputValue(), "");
		await select(seeded.sessionId);
		await dock.waitFor();
		await selection.waitFor();
		assert.equal(await label.inputValue(), "Draft label");
		assert.equal(await filter.inputValue(), "Inspect");
		await page.keyboard.press("Escape");
		await expand.waitFor();
		await page.waitForFunction(() => document.activeElement?.hasAttribute("data-expand-main"));
		assert.equal(await label.inputValue(), "Draft label");
		await label.press("Escape");
		await expand.click();
		await page.getByRole("button", { name: /^Hide side panel/ }).click();
		await click(page, "Back");
		await page.getByRole("button", { name: /^Show side panel/ }).click();
		await expand.click();
		await page.getByRole("button", { name: "Jump to chat" }).first().click();
		await page.locator("#argon-composer").waitFor();
		await files.click();
		await page.getByRole("treeitem", { name: /sample.txt/ }).click();
		await click(panel, "Open in main area");
		await text(editor, "A sentence");
		await editor.press("ArrowRight");
		await page.keyboard.insertText("n edit");
		await text(editor, "An edit sentence");
		await editor.press("Escape");
		await select(id);
		await page.getByRole("button", { name: "Back to chat" }).waitFor();
		await text(editor, "An edit sentence");
		await select(seeded.sessionId);
		await text(editor, "An edit sentence");
		await page.getByRole("tab", { name: "Insights" }).click();
		await expand.click();
		await dock.waitFor();
		await writeFile(join(cwd, "sample.txt"), "Changed on disk");
		await click(page, "Back");
		await text(page, "This file changed on disk");
		await text(editor, "An edit sentence");
		await files.click();
		const releaseInterrupted = await holdRead(page, () => click(page, "Reload"));
		await click(panel, "New file");
		const name = page.getByPlaceholder("Enter name...");
		await name.fill("offline.txt");
		// Pause the real client's retry timer while exercising both click and keyboard paths.
		await disconnect();
		const disabled = (name) => page.getByRole("button", { name, exact: true }).and(page.locator(":disabled")).waitFor();
		await disabled("Create");
		await name.press("Enter");
		await click(page.getByRole("dialog"), "Cancel");
		for (const name of ["Save", "Reload", "Overwrite", "Revert unsaved changes", "New file"]) await disabled(name);
		await editor.press("ControlOrMeta+s");
		await text(page, "Disconnected. Your edits are still here. Save again after reconnecting.");
		assert.equal(await page.evaluate(() => window.gui.getClient().queuedWhileConnecting.length), 0);
		await writeFile(join(cwd, "sample.txt"), "Disk changed again while offline");
		await page.evaluate(() => window.gui.app().reconnectNow());
		await page.waitForFunction(() => window.gui.app().connection.status === "connected");
		// The new connection must read the new disk version even before the interrupted read completes.
		await click(page, "Compare");
		await page
			.locator(".cm-mergeView")
			.filter({ hasText: "Disk changed again while offline" })
			.waitFor({ timeout: 3500 });
		await click(page, "Hide comparison");
		await releaseInterrupted();
		await text(editor, "An edit sentence");
		await text(page, "This file changed on disk");
		assert.equal(
			requests.some((r) => r.method === "fs.createFile" || r.method === "fs.writeFile"),
			false,
		);
		await click(panel, "New file");
		await name.fill("offline.txt");
		await click(page.getByRole("dialog"), "Create");
		await click(page, "Close offline.txt");
		assert.equal(requests.filter((r) => r.method === "fs.createFile").length, 1);
		await text(editor, "An edit sentence");
		const releaseReload = await holdRead(page, () => click(page, "Reload"));
		await editor.press("e");
		await page.keyboard.press("d");
		await releaseReload();
		await text(editor, "An edited sentence");
		await text(page, "This file changed on disk");
		console.log("PASS offline file actions, reconnect and edits made during conflict reload");
		await click(page, "Comment on selected lines");
		const comment = page.getByPlaceholder("Comment for the agent…");
		await comment.fill("Unsent review");
		await click(page, "Move back to side panel");
		await text(panel, "This file changed on disk");
		await text(panel, "An edited sentence");
		await page.waitForFunction(() => document.activeElement?.hasAttribute("data-expand-main"));
		assert.equal(await comment.inputValue(), "Unsent review");
		await comment.press("Escape");
		console.log("PASS editor environment isolation, shared selection, caret, unsaved edits, comments and conflict");
		await page.setViewportSize({ width: 600, height: 800 });
		await click(panel, "Open in main area");
		await click(page, "Back to chat");
		await page.locator("#argon-composer").waitFor();
		await page.getByRole("button", { name: /^Show side panel/ }).click();
		await click(panel, "Open in main area");
		await click(page, "Move back to side panel");
		await click(panel, "Close sample.txt");
		await text(page, "Save changes to sample.txt?");
		await click(page, "Don’t save");

		// Hold one real response until after closing and reopening the very same path.
		const sample = page.getByRole("treeitem", { name: /sample.txt/ });
		const releaseStale = await holdRead(page, () => sample.click());
		await click(panel, "Close sample.txt");
		await writeFile(join(cwd, "sample.txt"), "A disk copy");
		await sample.click();
		await text(panel, "A disk copy");
		const reopened = panel.locator('.cm-content[contenteditable="true"]');
		await reopened.press("ArrowRight");
		await releaseStale();
		await page.keyboard.insertText(" new");
		await text(panel, "A new disk copy");
		const revert = panel.getByRole("button", { name: "Revert unsaved changes" });
		await revert.waitFor();
		await reopened.press("ControlOrMeta+s");
		await revert.waitFor({ state: "hidden" });
		assert.equal(await readFile(join(cwd, "sample.txt"), "utf8"), "A new disk copy");
		await page.keyboard.insertText("local");
		await revert.waitFor();
		await writeFile(join(cwd, "sample.txt"), "Fresh from disk");
		await click(panel, "Refresh");
		await text(panel, "This file changed on disk");
		await click(panel, "Reload");
		await text(panel, "Fresh from disk");
		await revert.waitFor({ state: "hidden" });
		console.log("PASS closing while loading, stale reads and editor save shortcut");
		await page.getByRole("tab", { name: "Insights" }).click();
		await expand.click();
		await dock.click();
		await expand.waitFor();
		console.log("PASS Insights navigation, session restoration, chat location and narrow layout");

		await page.setViewportSize({ width: 1280, height: 800 });
		await files.click();
		const wrap = panel.getByRole("button", { name: "Toggle word wrap" });
		assert.equal(await wrap.getAttribute("aria-pressed"), "false");
		await wrap.click();
		assert.equal(await page.evaluate(() => localStorage.getItem("argon.files.wordWrap")), "true");
		const tree = panel.getByRole("tab", { name: "File tree" });
		await tree.click();
		execFileSync("git", ["init", "--quiet", cwd]);
		await sample.click({ button: "right" });
		await page.getByRole("menuitem", { name: "View Git history" }).click();
		await text(panel, "File history: sample.txt");
		await text(panel, "No commit history for this file");
		await files.click();
		await page.getByRole("tab", { name: "Git", exact: true }).click();
		await text(panel, "File history: sample.txt");
		await click(panel, "Back");
		await panel.getByText("sample.txt", { exact: true }).click();
		await panel.getByText("Fresh from disk", { exact: false }).first().waitFor();

		// The GUI currently has read-only Git. Prepare a real linked checkout outside the GUI.
		const projects = join(temp, "projects");
		const linked = join(projects, "linked");
		execFileSync("git", [
			"-C",
			cwd,
			"-c",
			"user.name=Argon Smoke",
			"-c",
			"user.email=smoke@example.invalid",
			"commit",
			"--quiet",
			"--allow-empty",
			"--no-gpg-sign",
			"-m",
			"Shared history",
		]);
		execFileSync("git", ["-C", cwd, "worktree", "add", "--quiet", "-b", "smoke-linked", linked]);
		execFileSync("git", ["init", "--quiet", join(projects, "other")]);
		await writeFile(join(linked, "sample.txt"), "Only in linked checkout");
		await page.evaluate((path) => window.gui.app().createSession(path), projects);
		await click(panel, "Scan subdirectories");
		await text(panel, "2 repositories");
		await panel.getByText("Worktree of workspace").first().waitFor();
		await panel.getByText("sample.txt", { exact: true }).click();
		const linkedDiff = panel.getByText("Only in linked checkout", { exact: false }).first();
		await linkedDiff.waitFor();
		const linkedRoot = await realpath(linked);
		assert.equal(latest("git.diff").repoRoot, linkedRoot);
		const openFile = panel.getByRole("button", { name: "Open current file: sample.txt" });
		await openFile.waitFor();
		await page.evaluate(async () => {
			const { removeSlot, publishSlots, useSlots } = await import("/src/slots/registry.ts");
			const slot = "sidePanel.tab";
			const entry = useSlots.getState().entries[slot].find((e) => e.id === "files");
			window.restoreFiles = () => publishSlots([{ slot, entry }]);
			removeSlot({ slot, entry });
		});
		await openFile.waitFor({ state: "detached" });
		await linkedDiff.waitFor();
		await click(panel, "Back to list");
		await panel.getByText("sample.txt", { exact: true }).click();
		await linkedDiff.waitFor();
		assert.equal(await openFile.count(), 0);
		await page.evaluate(() => {
			window.restoreFiles();
			delete window.restoreFiles;
		});
		await openFile.click();
		await text(reopened, "Only in linked checkout");
		await page.evaluate((path) => window.gui.app().createSession(path), linked);
		await page.getByRole("tab", { name: "Git", exact: true }).click();
		await text(panel, "Worktree of workspace");
		await text(panel, "Shared history");
		const releaseStatus = await holdRead(page, () => click(panel, "Rescan repositories"), "git.status");
		await select(seeded.sessionId);
		await text(panel, "Shared history");
		assert.equal(await panel.getByText("Worktree of workspace").count(), 0);
		const linkedLogs = () => requests.filter((r) => r.method === "git.log" && r.params.repoRoot === linkedRoot).length;
		const beforeRelease = linkedLogs();
		await releaseStatus();
		await page.evaluate((path) => window.gui.getClient().request("fs.listDir", { path }), cwd);
		assert.equal(linkedLogs(), beforeRelease);
		const reads = new Set([
			"git.repositories",
			"git.status",
			"git.log",
			"git.diff",
			"git.commitFiles",
			"git.commitDiff",
		]);
		assert.deepEqual(
			requests.filter((r) => r.method.startsWith("git.") && !reads.has(r.method)),
			[],
		);
		console.log("PASS read-only Git, multiple repositories, linked checkout, Files removal and stale status");
		await files.click();
		await sample.waitFor();
		const gitReads = () => requests.filter((r) => r.method.startsWith("git.")).length;
		const beforeVisibility = gitReads();
		await page.evaluate(async (cwd) => {
			document.dispatchEvent(new Event("visibilitychange"));
			// A round trip puts any refresh requested by the visibility listener before this response.
			await window.gui.getClient().request("fs.listDir", { path: cwd });
		}, cwd);
		assert.equal(gitReads(), beforeVisibility);
		console.log("PASS word wrap migration, file-tree Git history, restored history, diff and paused background reads");

		if (
			process.platform !== "win32" &&
			(await page.evaluate(() => window.gui.getClient().hasCapability("terminal.startDir")))
		) {
			await sample.click({ button: "right" });
			await page.getByRole("menuitem", { name: "Open in terminal" }).click();
			const screen = panel.locator(".xterm-rows:visible");
			await screen.filter({ hasText: "argon-pty-ready" }).waitFor();
			assert.deepEqual(latest("terminal.create"), { cwd, startDir: cwd, cols: 80, rows: 24 });
			const firstTerminal = latest("terminal.attach").terminalId;
			await click(panel, "New terminal");
			const terminals = panel.getByRole("tab");
			await terminals.nth(1).and(page.locator('[aria-selected="true"]')).waitFor();
			await screen.filter({ hasText: "argon-pty-ready" }).waitFor();
			await page.evaluate(
				(terminalId) => window.gui.getClient().request("terminal.write", { terminalId, data: "other-tab\r" }),
				firstTerminal,
			);
			await terminals.first().click();
			await screen.filter({ hasText: "other-tab" }).waitFor();
			assert.ok(latest("terminal.attach").sinceSeq > 0);
			const beforeInsert = requests.filter((r) => r.method === "sessions.prompt").length;
			await panel.locator(".xterm-screen:visible").click({ button: "right" });
			await page.getByRole("menuitem", { name: "Select all", exact: true }).click();
			await click(panel, "Send to chat");
			const composer = page.locator("#argon-composer");
			await composer.filter({ hasText: "other-tab" }).waitFor();
			await page.waitForFunction(() => document.activeElement?.id === "argon-composer");
			assert.equal(requests.filter((r) => r.method === "sessions.prompt").length, beforeInsert);
			await composer.press("ControlOrMeta+a");
			await composer.press("Backspace");
			const viewed = await screen.elementHandle();
			await select(id);
			await select(seeded.sessionId);
			assert.ok(await viewed.evaluate((element) => element.isConnected));
			await viewed.dispose();
			await files.click();
			await page.evaluate(
				(terminalId) => window.gui.getClient().request("terminal.write", { terminalId, data: "while-hidden\r" }),
				firstTerminal,
			);
			await page.getByRole("tab", { name: "Terminal", exact: true }).click();
			await screen.filter({ hasText: "while-hidden" }).waitFor();
			// Hovering the intentional conflict toast on reconnect pauses its dismiss timer.
			await page.mouse.move(10, 600);
			await page.evaluate(
				() =>
					new Promise((done) => {
						const client = window.gui.getClient();
						const stop = client.onConnectionChange((state) => {
							if (state.status !== "disconnected") return;
							stop();
							done();
						});
						client.socket.close();
					}),
			);
			await page.waitForFunction(() => window.gui.app().connection.status === "connected");
			await screen.filter({ hasText: "while-hidden" }).waitFor();
			assert.equal(latest("terminal.attach").terminalId, firstTerminal);
			assert.equal(requests.filter((r) => r.method === "terminal.create").length, 2);
			assert.equal(
				requests.some((r) => r.method === "terminal.close"),
				false,
			);
			await files.click();
			console.log("PASS real PTY start directory, selection, hidden output, detach and reconnect replay");
		} else console.log("SKIP controlled POSIX PTY unavailable");
		await writeFile(join(cwd, "navigate.md"), "First line\nQuick target\nLink target\nLast line");
		await smokePrimitives(page, panel);
		seeded.emit({
			type: "item_added",
			item: {
				id: "file-link",
				kind: "assistant",
				streaming: false,
				timestamp: Date.now(),
				blocks: [{ type: "text", text: "[Follow file](navigate.md#L3-L4)" }],
			},
		});
		const link = page.getByRole("button", { name: "Follow file" });
		await link.click();
		const highlighted = panel.locator(".cm-argon-target");
		await highlighted.filter({ hasText: "Link target" }).waitFor();
		assert.deepEqual(await highlighted.allTextContents(), ["Link target", "Last line"]);
		await click(panel, "Preview");
		await reopened.waitFor({ state: "detached" });
		await link.click();
		await highlighted.filter({ hasText: "Link target" }).waitFor();
		const go = page.getByRole("button", { name: /^Go to file/ });
		const picker = page.getByRole("dialog", { name: "Go to file" });
		const query = picker.getByRole("combobox");
		await go.click();
		await picker.getByRole("option").filter({ hasText: "navigate.md" }).waitFor();
		const releaseSearch = await holdRead(page, () => query.fill("navigate.md:2"), "fs.findFiles");
		await select(id);
		await picker.waitFor({ state: "detached" });
		await select(seeded.sessionId);
		await page.keyboard.press("ControlOrMeta+p");
		await query.waitFor();
		await releaseSearch();
		assert.equal(await query.inputValue(), "");
		await query.fill("sample.txt");
		await picker.getByRole("option").filter({ hasText: "sample.txt" }).waitFor();
		await page.keyboard.press("ControlOrMeta+p");
		assert.equal(await query.inputValue(), "sample.txt");
		await query.fill("navigate.md:2:1");
		assert.equal(await picker.getByRole("option").filter({ hasText: "sample.txt" }).count(), 0);
		await picker.getByRole("option").filter({ hasText: "navigate.md" }).waitFor();
		await query.press("Enter");
		await highlighted.filter({ hasText: "Quick target" }).waitFor();
		assert.equal(latest("fs.findFiles").root, cwd);
		console.log("PASS Markdown links and Quick Open line targets, recents and stale search after session switch");
		await writeFile(join(cwd, "review.md"), `${"above\n".repeat(100)}# Title\n${"below\n".repeat(100)}`);
		await page.evaluate(async () => {
			const { getFileNavigation } = await import("/src/gui/adapters/file-navigation.ts");
			getFileNavigation().open({ target: "review.md:101", diffs: [{ path: "review.md", diff: "-1 old\n+1 new" }] });
		});
		await highlighted.filter({ hasText: "# Title" }).waitFor();
		await reopened.waitFor();
		await click(panel, "Comment on selected lines");
		await comment.fill("Review this title");
		await click(panel, "Comment");
		await text(panel, "Review this title");
		await reopened.press("ControlOrMeta+End");
		await panel.locator(".cm-scroller").evaluate((el) => el.scrollTo(0, el.scrollHeight));
		await page.waitForFunction(() => document.querySelector('[role="tabpanel"] .cm-scroller')?.scrollTop > 3000);
		await click(panel, "Preview");
		await panel.getByRole("button", { name: /^Changes/ }).click();
		await panel.getByRole("tab", { name: "sample.txt" }).click();
		await text(panel, "Fresh from disk");
		await click(page, "1 comment");
		const releaseComment = await holdRead(page, () => page.getByRole("button", { name: /Review this title/ }).click());
		await page.evaluate(async () => {
			for (let i = 0; i < 24; ++i) await new Promise(requestAnimationFrame);
		});
		await page.locator("#argon-composer").focus();
		await releaseComment();
		await text(panel, "Review this title");
		await reopened.waitFor();
		await page.waitForFunction(() => {
			const top = document.querySelector('[role="tabpanel"] .cm-scroller')?.scrollTop;
			return top > 1000 && top < 2600;
		});
		assert.equal(await page.evaluate(() => document.activeElement?.id), "argon-composer");
		console.log("PASS comment jump from a different tab restores Markdown source after a slow read");
		const beforeReview = requests.filter((r) => r.method === "sessions.prompt").length;
		await click(panel, "Open in main area");
		await page.locator("#argon-composer").waitFor({ state: "detached" });
		await page.getByTitle("Put all comments in the message box").first().click();
		const inserted = page.locator("#argon-composer");
		await inserted.filter({ hasText: "Review this title" }).waitFor();
		await page.waitForFunction(() => document.activeElement?.id === "argon-composer");
		assert.equal((await inserted.textContent()).split("Review this title").length, 2);
		assert.equal(requests.filter((r) => r.method === "sessions.prompt").length, beforeReview);
		await page.getByTitle("Put all comments in the message box").waitFor({ state: "detached" });
		await inserted.press("ControlOrMeta+a");
		await inserted.press("Backspace");
		console.log("PASS Review inserts once after returning to the original composer without submitting");
		await smokeSubagents({ page, panel, requests, registry, cwd, select, disconnect, other: seeded.sessionId });
		await smokeConversation({ page, panel, requests, seeded, select, other: id });
		await go.click();
		await query.waitFor();
		await page.evaluate(() => window.gui.disablePlugins());
		await page.getByText("Probe notice: ready", { exact: true }).waitFor({ state: "detached" });
		await page.getByText("Probe result: success", { exact: true }).waitFor({ state: "detached" });
		await text(page, "success");
		await page.getByRole("button", { name: "smoke.probe:progress" }).first().waitFor();
		assert.equal(await page.evaluate(() => window.replay.subscribers()), 0);
		await picker.waitFor({ state: "detached" });
		await go.waitFor({ state: "detached" });
		assert.equal(await link.getAttribute("aria-disabled"), "true");
		const prevented = await page.evaluate(async () => {
			const { mac } = await import("/src/lib/shortcuts.ts");
			const key = new KeyboardEvent("keydown", {
				key: "p",
				ctrlKey: !mac,
				metaKey: mac,
				bubbles: true,
				cancelable: true,
			});
			return !document.dispatchEvent(key);
		});
		assert.equal(prevented, true);
		assert.equal(await picker.count(), 0);
		await panel.waitFor({ state: "detached" });
		await page.locator("#argon-composer").waitFor();
		await text(page.getByRole("region", { name: "Transcript" }), "Inspect this turn");
		const approval = seeded.broker.request(
			{ kind: "tool_approval", toolCallId: "smoke", toolName: "smoke", args: {} },
			{ timeoutMs: 10000, fallback: { cancelled: true } },
		);
		await click(page, "Deny");
		assert.deepEqual(await approval, { decision: "deny" });
		assert.equal(latest("interactions.respond").sessionId, seeded.sessionId);
		const extensions = page.locator("#extensions");
		await click(extensions, "Built-in");
		await extensions.getByRole("switch").first().waitFor();
		console.log("PASS native chat, approval response and extension management without optional GUI");
	});
	assert.deepEqual(errors, []);
}

const temp = await mkdtemp(join(tmpdir(), "argon-gui-"));
let vite, browser;
try {
	// The CLI owns this process. Don't pass user auth, pi or provider configuration to the test hosts.
	for (const key of Object.keys(process.env)) {
		if (!/^(PATH|TMPDIR|TEMP|TMP|SystemRoot|LANG|LC_ALL)$/i.test(key)) delete process.env[key];
	}
	process.env.HOME = process.env.USERPROFILE = temp;
	if (process.platform !== "win32") {
		// Exercise a real PTY without starting the user's login shell or interpreting terminal input.
		process.env.SHELL = join(temp, "fixture-shell");
		await writeFile(process.env.SHELL, "#!/bin/sh\necho argon-pty-ready\nexec /bin/cat\n", { mode: 0o700 });
	}
	vite = await serve(temp);
	await vite.listen();
	browser = await chromium.launch({ channel: "chrome" });
	const page = await browser.newPage();
	page.setDefaultTimeout(15000);
	await page.addInitScript(() => {
		if (window.top === window)
			localStorage.setItem("argon.sidePanel", JSON.stringify({ tab: "tree", open: true, wordWrap: false }));
	});
	await page.goto(new URL("/gui-test", vite.resolvedUrls.local[0]).href);
	await page.waitForFunction(() => !!window.gui);
	await smoke(page, temp);
} finally {
	await browser?.close();
	await vite?.close();
	await rm(temp, { recursive: true, force: true });
}
