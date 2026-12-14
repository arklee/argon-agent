// Example of floating UI (D59): an overlay in the window and a desktop window, a reminder channel, the host's
// approval card and a pet skin. Everything lives in the trusted module; the backend half only declares it.
import { fileURLToPath } from "node:url";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

export default function floating(pi: ExtensionAPI) {
	const namespace = "example.floating";
	pi.events.on("argon:ui:hello", (hello: { scope?: "session" | "global" }) => {
		// Floating UI belongs to the global host: it shows without an open session.
		if ((hello?.scope ?? "session") !== "global") return;
		pi.events.emit("argon:ui:client", {
			namespace,
			module: fileURLToPath(new URL("./floating.mjs", import.meta.url)),
			contributes: [],
		});
	});
}
