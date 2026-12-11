import { createHash } from "node:crypto";
import { chmod, lstat, mkdir, mkdtemp, readdir, readFile, readlink, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { createGunzip, gzipSync } from "node:zlib";
import { afterEach, describe, expect, it, vi } from "vitest";
import { install } from "../src/remote/install/installer.ts";
import { extractTar } from "../src/remote/install/tar.ts";

// Keep GC tests independent of the host's procfs permissions (e.g. systemd --user on CI).
const proc = vi.hoisted(() => ({
	root: undefined as string | undefined,
	deniedPid: undefined as string | undefined,
	deniedCmdline: false,
}));
vi.mock("node:fs/promises", async (importOriginal) => {
	const fs = await importOriginal<typeof import("node:fs/promises")>();
	const redirect = (path: unknown) =>
		typeof path === "string" && proc.root && (path === "/proc" || path.startsWith("/proc/"))
			? proc.root + path.slice(5)
			: path;
	return {
		...fs,
		readdir: (...args: Parameters<typeof fs.readdir>) => fs.readdir(redirect(args[0]) as (typeof args)[0], args[1]),
		lstat: (...args: Parameters<typeof fs.lstat>) => fs.lstat(redirect(args[0]) as (typeof args)[0], args[1]),
		readFile: (...args: Parameters<typeof fs.readFile>) => {
			if (proc.deniedCmdline && proc.deniedPid && args[0] === `/proc/${proc.deniedPid}/cmdline`)
				return Promise.reject(Object.assign(new Error("procfs access denied"), { code: "EACCES", syscall: "open" }));
			return fs.readFile(redirect(args[0]) as (typeof args)[0], args[1]);
		},
		readlink: (...args: Parameters<typeof fs.readlink>) => {
			if (proc.deniedPid && args[0] === `/proc/${proc.deniedPid}/exe`)
				return Promise.reject(
					Object.assign(new Error("procfs access denied"), { code: "EACCES", syscall: "readlink" }),
				);
			return fs.readlink(redirect(args[0]) as (typeof args)[0], args[1]);
		},
	};
});

const version = "1.2.3";
const prefix = `argon-${version}/`;
const cleanup: string[] = [];
afterEach(async () => {
	proc.root = undefined;
	proc.deniedPid = undefined;
	proc.deniedCmdline = false;
	for (const path of cleanup.splice(0)) await rm(path, { recursive: true, force: true });
});
async function directory() {
	const path = await mkdtemp(join(tmpdir(), "argon-install-"));
	cleanup.push(path);
	return path;
}
interface Entry {
	name: string;
	type?: string;
	data?: string | Buffer;
	mode?: number;
	size?: number;
	link?: string;
}
function tar(entries: Entry[]) {
	const chunks: Buffer[] = [];
	for (const entry of entries) {
		const header = Buffer.alloc(512);
		const data = Buffer.from(entry.data ?? "");
		header.write(entry.name, 0, 100);
		for (const [start, length, value] of [
			[100, 8, entry.mode ?? 0o644],
			[108, 8, 0],
			[116, 8, 0],
			[124, 12, entry.size ?? data.length],
			[136, 12, 0],
		])
			header.write(value!.toString(8).padStart(length! - 1, "0"), start!, length!);
		header.fill(32, 148, 156);
		header.write(entry.type ?? "0", 156);
		if (entry.link) header.write(entry.link, 157, 100);
		header.write("ustar\0", 257);
		header.write("00", 263);
		const sum = header.reduce((a, b) => a + b, 0);
		header.write(`${sum.toString(8).padStart(6, "0")}\0 `, 148, 8);
		chunks.push(header, data, Buffer.alloc((512 - (data.length % 512)) % 512));
	}
	return Buffer.concat([...chunks, Buffer.alloc(1024)]);
}
function pax(key: string, value: string) {
	const body = ` ${key}=${value}\n`;
	let size = Buffer.byteLength(body) + 1;
	while (String(size).length + Buffer.byteLength(body) !== size) size = String(size).length + Buffer.byteLength(body);
	return `${size}${body}`;
}
async function extract(data: Buffer, limits?: { bytes: number; entries: number }) {
	const destination = join(await directory(), "release");
	// Exercise headers and file bodies crossing arbitrary stream boundaries.
	async function* chunks() {
		for (let i = 0; i < data.length; i += 137) yield data.subarray(i, i + 137);
	}
	await extractTar(chunks(), destination, version, limits);
	return destination;
}

describe("runtime tar reader", () => {
	it("extracts files and directories with sanitized permissions", async () => {
		const destination = await extract(
			tar([
				{ name: prefix, type: "5" },
				{ name: `${prefix}bin/argon`, data: "launcher", mode: 0o4777 },
				{ name: `${prefix}data`, data: "data", mode: 0o666 },
			]),
		);
		expect(await readFile(join(destination, "bin/argon"), "utf8")).toBe("launcher");
		expect((await lstat(join(destination, "bin/argon"))).mode & 0o7777).toBe(0o755);
		expect((await lstat(join(destination, "data"))).mode & 0o777).toBe(0o644);
		expect((await lstat(join(destination, "bin"))).mode & 0o777).toBe(0o755);
	});
	it("supports pax long UTF-8 paths", async () => {
		const name = `${prefix}${"long/".repeat(40)}文件.txt`;
		const destination = await extract(
			tar([
				{ name: `${prefix}pax`, type: "x", data: pax("path", name) },
				{ name: `${prefix}placeholder`, data: "long" },
			]),
		);
		expect(await readFile(join(destination, name.slice(prefix.length)), "utf8")).toBe("long");
	});
	it.each([
		"../x",
		"/tmp/escape",
		`${prefix}../x`,
		"wrong/file",
		`${prefix}.sha256/x`,
		`${prefix}a/../../x`,
		`${prefix}a\\b`,
	])("rejects path %s", async (name) => {
		await expect(extract(tar([{ name, data: "unsafe" }]))).rejects.toThrow();
	});
	it.each(["1", "2", "3", "4", "6", "7", "S"])("rejects links/special type %s", async (type) => {
		await expect(extract(tar([{ name: `${prefix}link`, type, link: "../../outside" }]))).rejects.toThrow(
			"Unsupported tar entry type",
		);
	});
	it("rejects traversal and links supplied through pax", async () => {
		for (const data of [
			pax("path", "../outside"),
			pax("path", "/absolute"),
			pax("linkpath", "/outside"),
			pax("GNU.sparse.map", "0,1"),
		])
			await expect(
				extract(tar([{ name: `${prefix}pax`, type: "x", data }, { name: `${prefix}file` }])),
			).rejects.toThrow();
	});
	it("rejects duplicate paths, size/count overflow, truncated and corrupt archives", async () => {
		const entry = { name: `${prefix}file`, data: "hello" };
		await expect(extract(tar([entry, entry]))).rejects.toThrow("Duplicate");
		await expect(extract(tar([entry]), { bytes: 4, entries: 10 })).rejects.toThrow("size limit");
		await expect(extract(tar([entry]), { bytes: 100, entries: 0 })).rejects.toThrow("Too many");
		await expect(extract(tar([entry]).subarray(0, 514))).rejects.toThrow("Truncated");
		const corrupt = tar([entry]);
		corrupt[0] = 0;
		await expect(extract(corrupt)).rejects.toThrow("checksum");
		await expect(extract(Buffer.concat([tar([entry]), tar([entry])]))).rejects.toThrow("trailing");
	});
	it("reads gzip to EOF and rejects a bad CRC", async () => {
		const data = gzipSync(tar([{ name: `${prefix}file` }]));
		data[data.length - 8] = data[data.length - 8]! ^ 255;
		const destination = await directory();
		const unzip = Readable.from([data]).pipe(createGunzip());
		unzip.on("error", () => {});
		await expect(extractTar(unzip, destination, version)).rejects.toThrow();
	});
});

describe.skipIf(process.platform === "win32")("runtime activation", () => {
	async function fixture() {
		const home = await directory();
		await chmod(home, 0o700);
		for (const name of ["run", "releases", "staging"]) await mkdir(join(home, name), { mode: 0o700 });
		async function stage(v = version, candidate = v) {
			const archive = join(home, "staging", `argon-runtime-${v}-linux-x64.tar.gz`);
			const data = gzipSync(
				tar([
					{
						name: `argon-${v}/bin/argon`,
						mode: 0o755,
						data: `#!/bin/sh\nprintf '%s\\n' '{"ok":true,"version":"${candidate}"}'\n`,
					},
				]),
			);
			await writeFile(archive, data);
			return { home, archive, version: v, sha256: createHash("sha256").update(data).digest("hex") };
		}
		return { home, stage };
	}
	it("activates atomically, reuses matching releases and rejects conflicts", async () => {
		const { home, stage } = await fixture();
		expect(await install(await stage())).toEqual({ ok: true, version, activated: true, reused: false });
		expect(await readlink(join(home, "current"))).toBe(`releases/${version}`);
		expect(await readdir(join(home, "staging"))).toEqual([]);
		expect((await install(await stage())).reused).toBe(true);
		await expect(install(await stage(version, "different"))).rejects.toMatchObject({ exitCode: 8 });
		expect(await readlink(join(home, "current"))).toBe(`releases/${version}`);
	});
	it("reinstalls the same version over a damaged release and leaves no trash", async () => {
		const { home, stage } = await fixture();
		await install(await stage());
		await rm(join(home, "releases", version, "bin/argon"));
		expect(await install({ ...(await stage()), reinstall: true })).toEqual({
			ok: true,
			version,
			activated: true,
			reused: false,
		});
		expect(await readFile(join(home, "releases", version, "bin/argon"), "utf8")).toContain(version);
		expect(await readdir(join(home, "releases"))).toEqual([version]);
		expect(await readlink(join(home, "current"))).toBe(`releases/${version}`);
	});
	it("leaves current unchanged on candidate/checksum failures and removes partial extraction", async () => {
		const { home, stage } = await fixture();
		await install(await stage());
		await expect(install(await stage("2.0.0", "wrong"))).rejects.toMatchObject({ exitCode: 4 });
		const options = await stage("2.0.0");
		options.sha256 = "0".repeat(64);
		await expect(install(options)).rejects.toMatchObject({ exitCode: 7 });
		expect(await readdir(join(home, "releases"))).toEqual([version]);
		expect(await readlink(join(home, "current"))).toBe(`releases/${version}`);
	});
	it("retains current, previous and service version during collection", async () => {
		proc.root = await directory();
		const { home, stage } = await fixture();
		await install(await stage());
		await writeFile(join(home, "run/service.json"), JSON.stringify({ version }));
		for (const v of ["2.0.0", "3.0.0", "4.0.0"]) await install(await stage(v));
		expect((await readdir(join(home, "releases"))).sort()).toEqual([version, "3.0.0", "4.0.0"]);
		await install(await stage("4.0.0"));
		expect((await readdir(join(home, "releases"))).sort()).toEqual([version, "3.0.0", "4.0.0"]);
	});
	it.skipIf(process.platform !== "linux")(
		"keeps all releases when neither the executable nor the command line of a process can be read",
		async () => {
			proc.root = await directory();
			await mkdir(join(proc.root, "123"));
			await writeFile(join(proc.root, "123/status"), "Name:\tsystemd\n");
			proc.deniedPid = "123";
			proc.deniedCmdline = true;
			const { home, stage } = await fixture();
			for (const v of [version, "2.0.0", "3.0.0", "4.0.0"]) await install(await stage(v));
			expect((await readdir(join(home, "releases"))).sort()).toEqual([version, "2.0.0", "3.0.0", "4.0.0"]);
		},
	);
	it.skipIf(process.platform !== "linux")(
		"falls back to the command line of a non-dumpable process (systemd --user)",
		async () => {
			proc.root = await directory();
			await mkdir(join(proc.root, "123"));
			await writeFile(join(proc.root, "123/cmdline"), "/usr/lib/systemd/systemd\0--user\0");
			proc.deniedPid = "123";
			const { home, stage } = await fixture();
			for (const v of [version, "2.0.0", "3.0.0", "4.0.0"]) await install(await stage(v));
			expect((await readdir(join(home, "releases"))).sort()).toEqual(["3.0.0", "4.0.0"]);
			await writeFile(
				join(proc.root, "123/cmdline"),
				`${join(home, "releases", "3.0.0", "node/bin/node")}\0${join(home, "releases", "3.0.0", "app/main.mjs")}\0`,
			);
			for (const v of ["5.0.0", "6.0.0"]) await install(await stage(v));
			expect((await readdir(join(home, "releases"))).sort()).toEqual(["3.0.0", "5.0.0", "6.0.0"]);
		},
	);
	it("collects when owner.lock is left over from a stopped service", async () => {
		proc.root = await directory();
		const { home, stage } = await fixture();
		await writeFile(join(home, "run/owner.lock"), "", { mode: 0o600 });
		for (const v of [version, "2.0.0", "3.0.0"]) await install(await stage(v));
		expect((await readdir(join(home, "releases"))).sort()).toEqual(["2.0.0", "3.0.0"]);
	});
	it.skipIf(process.platform !== "linux")(
		"retains an old runtime used by a process without service metadata",
		async () => {
			proc.root = await directory();
			await mkdir(join(proc.root, "123"));
			await mkdir(join(proc.root, "456")); // A process which disappeared before reading exe.
			const { home, stage } = await fixture();
			await install(await stage());
			await symlink(join(home, "releases", version, "node/bin/node"), join(proc.root, "123/exe"));
			for (const v of ["2.0.0", "3.0.0", "4.0.0"]) await install(await stage(v));
			expect((await readdir(join(home, "releases"))).sort()).toEqual([version, "3.0.0", "4.0.0"]);
			await rm(join(proc.root, "123"), { recursive: true });
			await install(await stage("5.0.0"));
			expect((await readdir(join(home, "releases"))).sort()).toEqual(["4.0.0", "5.0.0"]);
		},
	);
});
