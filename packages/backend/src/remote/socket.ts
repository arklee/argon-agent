import { chmod, lstat, mkdir, unlink } from "node:fs/promises";
import type { Server } from "node:http";
import { connect } from "node:net";
import { dirname } from "node:path";

export async function listenUnix(server: Server, path: string): Promise<void> {
	const parent = dirname(path);
	await mkdir(parent, { recursive: true, mode: 0o700 });
	const stat = await lstat(parent);
	if (!stat.isDirectory() || stat.uid !== process.getuid?.() || (stat.mode & 0o077) !== 0) {
		throw new Error(`Unix socket parent must be a real directory owned by the current uid with mode 0700: ${parent}`);
	}
	// TODO: full ownership locking: docs/remote.md “安装、升级与进程所有权” (3.2).
	try {
		await lstat(path);
		await new Promise<void>((resolve, reject) => {
			const socket = connect(path);
			socket.once("connect", () => {
				socket.destroy();
				reject(new Error("another backend is listening"));
			});
			socket.once("error", (error: NodeJS.ErrnoException) => {
				if (error.code === "ECONNREFUSED" || error.code === "ENOENT") resolve();
				else reject(error);
			});
		});
		await unlink(path).catch((error: NodeJS.ErrnoException) => {
			if (error.code !== "ENOENT") throw error;
		});
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
	}
	await new Promise<void>((resolve, reject) => {
		server.once("error", reject);
		const previous = process.umask(0o177);
		try {
			server.listen(path, resolve);
		} finally {
			process.umask(previous);
		}
	});
	try {
		await chmod(path, 0o600);
	} catch (error) {
		await new Promise<void>((resolve) => server.close(() => resolve()));
		throw error;
	}
}

export async function removeSocket(path: string): Promise<void> {
	await unlink(path).catch((error: NodeJS.ErrnoException) => {
		if (error.code !== "ENOENT") throw error;
	});
}
