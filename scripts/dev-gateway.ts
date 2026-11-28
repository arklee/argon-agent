import { startGateway } from "../packages/backend/src/remote/gateway.ts";

const gateway = await startGateway({
	allowedOrigins: ["http://127.0.0.1:5173", "http://localhost:5173"],
	throttleBytesPerSecond: process.env.ARGON_REMOTE_THROTTLE_KBPS
		? Number(process.env.ARGON_REMOTE_THROTTLE_KBPS) * 1024
		: undefined,
	async resolveTarget(id) {
		if (id !== "dev") return undefined;
		return {
			spawn: {
				command: process.execPath,
				args: ["--import", "tsx", "packages/backend/src/main.ts", "bridge", "--socket", process.env.ARGON_SOCKET!],
			},
			token: async () => process.env.ARGON_TOKEN!,
		};
	},
});
process.stdout.write(`${JSON.stringify({ port: gateway.port, token: gateway.token })}\n`);
for (const signal of ["SIGTERM", "SIGINT"] as const) {
	process.on(signal, () => void gateway.close().then(() => process.exit(0)));
}
