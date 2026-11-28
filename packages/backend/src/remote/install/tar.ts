/** Bounded streaming ustar/POSIX pax extractor. No archive-provided links are ever created. */
import { chmod, mkdir, open } from "node:fs/promises";
import { dirname, join } from "node:path";

export const MAX_BYTES = 2 * 1024 ** 3;
export const MAX_ENTRIES = 300_000;
const MAX_PAX = 1024 * 1024;

class Reader {
	private readonly iterator: AsyncIterator<Uint8Array>;
	private chunk = Buffer.alloc(0);
	private offset = 0;
	constructor(source: AsyncIterable<Uint8Array>) {
		this.iterator = source[Symbol.asyncIterator]();
	}
	async take(max: number): Promise<Buffer> {
		while (this.offset === this.chunk.length) {
			const next = await this.iterator.next();
			if (next.done) return Buffer.alloc(0);
			this.chunk = Buffer.from(next.value);
			this.offset = 0;
		}
		const end = Math.min(this.chunk.length, this.offset + max);
		const data = this.chunk.subarray(this.offset, end);
		this.offset = end;
		return data;
	}
	async exact(size: number): Promise<Buffer> {
		const data = Buffer.alloc(size);
		let offset = 0;
		while (offset < size) {
			const chunk = await this.take(size - offset);
			if (!chunk.length) throw new Error("Truncated tar archive");
			data.set(chunk, offset);
			offset += chunk.length;
		}
		return data;
	}
}
function field(header: Buffer, start: number, length: number): string {
	const bytes = header.subarray(start, start + length);
	const end = bytes.indexOf(0);
	return bytes.subarray(0, end < 0 ? bytes.length : end).toString("utf8");
}
function octal(header: Buffer, start: number, length: number): number {
	const value = field(header, start, length).trim();
	if (!/^[0-7]+$/.test(value)) throw new Error("Invalid tar number");
	const result = Number.parseInt(value, 8);
	if (!Number.isSafeInteger(result)) throw new Error("Tar number overflow");
	return result;
}
export function archivePath(name: string, version: string): string {
	if (name.startsWith("/") || name.includes("\\") || name.includes("\0") || name.split("/").includes(".."))
		throw new Error("Unsafe archive path");
	const prefix = `argon-${version}/`;
	if (!name.startsWith(prefix)) throw new Error("Wrong archive prefix");
	const path = name.slice(prefix.length).replace(/\/$/, "");
	if (path.split("/")[0] === ".sha256") throw new Error("Reserved archive path");
	if (path.split("/").some((part) => part === "." || (!part && path !== "")))
		throw new Error("Noncanonical archive path");
	return path;
}
export function parsePax(data: Buffer): Record<string, string> {
	const values: Record<string, string> = {};
	let offset = 0;
	while (offset < data.length) {
		const space = data.indexOf(32, offset);
		if (space < 0) throw new Error("Malformed pax length");
		const digits = data.subarray(offset, space).toString();
		if (!/^[1-9][0-9]*$/.test(digits)) throw new Error("Malformed pax length");
		const size = Number(digits);
		const end = offset + size;
		if (!Number.isSafeInteger(size) || end > data.length || end <= space + 2 || data[end - 1] !== 10)
			throw new Error("Malformed pax record");
		const record = data.subarray(space + 1, end - 1).toString("utf8");
		const equals = record.indexOf("=");
		if (equals < 1 || record.includes("\0")) throw new Error("Malformed pax field");
		const key = record.slice(0, equals);
		if (key === "linkpath" || key.toLowerCase().includes("sparse"))
			throw new Error("Unsupported pax link/sparse entry");
		values[key] = record.slice(equals + 1);
		offset = end;
	}
	return values;
}

export async function extractTar(
	source: AsyncIterable<Uint8Array>,
	destination: string,
	version: string,
	limits = { bytes: MAX_BYTES, entries: MAX_ENTRIES },
): Promise<void> {
	const reader = new Reader(source);
	let total = 0;
	let entries = 0;
	let pax: Record<string, string> = {};
	const seen = new Set<string>();
	const directories = new Set<string>([destination]);
	await mkdir(destination, { recursive: true, mode: 0o755 });
	for (;;) {
		const header = await reader.exact(512);
		if (header.every((byte) => byte === 0)) {
			if (!(await reader.exact(512)).every((byte) => byte === 0)) throw new Error("Invalid tar terminator");
			if (Object.keys(pax).length) throw new Error("Orphan pax header");
			// Consume to EOF: validate gzip CRC and reject appended archives, with bounded padding.
			let padding = 0;
			for (;;) {
				const chunk = await reader.take(65536);
				if (!chunk.length) break;
				padding += chunk.length;
				if (padding > MAX_PAX || chunk.some((byte) => byte !== 0)) throw new Error("Invalid tar trailing data");
			}
			break;
		}
		if (++entries > limits.entries) throw new Error("Too many tar entries");
		const checksum = octal(header, 148, 8);
		let sum = 0;
		for (let i = 0; i < 512; i++) sum += i >= 148 && i < 156 ? 32 : header[i]!;
		if (sum !== checksum) throw new Error("Invalid tar checksum");
		if (field(header, 257, 6) !== "ustar") throw new Error("Expected ustar/pax archive");
		const prefix = field(header, 345, 155);
		const rawName = `${prefix ? `${prefix}/` : ""}${field(header, 0, 100)}`;
		const type = field(header, 156, 1);
		let size = octal(header, 124, 12);
		if (type === "x" || type === "g") {
			archivePath(rawName, version);
			if (size > MAX_PAX) throw new Error("Pax header too large");
			total += size;
			if (total > limits.bytes) throw new Error("Tar exceeds size limit");
			const values = parsePax(await reader.exact(size));
			await reader.exact((512 - (size % 512)) % 512);
			if (type === "g") {
				if (values.path !== undefined || values.size !== undefined)
					throw new Error("Unsupported global pax paths/size");
			} else pax = { ...pax, ...values };
			continue;
		}
		if (!["", "0", "5"].includes(type)) throw new Error("Unsupported tar entry type (links/devices forbidden)");
		// Check the underlying header too; a pax override cannot hide traversal.
		archivePath(rawName, version);
		const name = archivePath(pax.path ?? rawName, version);
		if (pax.size !== undefined) {
			if (!/^[0-9]+$/.test(pax.size)) throw new Error("Invalid pax size");
			size = Number(pax.size);
		}
		pax = {};
		total += size;
		if (!Number.isSafeInteger(size) || total > limits.bytes) throw new Error("Tar exceeds size limit");
		if (seen.has(name)) throw new Error("Duplicate tar path");
		seen.add(name);
		const path = join(destination, name);
		if (type === "5") {
			if (size !== 0) throw new Error("Directory has data");
			await mkdir(path, { recursive: true, mode: 0o755 });
			directories.add(path);
		} else {
			if (!name || name === ".sha256") throw new Error("Reserved archive path");
			await mkdir(dirname(path), { recursive: true, mode: 0o755 });
			// Track implicit parents too; process umask must not make release directories private.
			const mode = octal(header, 100, 8) & 0o111 ? 0o755 : 0o644;
			const file = await open(path, "wx", mode);
			try {
				let remaining = size;
				while (remaining) {
					const chunk = await reader.take(Math.min(remaining, 65536));
					if (!chunk.length) throw new Error("Truncated tar file");
					await file.writeFile(chunk);
					remaining -= chunk.length;
				}
				await file.chmod(mode);
			} finally {
				await file.close();
			}
		}
		for (let parent = dirname(path); parent.startsWith(`${destination}/`); parent = dirname(parent))
			directories.add(parent);
		await reader.exact((512 - (size % 512)) % 512);
	}
	for (const directory of directories) await chmod(directory, 0o755);
}
