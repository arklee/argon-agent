import { connect } from "node:net";

const socketPath = process.env.ARGON_ASKPASS_SOCKET;
const token = process.env.ARGON_ASKPASS_TOKEN;
const prompt = process.argv[2] ?? "";
const hint = process.env.SSH_ASKPASS_PROMPT ?? "";

if (!socketPath || !token) {
	process.exit(1);
}

const socket = connect(socketPath);
let buffer = "";
let settled = false;

const fail = () => {
	if (settled) return;
	settled = true;
	socket.destroy();
	process.exit(1);
};

const timer = setTimeout(fail, 5 * 60_000);
timer.unref();

socket.once("connect", () => {
	socket.write(`${JSON.stringify({ token, prompt, hint })}\n`);
});

socket.on("data", (chunk) => {
	buffer += chunk.toString("utf8");
	const newline = buffer.indexOf("\n");
	if (newline < 0 || settled) return;
	settled = true;
	clearTimeout(timer);
	socket.end();
	try {
		const reply = JSON.parse(buffer.slice(0, newline)) as { accept?: boolean; secret?: string };
		if (reply.accept === true) {
			process.stdout.write(`${reply.secret ?? ""}\n`, () => process.exit(0));
			return;
		}
	} catch {}
	process.exit(1);
});

socket.on("error", fail);
socket.on("end", () => {
	if (!settled) fail();
});
