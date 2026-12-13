import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

// /build-notice, /build-notice done, /build-notice close
export default function buildNotice(pi: ExtensionAPI) {
	const key = { namespace: "example.build", id: "build" };
	pi.registerCommand("build-notice", {
		description: "Show, update (done), or close (close) a demo system notification",
		handler: async (args) => {
			if (args.trim() === "close") {
				pi.events.emit("argon:notifications:close", key);
				return;
			}
			const done = args.trim() === "done";
			pi.events.emit("argon:notifications:show", {
				...key,
				title: done ? "Demo build passed" : "Demo build started",
				level: done ? "success" : "info",
				silent: !done,
			});
		},
	});
}
