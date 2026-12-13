import { fileURLToPath } from "node:url";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

export default function smoke(pi: ExtensionAPI) {
	pi.events.on("argon:ui:hello", (hello) => {
		if ((hello as { scope?: string }).scope !== "global") {
			const namespace = "smoke.agents";
			const publish = (active: boolean, result: string) =>
				pi.events.emit("argon:ui:state", {
					namespace,
					state: { active, result },
				});
			pi.events.emit("argon:ui:client", {
				namespace,
				module: fileURLToPath(new URL("./agents.mjs", import.meta.url)),
				contributes: [],
			});
			pi.events.emit("argon:ui:serve", {
				namespace,
				handle(method: string, params: { id: string; text?: string }) {
					if (params.id !== "external-b") throw new Error("Wrong target");
					publish(method !== "stop", params.text ?? "External task stopped");
					return { ok: true };
				},
			});
			publish(true, "External task started");
		}

		for (const name of ["probe", "duplicate"]) {
			pi.events.emit("argon:ui:client", {
				namespace: `smoke.${name}`,
				module: fileURLToPath(new URL(`./${name}.mjs`, import.meta.url)),
				contributes: [],
			});
		}
	});
	pi.on("session_start", (_, ctx) => {
		if (
			!ctx.sessionManager?.getBranch ||
			ctx.sessionManager.getBranch().some((e) => e.type === "custom" && e.customType === "argon.todo")
		)
			return;
		pi.appendEntry("argon.todo", {
			items: [{ step: "Read", status: "completed" }],
			updatedAt: Date.now(),
			explanation: "Verified",
		});
		pi.appendEntry("argon.goal", { objective: "Smoketest", status: "complete", turns: 2, tokens: 42 });
	});
}
