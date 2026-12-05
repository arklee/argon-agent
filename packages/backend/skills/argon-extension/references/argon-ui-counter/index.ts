// Example of an extension with GUI (see extension-ui.md next to this folder).
import { fileURLToPath } from "node:url";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

export default function counter(pi: ExtensionAPI) {
	let count = 0;
	const namespace = "example.counter";
	const publish = () => pi.events.emit("argon:ui:state", { namespace, state: { count } });

	// A hello follows binding and also lets this extension work outside Argon.
	pi.events.on("argon:ui:hello", () => {
		pi.events.emit("argon:ui:serve", {
			namespace,
			handle: (method: string) => {
				if (method === "increment") {
					count++;
					publish();
					pi.events.emit("argon:ui:event", { namespace, name: "incremented", data: { count } });
				} else if (method !== "get") throw new Error(`Unknown method: ${method}`);
				return { count };
			},
		});
		pi.events.emit("argon:ui:client", {
			namespace,
			path: fileURLToPath(new URL("./client.js", import.meta.url)),
			// Trusted UI (D28 S6): preferred when the connection runs extension UI in the app.
			module: fileURLToPath(new URL("./ui.mjs", import.meta.url)),
			contributes: [
				{ slot: "sidePanel.tab", id: "counter", title: "Counter" },
				{ slot: "settings.section", id: "counter", title: "Counter", description: "Example extension settings page" },
			],
		});
		publish();
	});
}
