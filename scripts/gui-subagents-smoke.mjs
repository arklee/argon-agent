// Real parent, child runtimes, broker, manager and WebSocket. Replace only model execution.
import assert from "node:assert/strict";

export async function smokeSubagents({ page, panel, requests, registry, cwd, select, disconnect, other }) {
	const { BUILTIN_AGENTS } = await import("../packages/backend/src/subagent/agents.ts");
	const { attributedBroker } = await import("../packages/backend/src/interactions.ts");
	const { createUIBridge } = await import("../packages/backend/src/ui-bridge.ts");
	const { SelectList } = await import("@earendil-works/pi-tui");
	const { getSelectListTheme } = await import("@earendil-works/pi-coding-agent");
	const button = (area, name) => area.getByRole("button", { name, exact: true });
	const text = (area, value) => area.getByText(value, { exact: true }).waitFor();
	const last = (method) => requests.findLast((item) => item.method === method)?.params;
	const prompts = () => requests.filter((r) => r.method === "sessions.prompt").length;
	const before = prompts();
	const parent = await registry.create(cwd);
	const { sessionId } = parent;
	await select(sessionId);
	assert.equal(parent.snapshot().state.builtinSubagentTools, true);
	// Completed background tasks must stay in the outbox without starting a real model turn.
	parent.emit({ type: "run_settled", aborted: true, outcome: "aborted" });
	const manager = parent.requireSubagentManager();
	const host = registry.sessionHost;
	const spawn = host.spawnSubagent;
	const messages = [];
	host.spawnSubagent = async (config) => {
		const child = await spawn(config);
		const run = Promise.withResolvers();
		return {
			...child,
			runPrompt() {
				const session = registry.require(child.sessionId);
				session.session.sessionManager.appendMessage({ role: "user", content: config.task, timestamp: Date.now() });
				session.emit({
					type: "item_added",
					item: { id: config.task, kind: "user", text: config.task, timestamp: Date.now() },
				});
				return run.promise;
			},
			async steer(text) {
				messages.push([config.identity.id, text]);
			},
			async abort() {
				run.resolve({ content: "Stopped", tokens: 0, branch: [], stopReason: "aborted" });
			},
		};
	};
	const start = (name) =>
		manager.start({
			parentSessionId: sessionId,
			parentBranch: [],
			agent: BUILTIN_AGENTS[0],
			task: `Transcript for ${name}`,
			cwd,
			name,
			projectTrusted: false,
			description: `Task for ${name}`,
			background: false,
		});
	const b = start("bravo");
	const c = start("charlie");
	const composer = page.locator("#argon-composer");
	try {
		await composer.focus();
		await page.keyboard.insertText("Parent draft");
		await page.getByRole("button", { name: /2 running.*View/ }).click();
		await panel.getByRole("button", { name: /Task for bravo/ }).click();
		await text(panel, "Transcript for bravo");
		await panel.getByPlaceholder(/Redirect this subagent/).fill("Keep with bravo");
		await button(panel, "Expand to main view").click();
		await button(page, "Back to parent session").waitFor();
		assert.equal(await page.getByPlaceholder(/Redirect this subagent/).inputValue(), "Keep with bravo");
		await text(panel, "Task for bravo");
		assert.equal(await page.evaluate(() => window.gui.app().activeSessionId), sessionId);
		assert.equal(await composer.count(), 0);
		await page.getByRole("tab", { name: "charlie", exact: true }).click();
		await text(page, "Transcript for charlie");
		assert.equal(await page.getByText("Transcript for bravo", { exact: true }).count(), 0);
		const input = page.getByPlaceholder(/Redirect this subagent/);
		assert.equal(await input.inputValue(), "");
		await input.fill("Focus on the diff");
		await input.dispatchEvent("keydown", { key: "Enter", code: "Enter", isComposing: true, bubbles: true });
		await input.press("Enter");
		await page.waitForFunction(() => document.querySelector("input[placeholder^=Redirect]")?.value === "");
		assert.deepEqual(messages, [[c.record.id, "Focus on the diff"]]);
		assert.equal(last("subagents.steer").sessionId, sessionId);
		assert.equal(last("subagents.steer").target, c.record.id);
		assert.ok(last("subagents.steer").clientMessageId);
		await select(other);
		await composer.waitFor();
		await text(panel, "No subagents have run in this session yet.");
		await select(sessionId);
		await text(page, "Transcript for charlie");
		await button(page, "Restore to side panel").click();
		await text(panel, "Transcript for charlie");
		await composer.filter({ hasText: "Parent draft" }).waitFor();
		const childId = manager.resolve(c.record.id).sessionId;
		const dialog = registry
			.require(childId)
			.broker.request(
				{ kind: "confirm", title: "Child extension", message: "Respond to the child broker?" },
				{ timeoutMs: 30000, fallback: { cancelled: true } },
			);
		await text(panel, "Respond to the child broker?");
		await button(panel, "No").click();
		assert.deepEqual(await dialog, { confirmed: false });
		assert.equal(last("interactions.respond").sessionId, childId);
		// Pre-D47 child dialogs belong to the child itself. Current TUI components use its parent broker.
		const origin = { id: c.record.id, handle: "charlie" };
		for (const [broker, owner] of [
			[registry.require(childId).broker, childId],
			[attributedBroker(parent.broker, origin), sessionId],
		]) {
			const label = owner === childId ? "Pick in child" : "Pick via parent";
			const ui = createUIBridge(broker, () => {});
			const picked = ui.custom((_tui, _theme, _kb, done) => {
				const list = new SelectList([{ label, value: "chosen" }], 5, getSelectListTheme());
				list.onSelect = (item) => done(item.value);
				return list;
			});
			const choice = button(panel, label);
			await choice.click();
			await choice.waitFor({ state: "detached" });
			assert.equal(last("interactions.tuiAction").sessionId, owner);
			assert.equal(await picked, "chosen");
		}
		await button(panel, "Expand to main view").click();
		const approval = attributedBroker(parent.broker, origin).request(
			{ kind: "tool_approval", toolCallId: "smoke-child", toolName: "smoke-child", args: {} },
			{ timeoutMs: 30000, fallback: { cancelled: true } },
		);
		await button(page, "Deny").waitFor();
		await disconnect();
		await button(page, "Deny").and(page.locator(":disabled")).waitFor();
		assert.equal(parent.snapshot().state.pendingInteractions.length, 1);
		await page.evaluate(() => window.gui.app().reconnectNow());
		await button(page, "Back to parent session").waitFor();
		await text(page, "Transcript for charlie");
		await button(page, "Deny").and(page.locator(":enabled")).waitFor();
		await button(page, "Back to parent session").click();
		await button(panel, "Show all subagents").click();
		await button(page, "Deny").click();
		assert.deepEqual(await approval, { decision: "deny" });
		assert.equal(last("interactions.respond").sessionId, sessionId);
		assert.equal(manager.resolve(c.record.id).status, "running");
		await panel.getByRole("button", { name: /Task for charlie/ }).click();
		await button(panel, "Stop subagent").click();
		assert.equal((await c.settled).status, "aborted");
		assert.deepEqual(last("subagents.stop"), { sessionId, target: c.record.id });
		assert.equal(manager.resolve(b.record.id).status, "running");
		const resume = panel.getByPlaceholder(/Continue with this subagent/);
		await resume.fill("Check again");
		await resume.press("Enter");
		await text(panel, "Check again");
		assert.equal(manager.resolve(c.record.id).round, 2);
		await button(panel, "Stop subagent").click();
		await button(panel, "Show all subagents").click();
		await button(panel, "Hand to agent now").waitFor();
		assert.equal(
			requests.some((r) => r.method === "subagents.deliver"),
			false,
		);
		// Deliver through the real outbox, capturing the new model turn at the pi boundary.
		const notices = [];
		const sendCustomMessage = parent.session.sendCustomMessage;
		parent.session.sendCustomMessage = async (message, options) => {
			notices.push({ message, options });
		};
		try {
			await button(panel, "Hand to agent now").click();
			await button(panel, "Hand to agent now").waitFor({ state: "detached" });
			assert.deepEqual(last("subagents.deliver"), { sessionId });
			assert.equal(notices.length, 1);
			assert.deepEqual(notices[0].message.details.subagent.subagentIds, [c.record.id]);
			assert.deepEqual(notices[0].options, { deliverAs: "steer", triggerTurn: true });
			assert.equal(manager.resolve(c.record.id).delivery, "delivered");
		} finally {
			parent.session.sendCustomMessage = sendCustomMessage;
		}
		console.log(
			"PASS parent draft, read-only children, sibling and parent switches, targeted steer, child and parent TUI, approval through reconnect, stop, resume and manual delivery",
		);
	} finally {
		host.spawnSubagent = spawn;
		manager.stop();
		await Promise.all([b.settled, c.settled]);
	}

	// A loaded extension can yield its tools to another package. Keep the declaration and change only ownership.
	const ids = parent.snapshot().state.loadedExtensions;
	parent.emit({ type: "extensions_loaded", ids, builtinSubagentTools: false });
	const opens = () => requests.filter((r) => r.method === "sessions.open").length;
	const opened = opens();
	await page.getByRole("button", { name: /remote.*Check the report.*View/ }).click();
	await text(panel, "External task started");
	await button(panel, "Expand to main view").click();
	await page.getByRole("tab", { name: "summary", exact: true }).click();
	await text(page, "Only a summary is available");
	assert.equal(await page.getByPlaceholder(/Continue with this subagent/).count(), 0);
	await page.getByRole("tab", { name: "remote", exact: true }).click();
	const external = page.getByPlaceholder(/Redirect this subagent/);
	await external.fill("Provider received the message");
	await external.press("Enter");
	await text(page, "Provider received the message");
	assert.deepEqual(last("extensions.call"), {
		namespace: "smoke.agents",
		sessionId,
		method: "send",
		params: { id: "external-b", text: "Provider received the message" },
	});
	await button(page.locator("[tabindex='-1']").filter({ has: external }).last(), "Stop subagent").click();
	await text(page, "External task stopped");
	assert.equal(await page.getByPlaceholder(/Continue with this subagent/).count(), 0);
	assert.equal(await button(page, "Stop subagent").count(), 0);
	assert.deepEqual(last("extensions.call"), {
		namespace: "smoke.agents",
		sessionId,
		method: "stop",
		params: { id: "external-b" },
	});
	assert.equal(opens(), opened);
	assert.equal(prompts(), before);
	parent.emit({ type: "extension_client_changed", namespace: "smoke.agents" });
	await composer.filter({ hasText: "Parent draft" }).waitFor();
	assert.equal(await button(page, "Back to parent session").count(), 0);
	await select(other);
	console.log(
		"PASS standalone subagent source, summary fallback, scoped actions, no external path opens and revocation",
	);
}
