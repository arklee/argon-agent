// Exercises a downloaded, dependency-free module through the real GUI host.
import assert from "node:assert/strict";

export async function smokeConversation({ page, panel, requests, seeded, select, other }) {
	const prompts = () => requests.filter((r) => r.method === "sessions.prompt").length;
	const before = prompts();
	const composer = page.locator("#argon-composer");
	await composer.focus();
	await page.keyboard.insertText("原会话草稿");
	await composer.dispatchEvent("keydown", { key: "Enter", code: "Enter", isComposing: true, bubbles: true });
	await select(other);
	await page.waitForFunction(() => !document.querySelector("#argon-composer")?.textContent.includes("原会话草稿"));
	await select(seeded.sessionId);
	await composer.filter({ hasText: "原会话草稿" }).waitFor();
	assert.equal(prompts(), before);
	await composer.press("ControlOrMeta+a");
	await composer.press("Backspace");
	await page.evaluate(async () => {
		const { useSidePanel } = await import("/src/stores/side-panel.ts");
		useSidePanel.getState().show("ext:smoke.probe:replay");
	});
	const replay = panel.locator(".argon-chat");
	await replay.getByText("Outside question", { exact: true }).waitFor();
	await replay.getByText("Outside answer", { exact: true }).waitFor();
	assert.equal(await page.evaluate(() => window.replay.subscribers()), 1);
	await page.evaluate(() => window.replay.update("Partial text", true));
	await replay.getByText("Partial text", { exact: true }).waitFor();
	await page.evaluate(() => window.replay.update("[Outside link](navigate.md)", false));
	await replay.getByText("Outside link").waitFor();
	assert.equal(await replay.getByRole("button", { name: "Outside link" }).count(), 0);
	assert.equal(await replay.locator("#argon-composer").count(), 0);
	await page.evaluate(() => window.replay.update(null));
	await panel.getByRole("alert").waitFor();
	await page.evaluate(() => window.replay.update("Back online", false, 60));
	await replay.getByText("Back online", { exact: true }).waitFor();
	await replay.hover();
	await page.mouse.wheel(0, -600);
	const bottom = panel.getByRole("button", { name: "Scroll to bottom" });
	await bottom.waitFor();
	await replay.press("Home");
	await replay.getByText("Earlier question 0", { exact: true }).waitFor();
	await page.waitForFunction(() => document.querySelector('[role="tabpanel"] .argon-chat')?.scrollTop === 0);
	await page.evaluate(async () => {
		window.replay.update("Last answer", true, 60);
		for (let i = 0; i < 4; i++) await new Promise(requestAnimationFrame);
	});
	await replay.getByText("Earlier question 0", { exact: true }).waitFor();
	assert.equal(await replay.evaluate((el) => el.scrollTop), 0);
	await replay.press("End");
	await replay.getByText("Last answer", { exact: true }).waitFor();
	console.log("PASS native IME and draft switching, read-only turns, streaming, scroll anchor and recovery");

	const source = "npm:smoke-tools";
	const call = { name: "probe_tool", toolCallId: "smoke-tool", args: { query: "Example query" } };
	const item = (value) => seeded.emit({ type: "item_added", item: { timestamp: Date.now(), ...value } });
	item({
		id: "smoke-answer",
		kind: "assistant",
		streaming: false,
		blocks: [
			{
				type: "toolCall",
				...call,
				source,
				display: { kind: "generic", title: "Probe tool", summary: "Example query" },
			},
		],
	});
	seeded.emit({ type: "tool_started", ...call });
	await page.getByRole("button", { name: /Example query/ }).click();
	assert.equal(await page.getByText(/^Probe result:/).count(), 0);
	seeded.emit({ type: "tool_updated", toolCallId: call.toolCallId, output: "partial", recordedSource: source });
	await page.getByText("Probe result: partial", { exact: true }).waitFor();
	seeded.emit({ type: "tool_ended", toolCallId: call.toolCallId, isError: false, output: "success", imageCount: 0 });
	for (const text of ["ready", "broken"]) {
		item({ kind: "notice", id: `probe-${text}`, variant: "custom", title: "smoke.probe:progress", text });
	}
	await page.getByText("Probe notice: ready", { exact: true }).waitFor();
	await page.getByRole("button", { name: "smoke.probe:progress" }).click();
	await page.getByText("broken", { exact: true }).waitFor();
	const result = page.getByText("Probe result: success", { exact: true });
	await result.waitFor();
	const raw = page.getByText("success", { exact: true });
	assert.equal(await raw.count(), 0);
	const toggle = result.locator("..").getByText("Show raw output", { exact: true });
	await toggle.click();
	await raw.waitFor();
	await toggle.click();
	await raw.waitFor({ state: "detached" });
	assert.equal(prompts(), before);
	console.log("PASS tool and message renderers, failure fallback and isolated plugin conversation");
}
