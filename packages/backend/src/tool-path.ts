import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

/** Match pi's resolveToCwd normalization without touching the filesystem. */
export function resolveToolPath(path: string, cwd: string): string {
	let value = path.replace(/[\u00A0\u2000-\u200A\u202F\u205F\u3000]/g, " ").replace(/^@/, "");
	if (process.platform === "win32" && /^\/(?:mnt\/|cygdrive\/)?[a-z](?:\/|$)/i.test(value) && !value.includes("\\")) {
		value = value.replace(
			/^\/(?:mnt\/|cygdrive\/)?([a-z])(?:\/(.*))?$/i,
			(_, drive: string, rest: string | undefined) => `${drive.toUpperCase()}:\\${(rest ?? "").replaceAll("/", "\\")}`,
		);
	}
	if (value === "~") value = homedir();
	else if (value.startsWith("~/") || (process.platform === "win32" && value.startsWith("~\\")))
		value = join(homedir(), value.slice(2));
	if (value.startsWith("file://")) value = fileURLToPath(value);
	return resolve(cwd, value);
}
