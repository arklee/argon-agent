// Bundled with the backend and passed to Node directly so commands cannot replace
// the relay script in the shared, writable socket directory.
export const relaySource = String.raw`
const net = require("node:net");
const { spawn } = require("node:child_process");
const [socketPath, port, stripElectron, command, ...args] = process.argv.slice(1);
if (stripElectron === "1") delete process.env.ELECTRON_RUN_AS_NODE;

function fail(error) {
    require("node:fs").writeSync(2, "Argon sandbox relay failed: " + error.message + "\n");
    process.exit(125);
}

// Verify that the Unix listener is reachable before executing any user code.
const probe = net.connect(socketPath);
probe.once("error", fail);
probe.once("connect", () => {
    probe.destroy();
    server.listen(Number(port), "127.0.0.1", run);
});

const server = net.createServer(client => {
    const upstream = net.connect(socketPath);
    client.on("error", () => client.destroy());
    upstream.on("error", () => upstream.destroy());
    client.on("close", () => upstream.destroy());
    upstream.on("close", () => client.destroy());
    client.pipe(upstream).pipe(client);
});
server.on("error", fail);
function run() {
    const child = spawn(command, args, { stdio: "inherit" });
    child.on("error", fail);
    for (const signal of ["SIGTERM", "SIGINT", "SIGHUP"]) {
        process.on(signal, () => child.kill(signal));
    }
    child.once("exit", (code, signal) => {
        if (!signal) process.exit(code);
        process.removeAllListeners(signal);
        process.kill(process.pid, signal);
    });
}
`;
