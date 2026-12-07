import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { promisify } from "node:util";
import { chromium } from "playwright-core";

// Run npm run dev first. Uses a separate browser profile and temporary project; no model calls.
// Defaults to Edge on Windows and Chrome elsewhere; ARGON_BROWSER_EXECUTABLE overrides the browser.
const cwd = await mkdtemp(join(tmpdir(), "argon-filetree-review-"));
await promisify(execFile)("git", ["init", "-b", "main", cwd]);
await writeFile(join(cwd, ".gitignore"), ".env\nignored/\nnode_modules/\n");
await writeFile(join(cwd, ".env"), "fixture");
await mkdir(join(cwd, "ignored"));
await mkdir(join(cwd, "node_modules"));
await mkdir(join(cwd, "folder"));
await mkdir(join(cwd, "target"));
await writeFile(join(cwd, "original.txt"), "original");
await writeFile(join(cwd, "folder", "child.txt"), "child");
const errors = [];
let browser;
let page;
let step = "mount";
try {
	browser = await chromium.launch({
		...(process.env.ARGON_BROWSER_EXECUTABLE
			? { executablePath: process.env.ARGON_BROWSER_EXECUTABLE }
			: { channel: process.platform === "win32" ? "msedge" : "chrome" }),
		headless: true,
	});
	page = await browser.newPage({ viewport: { width: 1200, height: 900 } });
	page.setDefaultTimeout(10000);
	page.on("pageerror", (error) => errors.push(error.message));
	const token = (await readFile(join(process.env.ARGON_HOME ?? join(homedir(), ".argon"), "dev-token"), "utf8")).trim();
	await page.goto(
		`http://127.0.0.1:5173/#token=${encodeURIComponent(token)}&backend=${encodeURIComponent(`ws://127.0.0.1:${process.env.ARGON_PORT ?? "7878"}`)}`,
	);
	await page.waitForFunction(
		async () => (await import("/src/stores/app.ts")).useApp.getState().connection?.status === "connected",
	);
	await page.evaluate(async (cwd) => {
		const reactModule = await import("/node_modules/.vite/deps/react.js");
		const React = reactModule.default ?? reactModule;
		const rootModule = await import("/node_modules/.vite/deps/react-dom_client.js");
		const { createRoot } = rootModule.default ?? rootModule;
		const { FileTree } = await import("/src/components/FileTree.tsx");
		const { LegacyFileTree } = await import("/src/components/LegacyFileTree.tsx");
		const { setLanguagePreference } = await import("/src/i18n/index.ts");
		await setLanguagePreference("en");
		document.getElementById("root").style.display = "none";
		const host = document.createElement("div");
		host.id = "review";
		host.style.cssText = "height:800px;width:700px;display:flex;flex-direction:column";
		document.body.append(host);
		const outside = document.createElement("input");
		outside.setAttribute("aria-label", "Outside");
		document.body.append(outside);
		const root = createRoot(host);
		window.reviewRender = (path, legacy = false) =>
			root.render(
				React.createElement(
					React.StrictMode,
					null,
					React.createElement(legacy ? LegacyFileTree : FileTree, { cwd: path }),
				),
			);
		window.reviewRender(cwd);
	}, cwd);
	const exactRow = (name) =>
		page.locator("#review [data-file-path]").filter({
			has: page.locator("span").filter({ hasText: new RegExp(`^${name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}$`) }),
		});
	const menu = async (name, action) => {
		await exactRow(name).click({ button: "right" });
		await page.getByRole("menuitem", { name: action, exact: true }).click();
	};
	const newFile = page.getByRole("button", { name: "New file", exact: true });
	const input = () => page.locator("#review input");
	const noInput = async () => {
		await input().waitFor({ state: "detached" });
	};
	const outside = page.getByRole("textbox", { name: "Outside", exact: true });
	const checkFile = async (path, expected = "") => {
		assert.equal(await readFile(join(cwd, path), "utf8"), expected);
	};
	await exactRow("original.txt").waitFor();
	const ignoredNames = [".env", "ignored", "node_modules"];
	for (const name of ignoredNames) {
		await exactRow(name).waitFor();
		assert.match(await exactRow(name).locator("span").first().getAttribute("class"), /text-muted-foreground/);
	}
	assert.equal(await exactRow(".git").count(), 0);
	console.log("PASS ignored files and directories are visible and dimmed; .git stays hidden");

	step = "empty create blur";
	await newFile.click();
	await input().waitFor();
	await outside.click();
	await noInput();
	assert.deepEqual((await readdir(cwd)).sort(), [
		".env",
		".git",
		".gitignore",
		"folder",
		"ignored",
		"node_modules",
		"original.txt",
		"target",
	]);
	console.log("PASS empty new-file blur cancels");

	step = "empty folder blur";
	await menu("folder", "New Folder…");
	await input().waitFor();
	await outside.click();
	await noInput();
	console.log("PASS context-menu new-folder focus and empty blur");

	step = "valid create blur";
	await menu("folder", "New File…");
	await input().fill("中文.txt");
	await outside.click();
	await noInput();
	await exactRow("中文.txt").waitFor();
	await checkFile("folder/中文.txt");
	assert.equal(await outside.evaluate((el) => el === document.activeElement), true);
	console.log("PASS valid create blur submits without stealing focus");

	step = "toolbar uses selection";
	await exactRow("child.txt").click();
	await newFile.click();
	await input().fill("sibling.txt");
	await input().press("Enter");
	await noInput();
	await checkFile("folder/sibling.txt");
	console.log("PASS toolbar creates in selected file parent");

	step = "Enter restores row focus";
	await page.waitForFunction(() => document.activeElement?.dataset.filePath?.endsWith("sibling.txt"));
	console.log("PASS Enter restores focus after asynchronous listing refresh");

	step = "consecutive toolbar clicks retain name";
	await newFile.click();
	await input().fill("keep-name.txt");
	await page.getByRole("button", { name: "New folder", exact: true }).click();
	await page.waitForFunction(
		(path) => Array.from(document.querySelectorAll("[data-file-path]")).some((el) => el.dataset.filePath === path),
		join(cwd, "folder", "keep-name.txt"),
	);
	await checkFile("folder/keep-name.txt");
	if (await input().count()) {
		await input().press("Escape");
		await noInput();
	}
	console.log("PASS consecutive toolbar actions do not discard a typed name");

	step = "invalid enter and blur";
	await newFile.click();
	await input().press("Enter");
	assert.equal(await input().getAttribute("aria-invalid"), "true");
	await input().fill(process.platform === "win32" ? "NUL.txt" : "invalid/name");
	await input().press("Enter");
	assert.equal(await input().getAttribute("aria-invalid"), "true");
	await outside.click();
	await noInput();
	console.log("PASS empty/invalid Enter stays with error, blur cancels");

	step = "window blur, IME and own text menu";
	await newFile.click();
	await input().fill("ime.txt");
	await input().evaluate((el) => el.dispatchEvent(new FocusEvent("blur")));
	await page.waitForTimeout(50);
	assert.equal(await input().count(), 1);
	await input().evaluate((el) =>
		el.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", isComposing: true, bubbles: true })),
	);
	await input().click({ button: "right" });
	assert.equal(await page.getByRole("menu").count(), 0);
	await input().press("Escape");
	await noInput();
	console.log("PASS window blur/IME/text context menu preserves edit; Escape cancels");

	step = "rename selection and blur";
	await menu("original.txt", "Rename…");
	assert.deepEqual(await input().evaluate((el) => [el.selectionStart, el.selectionEnd]), [0, 8]);
	await input().fill("renamed.txt");
	await outside.click();
	await noInput();
	await exactRow("renamed.txt").waitFor();
	await checkFile("renamed.txt", "original");
	console.log("PASS rename stem selection and valid blur");

	step = "copy paste repeated";
	await menu("renamed.txt", "Copy");
	await exactRow("renamed.txt").press("Control+v");
	await exactRow("renamed copy.txt").waitFor();
	await exactRow("renamed.txt").press("Control+v");
	await exactRow("renamed copy 2.txt").waitFor();
	await checkFile("renamed.txt", "original");
	await checkFile("renamed copy 2.txt", "original");
	console.log("PASS copy-paste auto names copies and preserves source");

	step = "folder self paste";
	await menu("folder", "Copy");
	await exactRow("folder").press("Control+v");
	await exactRow("folder copy").waitFor();
	await checkFile("folder copy/child.txt", "child");
	console.log("PASS selected folder self paste creates sibling");

	step = "parent rename invalidates child clipboard";
	await menu("child.txt", "Cut");
	await menu("folder", "Rename…");
	await input().fill("folder renamed");
	await input().press("Enter");
	await noInput();
	await exactRow("folder renamed").waitFor();
	await exactRow("target").click({ button: "right" });
	assert.equal(await page.getByRole("menuitem", { name: "Paste", exact: true }).getAttribute("aria-disabled"), "true");
	await page.keyboard.press("Escape");
	console.log("PASS parent rename clears obsolete child clipboard paths");

	step = "cut escape";
	await menu("renamed.txt", "Cut");
	assert.match(await exactRow("renamed.txt").getAttribute("class"), /opacity-50/);
	await exactRow("renamed.txt").press("Escape");
	assert.doesNotMatch(await exactRow("renamed.txt").getAttribute("class"), /opacity-50/);
	console.log("PASS Escape clears cut decoration");

	step = "cut paste destination expansion";
	await menu("renamed.txt", "Cut");
	await menu("target", "Paste");
	await page.waitForFunction(
		(path) => Array.from(document.querySelectorAll("[data-file-path]")).some((el) => el.dataset.filePath === path),
		join(cwd, "target", "renamed.txt"),
	);
	await checkFile("target/renamed.txt", "original");
	assert.equal((await readdir(cwd)).includes("renamed.txt"), false);
	console.log("PASS cut-paste moves once and expands destination");

	step = "name collision can be corrected";
	await menu("target", "New File…");
	await input().fill("renamed.txt");
	await input().press("Enter");
	await page.waitForFunction(() => {
		const input = document.querySelector("#review input");
		return input && !input.readOnly && input === document.activeElement;
	});
	await checkFile("target/renamed.txt", "original");
	await input().fill("retry.txt");
	await input().press("Enter");
	await noInput();
	await checkFile("target/retry.txt");
	console.log("PASS failed create preserves name and focus for correction");

	step = "delete cancellation and confirm";
	await menu("renamed copy.txt", "Permanently Delete…");
	await page.getByRole("button", { name: "Cancel", exact: true }).click();
	await checkFile("renamed copy.txt", "original");
	await menu("renamed copy.txt", "Permanently Delete…");
	await page.getByRole("button", { name: "Permanently Delete…", exact: true }).click();
	await exactRow("renamed copy.txt").waitFor({ state: "detached" });
	assert.equal((await readdir(cwd)).includes("renamed copy.txt"), false);
	console.log("PASS delete requires confirmation and cancellation preserves file");

	step = "move collision cancel and keep both";
	await writeFile(join(cwd, "target", "renamed copy 2.txt"), "destination");
	await menu("renamed copy 2.txt", "Cut");
	await menu("target", "Paste");
	await page.getByRole("button", { name: "Cancel", exact: true }).click();
	await checkFile("renamed copy 2.txt", "original");
	await checkFile("target/renamed copy 2.txt", "destination");
	await menu("target", "Paste");
	await page.getByRole("button", { name: "Keep Both", exact: true }).click();
	await exactRow("renamed copy 2 copy.txt").waitFor();
	await checkFile("target/renamed copy 2 copy.txt", "original");
	await checkFile("target/renamed copy 2.txt", "destination");
	console.log("PASS move collision cancel/keep-both preserves destination");

	step = "manage ignored files";
	await menu("ignored", "New File…");
	await input().fill("ignored-new.txt");
	await input().press("Enter");
	await noInput();
	await exactRow("ignored-new.txt").waitFor();
	assert.match(
		await exactRow("ignored-new.txt").locator("span").first().getAttribute("class"),
		/text-muted-foreground/,
	);
	await menu("ignored-new.txt", "Rename…");
	await input().fill("ignored-renamed.txt");
	await input().press("Enter");
	await noInput();
	await menu("ignored-renamed.txt", "Copy");
	await exactRow("ignored-renamed.txt").press("Control+v");
	await exactRow("ignored-renamed copy.txt").waitFor();
	await checkFile("ignored/ignored-renamed.txt");
	await checkFile("ignored/ignored-renamed copy.txt");
	console.log("PASS ignored files support create, rename and copy-paste");

	step = "switch cwd while editing";
	await menu("target", "New File…");
	await input().fill("not-created.txt");
	await page.evaluate((cwd) => window.reviewRender(cwd), join(cwd, "target"));
	await noInput();
	await exactRow("renamed.txt").waitFor();
	assert.equal((await readdir(join(cwd, "target"))).includes("not-created.txt"), false);
	console.log("PASS cwd switch clears obsolete edit state");

	step = "legacy tree keeps upstream ignored-file behavior";
	await page.evaluate((cwd) => window.reviewRender(cwd, true), cwd);
	for (const name of ignoredNames) {
		const item = page.locator('#review [role="treeitem"]').filter({
			has: page.locator("span").filter({ hasText: new RegExp(`^${name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}$`) }),
		});
		await item.waitFor();
		assert.match(await item.locator("span").first().getAttribute("class"), /text-muted-foreground/);
	}
	assert.equal(
		await page
			.locator('#review [role="treeitem"]')
			.filter({ hasText: /^\.git$/ })
			.count(),
		0,
	);
	console.log("PASS legacy tree also shows and dims ignored entries");
	assert.deepEqual(errors, []);
} catch (error) {
	console.error("FAILED step:", step);
	console.error(
		await page
			?.locator("#review")
			.textContent()
			.catch(() => ""),
	);
	console.error("Browser errors:", errors);
	await page?.screenshot({ path: join(tmpdir(), "argon-filetree-review-failure.png") });
	throw error;
} finally {
	await browser?.close();
	if (dirname(resolve(cwd)) === resolve(tmpdir()) && basename(cwd).startsWith("argon-filetree-review-")) {
		await rm(cwd, { recursive: true, force: true });
	} else {
		console.error("Unexpected cleanup path; temporary project was retained");
	}
}
