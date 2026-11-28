import { connect } from "node:net";
import { homedir } from "node:os";
import { join } from "node:path";
import { defaultSocketPath } from "./paths.ts";

export function bridge(args: string[]): void {
	let home = process.env.ARGON_HOME ?? join(homedir(), ".argon");
	let path: string | undefined;
	for (let i = 0; i < args.length; i += 2) {
		const flag = args[i];
		const value = args[i + 1];
		if ((flag !== "--home" && flag !== "--socket") || !value || value.startsWith("--")) {
			process.stderr.write("Invalid bridge arguments\n");
			process.exitCode = 2;
			return;
		}
		if (flag === "--home") home = value;
		else path = value;
	}
	const fail = (error: Error) => {
		process.stderr.write(`${JSON.stringify({ ok: false, code: "unreachable", message: error.message })}\n`);
		process.exitCode = 3;
	};
	try {
		path ??= defaultSocketPath(home, process.getuid!());
	} catch (error) {
		fail(error as Error);
		return;
	}
	const socket = connect(path);
	let connected = false;
	let ending = false;
	const finish = () => {
		if (ending) return;
		ending = true;
		process.stdin.unpipe(socket);
		process.stdin.pause();
		socket.end();
		process.stdout.end(() => process.exit(0));
	};
	socket.once("connect", () => {
		connected = true;
		process.stdin.pipe(socket);
		socket.pipe(process.stdout, { end: false });
	});
	socket.on("error", (error) => {
		if (!connected) fail(error);
		else finish();
	});
	process.stdin.on("end", finish);
	socket.on("end", finish);
	process.stdin.on("error", finish);
	process.stdout.on("error", () => process.exit(0));
}
