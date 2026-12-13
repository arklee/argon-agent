import assert from "node:assert/strict";

/** Exercise the trusted module against the real editor, portals, SVG parser and backend. */
export async function smokePrimitives(page, panel) {
	const pill = page.getByRole("button", { name: "Probe pill" });
	const circle = pill.locator("svg circle");
	await circle.waitFor();
	assert.notEqual(await circle.evaluate((el) => getComputedStyle(el).fill), "none");
	const icon = await circle.elementHandle();
	await pill.click();
	await page.getByRole("button", { name: "Probe pill", pressed: true }).waitFor();
	assert.equal(await icon.evaluate((el) => el.isConnected), true);

	const read = () => page.evaluate(() => window.primitives.gui.composer.getText(window.primitives.scope));
	const set = (text) =>
		page.evaluate((text) => window.primitives.gui.composer.setText(window.primitives.scope, text), text);
	const original = await read();
	await set("a\r\nb");
	await page.evaluate(() => window.primitives.gui.composer.insertText(window.primitives.scope, "\r\nc"));
	assert.equal(await read(), "a\nb\nc");
	const paste = "large paste\n".repeat(12).trimEnd();
	await set(`${paste}\n\nask (@argontest)`);
	await page.locator("#argon-composer").press("ArrowLeft");
	const mentions = page.getByRole("option").filter({ hasText: "@probe-" });
	const fast = mentions.filter({ hasText: "@probe-second" });
	await fast.waitFor();
	await page.evaluate(() => window.finishMention());
	await mentions.nth(1).waitFor();
	assert.deepEqual(await mentions.allTextContents(), ["@probe-first", "@probe-second"]);
	await fast.click();
	await page.evaluate(() => window.primitives.gui.composer.insertText(window.primitives.scope, "!"));
	assert.equal(await read(), `${paste}\n\nask (@probe-second!)`);
	await set("@argontest");
	await fast.waitFor();
	await page.evaluate(() => window.primitives.removeSource());
	await fast.waitFor({ state: "detached" });
	await set(original);

	await page.evaluate(async () => {
		// Inject a render fault after validation. It must cancel only this request and advance the queue.
		const { useGuiDialogs } = await import("/src/gui/adapters/dialogs.tsx");
		const { gui, scope } = window.primitives;
		window.failedConfirm = gui.dialogs.confirm(scope, { title: "Render fault" });
		const [request] = useGuiDialogs.getState().queue;
		useGuiDialogs.setState({ queue: [{ ...request, options: { ...request.options, description: {} } }] });
		gui.dialogs
			.select(scope, {
				title: "Probe options",
				options: [
					{ group: "A", value: "a", label: "First" },
					{ group: "B", value: "b", label: "Third" },
					{ group: "A", value: "c", label: "Second" },
				],
			})
			.then((value) => {
				window.probeSelection = value;
			});
	});
	const select = page.getByRole("dialog", { name: "Probe options" });
	await select.getByRole("textbox").press("ArrowDown");
	assert.equal(await page.evaluate(() => window.failedConfirm), false);
	await select.getByRole("option", { selected: true, name: "Second" }).waitFor();
	await select.getByRole("textbox").press("Enter");
	await select.waitFor({ state: "detached" });
	assert.equal(await page.evaluate(() => window.probeSelection), "c");

	await page.evaluate(() => {
		const { gui, scope } = window.primitives;
		return gui.files.open(scope, { path: "navigate.md", line: 2, endLine: 3 });
	});
	const highlighted = panel.locator(".cm-argon-target");
	await highlighted.filter({ hasText: "Quick target" }).waitFor();
	assert.deepEqual(await highlighted.allTextContents(), ["Quick target", "Link target"]);
	console.log("PASS GUI pill, SVG, scoped drafts, concurrent mentions, grouped dialogs and file ranges");
}
