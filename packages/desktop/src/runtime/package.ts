import { createHash } from "node:crypto";
import { createReadStream, createWriteStream, existsSync } from "node:fs";
import { mkdir, readFile, rename, rm, stat } from "node:fs/promises";
import { join } from "node:path";
import { Readable, Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import type { DesktopReleaseSource } from "@argon/shared";
import {
	MANIFEST_FILE,
	type RuntimeArtifact,
	SIGNATURE_FILE,
	verifyManifest,
} from "../../../backend/src/remote/install/manifest.ts";

export const RELEASE_DOWNLOAD_BASE: Record<DesktopReleaseSource, (version: string) => string> = {
	github: (version) => `https://github.com/arklee/argon-agent/releases/download/v${version}/`,
	cnb: (version) => `https://cnb.cool/ark1ee/argon/-/releases/download/v${version}/`,
};

export async function verifyArtifact(path: string, artifact: RuntimeArtifact): Promise<void> {
	try {
		if ((await stat(path)).size !== artifact.size) throw new Error("Runtime package size mismatch");
		const hash = createHash("sha256");
		for await (const chunk of createReadStream(path)) hash.update(chunk);
		if (hash.digest("hex") !== artifact.sha256) throw new Error("Runtime package SHA-256 mismatch");
	} catch (error) {
		await rm(path, { force: true });
		throw error;
	}
}
export function createPackageSource(options: {
	version: string;
	cache: string;
	dist?: string;
	keys: string[];
	source?: () => DesktopReleaseSource;
	fetch: (url: string) => Promise<Response>;
}) {
	const directory = join(options.cache, options.version);
	const base = () => RELEASE_DOWNLOAD_BASE[options.source?.() ?? "github"](options.version);
	async function obtain(file: string, progress?: (done: number) => void, limit = 1024 * 1024): Promise<string> {
		const path = join(directory, file);
		await mkdir(directory, { recursive: true, mode: 0o700 });
		try {
			await stat(path);
			return path;
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
		}
		const part = `${path}.part`;
		try {
			const source = options.dist
				? createReadStream(join(options.dist, file))
				: await (async () => {
						const response = await options.fetch(base() + file);
						if (!response.ok || !response.body) throw new Error("Runtime package download failed");
						return Readable.fromWeb(response.body as Parameters<typeof Readable.fromWeb>[0]);
					})();
			let bytes = 0,
				last = 0;
			await pipeline(
				source,
				new Transform({
					transform(chunk: Buffer, _encoding, callback) {
						bytes += chunk.length;
						if (bytes > limit) {
							callback(new Error("Runtime download exceeds expected size"));
							return;
						}
						if (Date.now() - last >= 100) {
							last = Date.now();
							progress?.(bytes);
						}
						callback(null, chunk);
					},
				}),
				createWriteStream(part, { mode: 0o600 }),
			);
			await rename(part, path);
			progress?.(bytes);
			return path;
		} catch (error) {
			await rm(part, { force: true });
			throw error;
		}
	}
	return {
		/** The artifact is available without a network download (already verified into the cache, or a local dist). */
		cached(version: string, file: string) {
			return version === options.version && (!!options.dist || existsSync(join(directory, file)));
		},
		async manifest() {
			try {
				const data = await readFile(await obtain(MANIFEST_FILE));
				const signature = await readFile(await obtain(SIGNATURE_FILE), "utf8");
				const manifest = verifyManifest(data, signature, options.keys);
				if (manifest.version !== options.version) throw new Error("Runtime manifest version mismatch");
				return manifest;
			} catch (error) {
				await rm(directory, { recursive: true, force: true });
				throw error;
			}
		},
		async artifact(artifact: RuntimeArtifact, progress: (done: number) => void) {
			const path = await obtain(artifact.file, progress, artifact.size);
			await verifyArtifact(path, artifact);
			progress(artifact.size);
			return path;
		},
	};
}
