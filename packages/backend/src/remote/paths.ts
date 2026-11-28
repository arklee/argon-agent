import { createHash } from "node:crypto";
import { lstatSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { isAbsolute, join } from "node:path";

export function defaultSocketPath(argonHome: string, uid: number, env: NodeJS.ProcessEnv = process.env): string {
	let directory = join(tmpdir(), `argon-${uid}`);
	const runtime = env.XDG_RUNTIME_DIR;
	if (runtime && isAbsolute(runtime)) {
		try {
			const stat = lstatSync(runtime);
			if (stat.isDirectory() && stat.uid === uid) directory = join(runtime, "argon");
		} catch {}
	}
	const hash = createHash("sha256").update(realpathSync(argonHome)).digest("hex").slice(0, 16);
	const path = join(directory, `${hash}.sock`);
	if (Buffer.byteLength(path) > 100) throw new Error("Unix socket path exceeds 100 bytes");
	return path;
}
