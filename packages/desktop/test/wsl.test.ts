import { execFile } from "node:child_process";
import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { expect, it } from "vitest";
import { readConnections, writeConnections } from "../src/connections.ts";
import { installKeeperSource, parseWslList, validWslTarget, windowsQuote, wslArgs } from "../src/wsl.ts";

it("decodes localized UTF-16 WSL inventories and names with spaces", () => {
	const text =
		"  NAME                   STATE          VERSION\r\n* Arch Linux 中文        已停止         2\r\n  Legacy                 Running        1\r\n";
	expect(parseWslList(Buffer.from(text, "utf16le"))).toEqual([
		{ name: "Arch Linux 中文", version: 2 },
		{ name: "Legacy", version: 1 },
	]);
	expect(parseWslList(Buffer.from("No installed distributions"))).toEqual([]);
	expect(parseWslList(Buffer.from("* Ubuntu Test    En cours execution    2\n", "utf16le"), ["Ubuntu Test"])).toEqual([
		{ name: "Ubuntu Test", version: 2 },
	]);
});
it("keeps shell metacharacters in argument boundaries and rejects option/control injection", () => {
	const target = { distro: "Arch $(echo bad)", user: "test_user" };
	expect(wslArgs(target, ["sh", "-c", 'echo "$HOME"'])).toEqual([
		"-d",
		target.distro,
		"-u",
		target.user,
		"--cd",
		"~",
		"--exec",
		"sh",
		"-c",
		'echo "$HOME"',
	]);
	for (const value of [
		{ distro: "-d", user: "root" },
		{ distro: "x\n", user: "root" },
		{ distro: "x", user: "root; touch x" },
	])
		expect(validWslTarget(value)).toBe(false);
	expect(windowsQuote("-d")).toBe("-d");
	expect(windowsQuote("C:\\a b\\")).toBe('"C:\\a b\\\\"');
	expect(windowsQuote('a"b')).toBe('"a\\"b"');
	expect(() => windowsQuote("a\0b")).toThrow();
});
it("persists WSL environment identity and ignores malformed or duplicate records", async () => {
	const root = await mkdtemp(join(tmpdir(), "argon-wsl-"));
	try {
		const path = join(root, "connections.json");
		const entry = { id: "wsl:one", kind: "wsl" as const, label: "Arch", wsl: { distro: "Arch", user: "alice" } };
		await writeConnections(path, {
			activeId: entry.id,
			connections: [entry],
			identities: { [entry.id]: { environmentId: "env1" } },
		});
		expect(await readConnections(path)).toMatchObject({
			activeId: entry.id,
			connections: [{ wsl: entry.wsl }],
			identities: { [entry.id]: { environmentId: "env1" } },
		});
		await writeFile(
			path,
			JSON.stringify({ connections: [entry, entry, { ...entry, id: "wsl:bad", wsl: { distro: "-d", user: "root" } }] }),
		);
		expect((await readConnections(path)).connections).toHaveLength(1);
	} finally {
		await rm(root, { recursive: true, force: true });
	}
});

it("matches overlapping distribution names before reading their WSL versions", () => {
	expect(
		parseWslList(Buffer.from("* Ubuntu Test    Running    2\n  Ubuntu    Stopped    1\n"), ["Ubuntu", "Ubuntu Test"]),
	).toEqual([
		{ name: "Ubuntu", version: 1 },
		{ name: "Ubuntu Test", version: 2 },
	]);
});
it("publishes complete helpers concurrently and repairs interrupted installations", async () => {
	const root = await mkdtemp(join(tmpdir(), "argon-helper-"));
	try {
		const path = join(root, "keeper.mjs");
		await writeFile(path, "partial");
		const contents = Buffer.from("complete helper\n".repeat(1000));
		await Promise.all(
			Array.from({ length: 4 }, () =>
				promisify(execFile)(process.execPath, [
					"--input-type=module",
					"-e",
					installKeeperSource,
					path,
					contents.toString("base64"),
				]),
			),
		);
		expect(await readFile(path)).toEqual(contents);
		expect(await readdir(root)).toEqual(["keeper.mjs"]);
	} finally {
		await rm(root, { recursive: true, force: true });
	}
});
